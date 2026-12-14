-- paperclip:migration-compat online_compatible: the drop/add pair only runs when projects.category_id's foreign key is not yet ON DELETE SET NULL (0533 creates it that way, and production already has it), and the re-added key validates an all-NULL column of the small projects table.
-- Wired CIO fork migration (originally 0281_late_silk_fever on wiredcio/deploy,
-- renumbered after upstream's 0431, then 0441, 0452, 0500, 0501, 0510, 0520 and 0532).
-- Converts the projects.category_id foreign key to ON DELETE SET NULL.
-- Idempotent: the drop/add pair always ends in the same state, and 0533
-- already creates the constraint with SET NULL on a fresh database.
DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'projects_category_id_project_categories_id_fk' AND confdeltype <> 'n'
  ) THEN
    ALTER TABLE "projects" DROP CONSTRAINT "projects_category_id_project_categories_id_fk";
  END IF;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'projects_category_id_project_categories_id_fk') THEN
    ALTER TABLE "projects" ADD CONSTRAINT "projects_category_id_project_categories_id_fk" FOREIGN KEY ("category_id") REFERENCES "public"."project_categories"("id") ON DELETE set null ON UPDATE no action;
  END IF;
END $$;
