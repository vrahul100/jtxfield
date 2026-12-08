CREATE TABLE "buckets" (
	"id" serial PRIMARY KEY NOT NULL,
	"member_id" integer NOT NULL,
	"node_id" integer NOT NULL,
	"project_id" integer,
	"type" varchar(30) DEFAULT 'regular',
	"source" varchar(20) NOT NULL,
	"from_phone" varchar(20) NOT NULL,
	"raw_text" text,
	"image_urls" text,
	"audio_urls" text,
	"transcripts" text,
	"domain" varchar(50),
	"intent" varchar(50),
	"project_name_raw" text,
	"suspected_project_name" text,
	"status" varchar(50) DEFAULT 'open' NOT NULL,
	"lifecycle_state" varchar(32),
	"active_until" timestamp,
	"validation_errors" text,
	"validation_attempts" integer DEFAULT 0,
	"ai_response" text,
	"extracted_data" text,
	"message_sids" text,
	"wa_sent_timestamp" timestamp,
	"wa_received_timestamp" timestamp,
	"potential_change" boolean DEFAULT false,
	"hours" numeric(10, 2),
	"is_flagged" boolean DEFAULT false,
	"flag_type" varchar(50),
	"flag_category" varchar(50),
	"flag_reason" text,
	"flag_resolution" varchar(50),
	"co_packet_id" integer,
	"reviewed_by" integer,
	"reviewed_at" timestamp,
	"latitude" numeric(10, 7),
	"longitude" numeric(10, 7),
	"address" text,
	"summary" text,
	"extraction_json" text,
	"conversation_history" text,
	"clarity_score" integer,
	"last_question_type" varchar(50),
	"conversation_state" varchar(50),
	"state_attempts" integer DEFAULT 0,
	"created_at" timestamp DEFAULT now(),
	"updated_at" timestamp DEFAULT now()
);

ALTER TABLE "buckets" ENABLE ROW LEVEL SECURITY;
CREATE TABLE "co_packets" (
	"id" serial PRIMARY KEY NOT NULL,
	"node_id" integer NOT NULL,
	"title" text NOT NULL,
	"gc_contact" text,
	"status" varchar(20) DEFAULT 'draft' NOT NULL,
	"cover_note" text,
	"markup" numeric(5, 2),
	"pdf_url" text,
	"created_at" timestamp DEFAULT now(),
	"updated_at" timestamp DEFAULT now()
);

ALTER TABLE "co_packets" ENABLE ROW LEVEL SECURITY;
CREATE TABLE "holding_tank" (
	"id" serial PRIMARY KEY NOT NULL,
	"from_phone" varchar(20) NOT NULL,
	"source" varchar(20) NOT NULL,
	"raw_text" text,
	"image_urls" text,
	"audio_urls" text,
	"message_sid" varchar(50),
	"status" varchar(20) DEFAULT 'pending' NOT NULL,
	"created_at" timestamp DEFAULT now()
);

ALTER TABLE "holding_tank" ENABLE ROW LEVEL SECURITY;
CREATE TABLE "integration_interest" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_name" text,
	"user_email" varchar(255),
	"integration_name" varchar(100),
	"notes" text,
	"created_at" timestamp DEFAULT now()
);

ALTER TABLE "integration_interest" ENABLE ROW LEVEL SECURITY;
CREATE TABLE "members" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer,
	"phone_number" varchar(20) NOT NULL,
	"full_name" varchar(100),
	"language_preference" varchar(10) DEFAULT 'en',
	"domain" varchar(50),
	"role" varchar(50) DEFAULT 'General Labor',
	"member_kind" varchar(20) DEFAULT 'worker',
	"foreman_member_id" integer,
	"status" varchar(20) DEFAULT 'pending',
	"onboarded_at" timestamp,
	"invited_by" integer,
	"pending_node_id" integer,
	"last_confirmed_project_id" integer,
	"project_confirmed_at" timestamp,
	"created_at" timestamp DEFAULT now(),
	CONSTRAINT "members_phone_number_unique" UNIQUE("phone_number")
);

