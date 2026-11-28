ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "portal_submitted" boolean DEFAULT false NOT NULL;
