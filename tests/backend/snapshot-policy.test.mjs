import assert from "node:assert/strict";
import test from "node:test";
import { importTypeScript } from "./ts-module-loader.mjs";

const { choose, sources, digestOf } = await importTypeScript("lib/server/snapshot-policy.ts");
const { resolvePlan } = await importTypeScript("lib/saved-plan.ts");
const [a, b, c] = sources.map((source, index) => ({
  source,
  version: "5.0.0",
  channel: index ? "LIVE" : "UNKNOWN",
  build: "100",
  digest: source,
}));
function select(entries, count = 94, baseline = 94) {
  return choose(entries, { build: "99", count: baseline }, new Map(entries.map((e) => [e.digest, count])))?.source;
}

test("LIVE evidence is build specific and priority applies only after voting", () => {
  assert.equal(select([a]), undefined);
  assert.equal(select([{ ...a, channel: "LIVE" }]), a.source);
  assert.equal(select([a, { ...b, channel: "PTU" }]), undefined);
  assert.equal(select([a, { ...b, build: "98" }]), undefined);
  assert.equal(select([c, b, a]), a.source);
  assert.equal(select([c, b]), b.source);
  assert.equal(select([a, b, { ...c, digest: b.digest }]), b.source);
  assert.equal(select([a, b, { ...c, build: "101" }]), c.source);
  assert.equal(select([{ ...c, build: "90" }]), undefined);
  assert.equal(select([a, { ...b, digest: undefined }]), a.source);
});

test("a drop of at least 20 percent needs two identical nonempty exports", () => {
  assert.equal(select([a, b], 76), a.source);
  assert.equal(select([a, b], 75), undefined);
  assert.equal(select([b], 80, 100), undefined);
  assert.equal(select([a, { ...b, digest: a.digest }], 75), a.source);
  assert.equal(select([a, { ...b, digest: a.digest }], 0), undefined);
});

test("source changes and component order preserve identity but quantities matter", async () => {
  const components = [
    { gameItemId: "a", quantity: 5 },
    { gameItemId: "b", quantity: 2 },
  ];
  const snapshot = { patch: { build: "100" }, recipes: [{ gameRecipeId: "r", components }] };
  const hash = await digestOf(snapshot);
  components.reverse();
  snapshot.patch.source = "another";
  assert.equal(await digestOf(snapshot), hash);
  components[0].quantity++;
  assert.notEqual(await digestOf(snapshot), hash);
});

test("legacy guest entries follow game IDs across disappearance, restoration and deletion", () => {
  const data = { recipes: [], aliases: [{ recipeId: "old", name: "Ship", gameRecipeId: "stable" }] };
  const saved = resolvePlan(data, [{ recipeId: "old", quantity: 2 }]);
  assert.deepEqual(saved, [{ recipeId: "stable", gameRecipeId: "stable", name: "Ship", quantity: 2 }]);
  data.recipes.push({ id: "new", gameRecipeId: "stable", name: "Updated ship" });
  assert.deepEqual(resolvePlan(data, saved), [
    { recipeId: "new", gameRecipeId: "stable", name: "Updated ship", quantity: 2 },
  ]);
  assert.deepEqual(resolvePlan(data, []), []);
  assert.equal(resolvePlan(data, [{ recipeId: "unrelated", quantity: 1 }])[0].recipeId, "unrelated");
});
