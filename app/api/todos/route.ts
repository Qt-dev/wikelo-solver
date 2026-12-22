import { and, eq } from "drizzle-orm";
import { getDb } from "@/db";
import { gamePatches, recipes, savedRecipes, recipeAliases } from "@/db/schema";
import type { RecipeTodosResponse } from "@/lib/contracts/api";
import { requireSession } from "@/lib/server/auth";
import { assertSameOrigin, errorResponse, HttpError } from "@/lib/server/http";

export async function GET(request: Request) {
  try {
    const session = await requireSession(request);
    const db = getDb();
    const active = db.select({id: recipes.id, gameRecipeId: recipes.gameRecipeId})
      .from(recipes).innerJoin(gamePatches, eq(gamePatches.id, recipes.patchId))
      .where(eq(gamePatches.activationState, "active")).as("current_recipes");
    const rows = await db.select({
      id: active.id, gameRecipeId: savedRecipes.gameRecipeId, name: savedRecipes.name,
      quantity: savedRecipes.quantity, updatedAt: savedRecipes.updatedAt,
    }).from(savedRecipes).leftJoin(active, eq(active.gameRecipeId, savedRecipes.gameRecipeId))
      .where(eq(savedRecipes.userId, session.userId));
    const todos = rows.map(row => ({...row, recipeId: row.id ?? row.gameRecipeId}));
    const response: RecipeTodosResponse = { todos };
    return Response.json(response, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function PUT(request: Request) {
  try {
    assertSameOrigin(request);
    const session = await requireSession(request);
    const body = await request.json() as { recipeId?: unknown; quantity?: unknown };
    const quantity = Number(body.quantity);
    if (typeof body.recipeId !== "string" || !Number.isInteger(quantity) || quantity < 1 || quantity > 99) {
      throw new HttpError(400, "recipeId and a quantity from 1 to 99 are required.", "invalid_recipe_todo");
    }
    const recipe = await getDb().select({ gameRecipeId: recipes.gameRecipeId, name: recipes.name }).from(recipes)
      .innerJoin(gamePatches, eq(gamePatches.id, recipes.patchId))
      .where(and(eq(recipes.id, body.recipeId), eq(gamePatches.activationState, "active")))
      .limit(1);
    if (!recipe[0]) throw new HttpError(404, "The active recipe does not exist.", "recipe_not_found");
    const updatedAt = new Date().toISOString();
    await getDb().insert(savedRecipes).values({ userId: session.userId, ...recipe[0], quantity, updatedAt })
      .onConflictDoUpdate({ target: [savedRecipes.userId, savedRecipes.gameRecipeId], set: { quantity, updatedAt, name: recipe[0].name } });
    return Response.json({ todo: { recipeId: body.recipeId, quantity, updatedAt } }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function DELETE(request: Request) {
  try {
    assertSameOrigin(request);
    const session = await requireSession(request);
    const body = await request.json() as { recipeId?: unknown };
    if (typeof body.recipeId !== "string") throw new HttpError(400, "recipeId is required.", "invalid_recipe_todo");
    const [alias] = await getDb().select().from(recipeAliases).where(eq(recipeAliases.recipeId, body.recipeId));
    await getDb().delete(savedRecipes).where(and(eq(savedRecipes.userId, session.userId), eq(savedRecipes.gameRecipeId, alias?.gameRecipeId ?? body.recipeId)));
    return new Response(null, { status: 204, headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
}
