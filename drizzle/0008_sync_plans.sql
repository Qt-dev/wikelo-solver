CREATE TABLE recipe_aliases (
  recipe_id TEXT PRIMARY KEY,
  game_recipe_id TEXT NOT NULL,
  name TEXT NOT NULL
);
INSERT INTO recipe_aliases SELECT id, game_recipe_id, name FROM recipes;
CREATE TRIGGER remember_recipe AFTER INSERT ON recipes BEGIN
  INSERT INTO recipe_aliases VALUES (NEW.id, NEW.game_recipe_id, NEW.name)
  ON CONFLICT(recipe_id) DO UPDATE SET name=excluded.name;
END;

CREATE TABLE saved_recipes (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  game_recipe_id TEXT NOT NULL,
  name TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK(quantity BETWEEN 1 AND 99),
  updated_at TEXT NOT NULL,
  PRIMARY KEY(user_id, game_recipe_id)
);
INSERT INTO saved_recipes
SELECT user_id, stable_id, name, quantity, updated_at FROM (
  SELECT t.*, coalesce(r.game_recipe_id, t.recipe_id) AS stable_id,
    coalesce(r.name, 'Unknown recipe') AS name,
    row_number() OVER (PARTITION BY t.user_id, coalesce(r.game_recipe_id, t.recipe_id)
      ORDER BY p.activation_state='active' DESC, t.updated_at DESC, t.recipe_id) AS priority
  FROM user_recipe_todos t LEFT JOIN recipes r ON r.id=t.recipe_id
  LEFT JOIN game_patches p ON p.id=r.patch_id
) WHERE priority=1;

CREATE TABLE snapshot_checks (
  run_id TEXT PRIMARY KEY REFERENCES import_runs(id),
  expected_patch TEXT,
  build TEXT NOT NULL,
  evidence TEXT NOT NULL
);
CREATE TRIGGER guard_snapshot BEFORE INSERT ON snapshot_checks BEGIN
  SELECT RAISE(ABORT, 'Stale active snapshot')
  WHERE NEW.expected_patch IS NOT (SELECT id FROM game_patches WHERE activation_state='active')
    OR CAST(NEW.build AS INTEGER) < coalesce((SELECT CAST(build AS INTEGER) FROM game_patches WHERE activation_state='active'),0);
END;
