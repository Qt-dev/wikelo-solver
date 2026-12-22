import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { lstat, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { normalizeScunpackedContracts } from "../lib/server/scunpacked";
import { parseNormalizedImport } from "../lib/server/normalized-import";
import {
  choose,
  digestOf,
  sources,
  verified,
  type Source,
  type Evidence,
  type Baseline,
} from "../lib/server/snapshot-policy";

const exec = promisify(execFile);
const root = await mkdtemp(join(tmpdir(), "wikelo-"));
const [context, output] = process.argv.slice(2);
const baseline = context ? JSON.parse(await readFile(context, "utf8")) : { active: null };
const active: Baseline | null = baseline.active;
if (active !== null && (!active?.id || !/^\d+$/.test(active.build) || !Number.isInteger(active.count))) {
  throw Error("Invalid active snapshot response");
}
const snapshots = new Map<Source, ReturnType<typeof parseNormalizedImport>>();

async function fetchSnapshot(source: Source) {
  const dir = join(root, source.split("/")[0]);
  const git = async (...args: string[]) =>
    (
      await exec("git", args, {
        cwd: root,
        timeout: 150000,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      })
    ).stdout.trim();
  await git(
    "clone",
    "--no-checkout",
    "--filter=blob:none",
    "--depth=1",
    "https://github.com/" + source + ".git",
    dir,
  );
  const [revision, extractedAt, subject] = (await git("-C", dir, "log", "-1", "--format=%H%n%cI%n%s")).split(
    /\r?\n/,
  );
  const manifest = source === sources[0] ? "_version.json" : "version.json";
  await git("-C", dir, "sparse-checkout", "set", "--no-cone", "/contracts/", "/" + manifest);
  await git("-C", dir, "checkout", "--detach", revision);
  let version, build, channel;
  if (source === sources[2]) {
    const match = /^(\d+\.\d+\.\d+)-([a-z]+)\.(\d+)\b/i.exec(subject);
    if (!match) throw Error("Unrecognized release commit");
    [, version, channel, build] = match;
  } else {
    if (!(await lstat(join(dir, manifest))).isFile()) throw Error("Invalid manifest file");
    const data = JSON.parse(await readFile(join(dir, manifest), "utf8"));
    const game = data.jeu ?? data.game_build;
    version = /^sc-alpha-(\d+\.\d+\.\d+)$/.exec(game.branche ?? game.branch)?.[1];
    build = String(game.changelist);
    channel = data.channel ?? game.channel ?? (source === sources[0] ? "UNKNOWN" : undefined);
  }
  if (!version || !/^\d{1,12}$/.test(build) || !channel) throw Error("Missing release metadata");
  const record: Evidence = { source, revision, build, version, channel: channel.toUpperCase() };
  try {
    const contracts = join(dir, "contracts");
    if (!(await lstat(contracts)).isDirectory()) throw Error("Invalid contracts directory");
    const files = (await readdir(contracts, { withFileTypes: true })).filter((entry) =>
      entry.name.endsWith(".json"),
    );
    files.sort((a, b) => a.name.localeCompare(b.name));
    const recipes = [];
    for (const file of files) {
      if (!file.isFile()) throw Error("Unexpected contract file type");
      const data = JSON.parse(await readFile(join(contracts, file.name), "utf8"));
      if (String(data?.MissionGiver).trim().toLowerCase() !== "wikelo") continue;
      const [recipe] = normalizeScunpackedContracts([data]);
      if (!recipe) throw Error("Invalid Wikelo contract " + file.name);
      recipes.push({ ...recipe, sourcePath: null });
    }
    const snapshot = parseNormalizedImport({
      schema: "wikelo-normalized-v2",
      recipes,
      patch: {
        version,
        build,
        channel: "LIVE",
        extractedAt,
        source,
        sourceRevision: revision,
        sourceUrl: "https://github.com/" + source + "/commit/" + revision,
        sourceHash: "0".repeat(64),
      },
    });
    record.count = recipes.length;
    record.digest = snapshot.patch.sourceHash = await digestOf(snapshot);
    snapshots.set(source, snapshot);
  } catch (error) {
    console.warn(source, String(error));
  }
  return record;
}

async function probe(source: Source) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      return await fetchSnapshot(source);
    } catch (error) {
      console.warn(source, String(error));
      await rm(join(root, source.split("/")[0]), { recursive: true, force: true });
    }
  }
}

try {
  const results = await Promise.all(sources.map(probe));
  const evidence = results.filter((item): item is Evidence => !!item);
  const counts = new Map<string, number>();
  for (const item of evidence) {
    const count = snapshots.get(item.source)?.recipes.length ?? 0;
    if (item.digest) counts.set(item.digest, count);
    console.log({ ...item, count, confirmed: verified(item, evidence) });
  }
  const confirmed = evidence.filter((item) => verified(item, evidence));
  for (const build of new Set(confirmed.map((item) => item.build))) {
    const variants = confirmed.filter((item) => item.build === build && item.digest);
    if (new Set(variants.map((item) => item.digest)).size > 1) {
      console.warn(
        "Conflicting normalized exports for build",
        build,
        variants.map((item) => item.source),
      );
    }
  }
  const winner = choose(evidence, active, counts);
  if (!winner) throw Error("No eligible LIVE snapshot at or above the active build");
  const snapshot = snapshots.get(winner.source)!;
  if (
    active &&
    winner.build === active.build &&
    active.digest === winner.digest &&
    evidence.some((item) => verified(item, evidence) && Number(item.build) > Number(active.build))
  ) {
    throw Error("Newer LIVE build failed validation");
  }
  console.log("Selected", winner.source, winner.build, snapshot.recipes.length);
  if (output)
    await writeFile(
      output,
      JSON.stringify({ ...snapshot, selection: { expected: active?.id ?? null, evidence } }),
    );
} finally {
  await rm(root, { recursive: true, force: true });
}
