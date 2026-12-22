import type { RecipesResponse, RecipeTodoDto } from "./contracts/api";

export function resolvePlan(data: RecipesResponse, entries: RecipeTodoDto[]) {
  const active = new Map(data.recipes.map((recipe) => [recipe.gameRecipeId ?? recipe.id, recipe]));
  const aliases = new Map(data.aliases?.map((alias) => [alias.recipeId, alias]));
  const resolved = new Map<string, RecipeTodoDto>();
  for (const entry of entries) {
    const alias = aliases.get(entry.recipeId);
    const key = entry.gameRecipeId ?? alias?.gameRecipeId ?? entry.recipeId;
    const recipe = active.get(key);
    if (resolved.has(key) && recipe?.id !== entry.recipeId) continue;
    resolved.set(key, {
      gameRecipeId: key,
      recipeId: recipe?.id ?? key,
      quantity: entry.quantity,
      name: recipe?.name ?? entry.name ?? alias?.name ?? "Unknown recipe",
    });
  }
  return [...resolved.values()];
}
