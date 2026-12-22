import { count, and, eq, ne } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { getDb } from "@/db";
import { snapshotChecks, savedRecipes, gamePatches, importRuns, itemMappings, items, recipeComponents, recipeOutputs, recipes } from "@/db/schema";
import type { NormalizedImportV1 } from "@/lib/contracts/api";
import type { VerifiedImport } from "./import-security";
import { stableId } from "./crypto";
import { HttpError } from "./http";
import { normalizeItemName } from "./normalized-import";
import { choose, digestOf, sources, type Baseline } from "./snapshot-policy";

export async function activeSnapshot(): Promise<Baseline | null> {
  const db = getDb();
  const [row] = await db.select({
    id: gamePatches.id, build: gamePatches.build, digest: gamePatches.sourceHash, count: count(recipes.id),
  }).from(gamePatches).leftJoin(recipes, eq(recipes.patchId, gamePatches.id))
    .where(eq(gamePatches.activationState, "active")).groupBy(gamePatches.id);
  return row ?? null;
}

async function validateSelection(document: NormalizedImportV1, active: Baseline | null) {
  const {selection, patch, recipes} = document;
  if (active && Number(patch.build) < Number(active.build)) {
    throw new HttpError(409, "Older game build", "stale_patch");
  }
  if (!selection) {
    if (sources.some(source => source === patch.source)) throw new HttpError(400, "Missing selection", "missing_selection");
    return;
  }
  const {evidence, expected} = selection;
  if (expected !== (active?.id ?? null) && active?.digest !== patch.sourceHash) throw new HttpError(409, "Active patch changed", "stale_patch");
  if (!Array.isArray(evidence) || new Set(evidence.map(item => item.source)).size !== evidence.length ||
      evidence.some(item => !sources.includes(item.source) || !/^\d{1,12}$/.test(item.build)
        || !/^[a-f0-9]{40}$/.test(item.revision))) {
    throw new HttpError(400, "Invalid source evidence", "invalid_selection");
  }
  const digest = await digestOf(document);
  const counts = new Map(evidence.map(item => [item.digest ?? "", item.count ?? 0]));
  counts.set(digest, recipes.length);
  const winner = choose(evidence, active, counts);
  if (!winner || patch.channel !== "LIVE" || winner.source !== patch.source || winner.build !== patch.build ||
      winner.version !== patch.version || winner.digest !== digest || patch.sourceHash !== digest ||
      winner.revision !== patch.sourceRevision || patch.sourceUrl !== "https://github.com/" + winner.source + "/commit/" + winner.revision) {
    throw new HttpError(400, "Snapshot failed selection rules", "invalid_selection");
  }
}