ALTER TABLE "members" ENABLE ROW LEVEL SECURITY;
CREATE TABLE "nodes" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"company_code" varchar(10),
	"default_hourly_rate" numeric(10, 2) DEFAULT '85.00',
	"timezone" varchar(64) DEFAULT 'UTC',
	"created_at" timestamp DEFAULT now(),
	CONSTRAINT "nodes_company_code_unique" UNIQUE("company_code")
);

ALTER TABLE "nodes" ENABLE ROW LEVEL SECURITY;
CREATE TABLE "projects" (
	"id" serial PRIMARY KEY NOT NULL,
	"node_id" integer NOT NULL,
	"name" text NOT NULL,
	"aliases" text,
	"radius" integer,
	"is_inbox" boolean DEFAULT false,
	"is_active" boolean DEFAULT true,
	"created_at" timestamp DEFAULT now()
);

ALTER TABLE "projects" ENABLE ROW LEVEL SECURITY;
CREATE TABLE "rate_cards" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer,
	"position_name" text NOT NULL,
	"hourly_rate" numeric(10, 2) NOT NULL,
	"created_at" timestamp DEFAULT now()
);

ALTER TABLE "rate_cards" ENABLE ROW LEVEL SECURITY;
CREATE TABLE "sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" integer NOT NULL,
	"expires_at" bigint NOT NULL
);

ALTER TABLE "sessions" ENABLE ROW LEVEL SECURITY;
CREATE TABLE "txns" (
	"id" serial PRIMARY KEY NOT NULL,
	"bucket_id" integer,
	"company_id" integer,
	"user_id" integer,
	"project_id" integer,
	"job" text,
	"evidence" text,
	"scope_description" text,
	"location" text,
	"estimated_revenue" numeric(10, 2),
	"time" numeric(10, 2),
	"labor" text,
	"material" text,
	"potential_change" boolean DEFAULT false,
	"status" varchar(20) DEFAULT 'PROCESSING',
	"created_at" timestamp DEFAULT now()
);

ALTER TABLE "txns" ENABLE ROW LEVEL SECURITY;
CREATE TABLE "users" (
	"id" serial PRIMARY KEY NOT NULL,
	"email" varchar(255) NOT NULL,
	"password_hash" text NOT NULL,
	"role" varchar(10) NOT NULL,
	"node_id" integer,
	"full_name" varchar(100),
	"is_active" boolean DEFAULT true,
	"created_at" timestamp DEFAULT now(),
	"updated_at" timestamp DEFAULT now(),
	CONSTRAINT "users_email_unique" UNIQUE("email")
);

ALTER TABLE "users" ENABLE ROW LEVEL SECURITY;
CREATE TABLE "weekly_timesheets" (
	"id" serial PRIMARY KEY NOT NULL,
	"member_id" integer NOT NULL,
	"node_id" integer NOT NULL,
	"week_start_date" timestamp NOT NULL,
	"total_hours" numeric(10, 2) DEFAULT '0',
	"billable_hours" numeric(10, 2) DEFAULT '0',
	"non_scope_hours" numeric(10, 2) DEFAULT '0',
	"status" varchar(20) DEFAULT 'pending' NOT NULL,
	"approved_by" integer,
	"created_at" timestamp DEFAULT now(),
	"updated_at" timestamp DEFAULT now()
);

