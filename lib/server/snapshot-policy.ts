import type { NormalizedImportV1 as Snapshot } from "../contracts/api";
import { sha256 } from "./crypto";

export const sources = [
  "Azharran/sc-unpacked-data",
  "piratana/NLBE-Nexus-SC-Data",
  "StarCitizenWiki/scunpacked-data",
] as const;
export type Source = (typeof sources)[number];
export type Evidence = {
  source: Source;
  revision: string;
  build: string;
  version: string;
  channel: string;
  digest?: string;
  count?: number;
};
export type Baseline = { id: string; build: string; count: number; digest: string | null };
export type Decision = { expected: string | null; evidence: Evidence[] };

export async function digestOf(snapshot: Snapshot) {
  const recipes = snapshot.recipes
    .map((recipe) => ({
      ...recipe,
      sourcePath: null,
      components: [...recipe.components].sort((a, b) => a.gameItemId.localeCompare(b.gameItemId)),
    }))
    .sort((a, b) => a.gameRecipeId.localeCompare(b.gameRecipeId));
  return sha256(
    JSON.stringify([snapshot.patch.build, recipes], (_, value) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return value;
      return Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((key) => [key, value[key]]),
      );
    }),
  );
}

export function verified(candidate: Evidence, evidence: Evidence[]) {
  const peers = evidence.filter((item) => item.build === candidate.build);
  return (
    (candidate.channel === "LIVE" || (candidate.source === sources[0] && candidate.channel === "UNKNOWN")) &&
    peers.some((item) => item.channel === "LIVE") &&
    peers.every((item) => item.version === candidate.version)
  );
}

export function choose(evidence: Evidence[], active: Baseline | null, counts: Map<string, number>) {
  const eligible = evidence.filter(
    (item) => verified(item, evidence) && item.digest && Number(item.build) >= Number(active?.build ?? 0),
  );
  const votes = (candidate: Evidence) =>
    eligible.filter((item) => item.digest === candidate.digest && item.build === candidate.build).length;
  return eligible
    .filter((item) => {
      const count = counts.get(item.digest!) ?? 0;
      return count > 0 && (!active || count * 100 > active.count * 80 || votes(item) >= 2);
    })
    .sort(
      (a, b) =>
        Number(b.build) - Number(a.build) ||
        votes(b) - votes(a) ||
        sources.indexOf(a.source) - sources.indexOf(b.source),
    )[0];
}