export async function importWikeloSnapshot(document: NormalizedImportV1, verified: VerifiedImport) {
  const db = getDb();
  const now = new Date().toISOString();
  const active = await activeSnapshot();
  await validateSelection(document, active);
  const runId = await stableId("imp", verified.requestId);
  try {
    await db.insert(importRuns).values({
      id: runId,
      requestId: verified.requestId,
      bodyHash: verified.bodyHash,
      sourceHash: document.patch.sourceHash.toLowerCase(),
      status: "processing",
      receivedAt: now,
    });
  } catch (error) {
    const replay = await db.select({ id: importRuns.id }).from(importRuns).where(eq(importRuns.requestId, verified.requestId)).limit(1);
    if (replay[0]) throw new HttpError(409, "This import request ID has already been used.", "replayed_request");
    throw error;
  }

  const sourceHash = document.patch.sourceHash.toLowerCase();
  try {
    const existing = await db.select({ id: gamePatches.id, state: gamePatches.activationState })
      .from(gamePatches).where(eq(gamePatches.sourceHash, sourceHash)).limit(1);
    const sameBodyImport = existing[0] && !document.selection
      ? await db.select({ id: importRuns.id }).from(importRuns).where(and(
        eq(importRuns.sourceHash, sourceHash),
        eq(importRuns.bodyHash, verified.bodyHash),
        ne(importRuns.id, runId),
        eq(importRuns.status, "completed"),
      )).limit(1)
      : [];
    const patchId = existing[0]?.id ?? await stableId("pat", sourceHash);
    const guard = db.insert(snapshotChecks).values({
      runId, expectedPatch: active?.id ?? null, build: document.patch.build,
      evidence: JSON.stringify(document.selection?.evidence ?? []),
    });
    if (existing[0]?.state === "active" && (document.selection || sameBodyImport[0])) {
      await db.batch([
        guard,
        db.update(gamePatches).set({lastCheckedAt: now}).where(eq(gamePatches.id, patchId)),
        db.update(importRuns).set({status:"idempotent", patchId, completedAt:now}).where(eq(importRuns.id,runId)),
      ]);
      return {runId, patchId, status:"idempotent" as const};
    }
    const snapshotStatements: BatchItem<"sqlite">[] = [guard];
    const allItemInputs = document.recipes.flatMap((recipe) => [
      ...(recipe.outputs?.length ? recipe.outputs : [recipe.output])
        .filter((output): output is typeof output & { gameItemId: string } => Boolean(output.gameItemId))
        .map((output) => ({ gameItemId: output.gameItemId, name: output.name, category: recipe.category })),
      ...recipe.components,
    ]);
    const uniqueItems = new Map(allItemInputs.map((item) => [item.gameItemId, item]));
    const itemIds = new Map<string, string>();
    for (const item of uniqueItems.values()) {
      const itemId = await stableId("itm", item.gameItemId);
      itemIds.set(item.gameItemId, itemId);
      snapshotStatements.push(db.insert(items).values({
        id: itemId,
        gameItemId: item.gameItemId,
        name: item.name,
        normalizedName: normalizeItemName(item.name),
        category: item.category,
        updatedAt: now,
      }).onConflictDoUpdate({
        target: items.id,
        set: { name: item.name, normalizedName: normalizeItemName(item.name), category: item.category, updatedAt: now },
      }));
      snapshotStatements.push(db.insert(itemMappings).values({ itemId, status: "missing", updatedAt: now }).onConflictDoNothing());
    }

    // Replace the recipe snapshot and activation state in one atomic D1 batch.
    // Readers therefore see either the old complete snapshot or the new one.
    const patchStatements: BatchItem<"sqlite">[] = existing[0]
      ? [
        db.delete(recipes).where(eq(recipes.patchId, patchId)),
        db.update(gamePatches).set({
          version: document.patch.version,
          build: document.patch.build,
          channel: document.patch.channel,
          source: document.patch.source ?? "game-client",
          sourceRevision: document.patch.sourceRevision ?? null,
          sourceUrl: document.patch.sourceUrl ?? null,
          extractedAt: document.patch.extractedAt,
          lastCheckedAt: now,
          importedAt: now,
          activationState: "staging",
        }).where(eq(gamePatches.id, patchId)),
      ]
      : [db.insert(gamePatches).values({
        id: patchId,
        version: document.patch.version,
        build: document.patch.build,
        channel: document.patch.channel,
        sourceHash,
        source: document.patch.source ?? "game-client",
        sourceRevision: document.patch.sourceRevision ?? null,
        sourceUrl: document.patch.sourceUrl ?? null,
        extractedAt: document.patch.extractedAt,
        lastCheckedAt: now,
        importedAt: now,
        activationState: "staging",
      })];

    snapshotStatements.push(...patchStatements);
    for (const recipe of document.recipes) {
      snapshotStatements.push(db.update(savedRecipes).set({name:recipe.name})
        .where(eq(savedRecipes.gameRecipeId,recipe.gameRecipeId)));
      const recipeId = await stableId("rcp", `${patchId}:${recipe.gameRecipeId}`);
      const outputs = recipe.outputs?.length ? recipe.outputs : [recipe.output];
      const primaryOutput = outputs[0];
      snapshotStatements.push(db.insert(recipes).values({
        id: recipeId,
        patchId,
        gameRecipeId: recipe.gameRecipeId,
        name: recipe.name,
        category: recipe.category,
        outputItemId: primaryOutput.gameItemId ? itemIds.get(primaryOutput.gameItemId) ?? null : null,
        outputName: primaryOutput.name,
        outputQuantity: primaryOutput.quantity,
        reputationNeeded: recipe.reputationNeeded,
        reputationNeededLabel: recipe.reputationNeededLabel ?? null,
        reputationGranted: recipe.reputationGranted,
        notForRelease: recipe.notForRelease ?? false,
      }));
      for (const [sortOrder, output] of outputs.entries()) {
        snapshotStatements.push(db.insert(recipeOutputs).values({
          recipeId,
          sortOrder,
          itemId: output.gameItemId ? itemIds.get(output.gameItemId) ?? null : null,
          outputName: output.name,
          quantity: output.quantity,
          outputKind: output.kind ?? "item",
          grantTiming: output.grantTiming ?? "mission_completion",
          externalUrl: output.externalUrl ?? null,
        }));
      }
      for (const [sortOrder, component] of recipe.components.entries()) {
        snapshotStatements.push(db.insert(recipeComponents).values({
          recipeId,
          itemId: itemIds.get(component.gameItemId)!,
          componentName: component.name,
          componentCategory: component.category,
          quantity: component.quantity,
          sortOrder,
        }));
      }
    }

    snapshotStatements.push(
      db.update(gamePatches).set({ activationState: "archived" }).where(eq(gamePatches.activationState, "previous")),
      db.update(gamePatches).set({ activationState: "previous" }).where(and(eq(gamePatches.activationState, "active"), ne(gamePatches.id, patchId))),
      db.update(gamePatches).set({ activationState: "active" }).where(eq(gamePatches.id, patchId)),
      db.update(importRuns).set({ status: "completed", completedAt: new Date().toISOString() }).where(eq(importRuns.id, runId)),
    );
    await db.batch(snapshotStatements as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
    return { runId, patchId, status: "completed" as const };
  } catch (error) {
    await db.update(importRuns).set({
      status: "failed",
      completedAt: new Date().toISOString(),
      error: (error instanceof Error ? error.message : "Import failed").slice(0, 500),
    }).where(eq(importRuns.id, runId));
    throw error;
  }
}
