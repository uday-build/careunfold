CREATE TABLE "visit_conversation" (
  "id" uuid PRIMARY KEY NOT NULL,
  "visit_id" uuid NOT NULL REFERENCES "visit"("id") ON DELETE CASCADE,
  "household_id" uuid NOT NULL REFERENCES "household"("id") ON DELETE CASCADE,
  "created_by_user_id" text NOT NULL REFERENCES "user"("id") ON DELETE RESTRICT,
  "current_understanding" text,
  "version" integer NOT NULL DEFAULT 1,
  "created_at" timestamp with time zone NOT NULL,
  "updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "visit_conversation_visit_idx" ON "visit_conversation" ("visit_id");
--> statement-breakpoint
CREATE INDEX "visit_conversation_household_idx" ON "visit_conversation" ("household_id");
--> statement-breakpoint
CREATE TABLE "visit_conversation_message" (
  "id" uuid PRIMARY KEY NOT NULL,
  "conversation_id" uuid NOT NULL REFERENCES "visit_conversation"("id") ON DELETE CASCADE,
  "role" text NOT NULL,
  "content" text NOT NULL,
  "payload" jsonb,
  "created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX "visit_conversation_message_conversation_idx" ON "visit_conversation_message" ("conversation_id", "created_at");
--> statement-breakpoint
ALTER TABLE "visit_conversation" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "visit_conversation_message" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon')
     AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    CREATE POLICY no_api_access ON "visit_conversation" FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);
    CREATE POLICY no_api_access ON "visit_conversation_message" FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);
  ELSE
    CREATE POLICY no_api_access ON "visit_conversation" FOR ALL USING (false) WITH CHECK (false);
    CREATE POLICY no_api_access ON "visit_conversation_message" FOR ALL USING (false) WITH CHECK (false);
  END IF;
  REVOKE ALL ON TABLE "visit_conversation" FROM PUBLIC;
  REVOKE ALL ON TABLE "visit_conversation_message" FROM PUBLIC;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE "visit_conversation" FROM anon;
    REVOKE ALL ON TABLE "visit_conversation_message" FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON TABLE "visit_conversation" FROM authenticated;
    REVOKE ALL ON TABLE "visit_conversation_message" FROM authenticated;
  END IF;
END $$;