ALTER TABLE "weekly_timesheets" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "buckets" ADD CONSTRAINT "buckets_member_id_members_id_fk" FOREIGN KEY ("member_id") REFERENCES "public"."members"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "buckets" ADD CONSTRAINT "buckets_node_id_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."nodes"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "buckets" ADD CONSTRAINT "buckets_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "co_packets" ADD CONSTRAINT "co_packets_node_id_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."nodes"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "members" ADD CONSTRAINT "members_company_id_nodes_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."nodes"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "members" ADD CONSTRAINT "members_pending_node_id_nodes_id_fk" FOREIGN KEY ("pending_node_id") REFERENCES "public"."nodes"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "members" ADD CONSTRAINT "members_last_confirmed_project_id_projects_id_fk" FOREIGN KEY ("last_confirmed_project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "projects" ADD CONSTRAINT "projects_node_id_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."nodes"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "rate_cards" ADD CONSTRAINT "rate_cards_company_id_nodes_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."nodes"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "txns" ADD CONSTRAINT "txns_bucket_id_buckets_id_fk" FOREIGN KEY ("bucket_id") REFERENCES "public"."buckets"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "txns" ADD CONSTRAINT "txns_company_id_nodes_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."nodes"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "txns" ADD CONSTRAINT "txns_user_id_members_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."members"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "txns" ADD CONSTRAINT "txns_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "users" ADD CONSTRAINT "users_node_id_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."nodes"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "weekly_timesheets" ADD CONSTRAINT "weekly_timesheets_member_id_members_id_fk" FOREIGN KEY ("member_id") REFERENCES "public"."members"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "weekly_timesheets" ADD CONSTRAINT "weekly_timesheets_node_id_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."nodes"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "weekly_timesheets" ADD CONSTRAINT "weekly_timesheets_approved_by_users_id_fk" FOREIGN KEY ("approved_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
-- Supabase supplies this role. A standalone PostgreSQL install uses its table owner.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        CREATE POLICY "Enable full access for service_role" ON "buckets" AS PERMISSIVE FOR ALL TO "service_role" USING (true) WITH CHECK (true);
        CREATE POLICY "Enable full access for service_role" ON "co_packets" AS PERMISSIVE FOR ALL TO "service_role" USING (true) WITH CHECK (true);
        CREATE POLICY "Enable full access for service_role" ON "holding_tank" AS PERMISSIVE FOR ALL TO "service_role" USING (true) WITH CHECK (true);
        CREATE POLICY "Enable full access for service_role" ON "integration_interest" AS PERMISSIVE FOR ALL TO "service_role" USING (true) WITH CHECK (true);
        CREATE POLICY "Enable full access for service_role" ON "members" AS PERMISSIVE FOR ALL TO "service_role" USING (true) WITH CHECK (true);
        CREATE POLICY "Enable full access for service_role" ON "nodes" AS PERMISSIVE FOR ALL TO "service_role" USING (true) WITH CHECK (true);
        CREATE POLICY "Enable full access for service_role" ON "projects" AS PERMISSIVE FOR ALL TO "service_role" USING (true) WITH CHECK (true);
        CREATE POLICY "Enable full access for service_role" ON "rate_cards" AS PERMISSIVE FOR ALL TO "service_role" USING (true) WITH CHECK (true);
        CREATE POLICY "Enable full access for service_role" ON "sessions" AS PERMISSIVE FOR ALL TO "service_role" USING (true) WITH CHECK (true);
        CREATE POLICY "Enable full access for service_role" ON "txns" AS PERMISSIVE FOR ALL TO "service_role" USING (true) WITH CHECK (true);
        CREATE POLICY "Enable full access for service_role" ON "users" AS PERMISSIVE FOR ALL TO "service_role" USING (true) WITH CHECK (true);
        CREATE POLICY "Enable full access for service_role" ON "weekly_timesheets" AS PERMISSIVE FOR ALL TO "service_role" USING (true) WITH CHECK (true);
    END IF;
END $$;

-- Runtime fields and uniqueness used by the existing intake handlers.
ALTER TABLE members ADD COLUMN last_inbound_at timestamptz;

ALTER TABLE members
    ADD COLUMN pending_item_count integer DEFAULT 0,
    ADD COLUMN pending_ticket_count integer DEFAULT 0,
    ADD COLUMN last_summary_sent_at timestamptz;
