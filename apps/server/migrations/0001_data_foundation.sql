CREATE TABLE "athlete_settings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"effective_from" date NOT NULL,
	"ftp_w" real,
	"threshold_hr_bpm" real,
	"max_hr_bpm" real,
	"resting_hr_bpm" real,
	"threshold_pace_mps" real,
	"hr_zone_bounds_bpm" jsonb,
	"power_zone_bounds_w" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "audit_log" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"actor" text NOT NULL,
	"tool" text NOT NULL,
	"entity_type" text NOT NULL,
	"entity_id" text NOT NULL,
	"action" text NOT NULL,
	"before" jsonb,
	"after" jsonb,
	"undone_at" timestamp with time zone,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"credential_mode" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"status_detail" text,
	"external_user_id" text,
	"credentials" text NOT NULL,
	"scopes" text,
	"sync_state" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"last_synced_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "daily_aggregates" (
	"user_id" uuid NOT NULL,
	"data_source_id" uuid NOT NULL,
	"metric_id" smallint NOT NULL,
	"local_date" date NOT NULL,
	"computed_by" text NOT NULL,
	"sum" double precision,
	"avg" double precision,
	"min" double precision,
	"max" double precision,
	"last" double precision,
	"count" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "daily_aggregates_data_source_id_metric_id_local_date_computed_by_pk" PRIMARY KEY("data_source_id","metric_id","local_date","computed_by")
);
--> statement-breakpoint
CREATE TABLE "daily_load" (
	"user_id" uuid NOT NULL,
	"local_date" date NOT NULL,
	"training_stress" real NOT NULL,
	"ctl" real NOT NULL,
	"atl" real NOT NULL,
	"tsb" real NOT NULL,
	CONSTRAINT "daily_load_user_id_local_date_pk" PRIMARY KEY("user_id","local_date")
);
--> statement-breakpoint
CREATE TABLE "data_sources" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"connection_id" uuid,
	"key" text NOT NULL,
	"manufacturer" text,
	"device_model" text,
	"device_type" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"data_source_id" uuid NOT NULL,
	"external_id" text,
	"category" text NOT NULL,
	"name" text,
	"start_at" timestamp with time zone NOT NULL,
	"end_at" timestamp with time zone NOT NULL,
	"utc_offset_seconds" integer,
	"time_zone" text,
	"local_date" date NOT NULL,
	"entry_method" text NOT NULL,
	"provider_state" text,
	"raw_payload_id" uuid,
	"duplicate_of" uuid,
	"edited_fields" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "metric_types" (
	"id" smallint PRIMARY KEY NOT NULL,
	"code" text NOT NULL,
	"unit" text NOT NULL,
	"kind" text NOT NULL,
	"category" text NOT NULL,
	"label" text NOT NULL,
	CONSTRAINT "metric_types_code_unique" UNIQUE("code")
);
--> statement-breakpoint
CREATE TABLE "notes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "raw_payloads" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"kind" text NOT NULL,
	"connection_id" uuid,
	"filename" text,
	"content_hash" text NOT NULL,
	"json" jsonb,
	"file" "bytea",
	"status" text DEFAULT 'pending' NOT NULL,
	"error" text,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "samples" (
	"user_id" uuid NOT NULL,
	"data_source_id" uuid NOT NULL,
	"metric_id" smallint NOT NULL,
	"recorded_at" timestamp with time zone NOT NULL,
	"utc_offset_seconds" integer,
	"window_seconds" integer,
	"value" double precision NOT NULL,
	CONSTRAINT "samples_data_source_id_metric_id_recorded_at_pk" PRIMARY KEY("data_source_id","metric_id","recorded_at")
);
--> statement-breakpoint
CREATE TABLE "scores" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"data_source_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"local_date" date NOT NULL,
	"value" real NOT NULL,
	"scale_max" real,
	"qualifier" text,
	"components" jsonb,
	"event_id" uuid
);
--> statement-breakpoint
CREATE TABLE "sleep_details" (
	"event_id" uuid PRIMARY KEY NOT NULL,
	"is_nap" boolean DEFAULT false NOT NULL,
	"in_bed_s" real,
	"asleep_s" real,
	"deep_s" real,
	"light_s" real,
	"rem_s" real,
	"awake_s" real,
	"efficiency_pct" real,
	"latency_s" real,
	"stages" jsonb
);
--> statement-breakpoint
CREATE TABLE "source_priorities" (
	"user_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"rank" smallint NOT NULL,
	CONSTRAINT "source_priorities_user_id_provider_pk" PRIMARY KEY("user_id","provider")
);
--> statement-breakpoint
CREATE TABLE "workout_details" (
	"event_id" uuid PRIMARY KEY NOT NULL,
	"sport" text NOT NULL,
	"sub_sport" text DEFAULT 'generic' NOT NULL,
	"elapsed_time_s" real,
	"moving_time_s" real,
	"distance_m" double precision,
	"elevation_gain_m" real,
	"elevation_loss_m" real,
	"avg_hr_bpm" real,
	"max_hr_bpm" real,
	"avg_power_w" real,
	"max_power_w" real,
	"normalized_power_w" real,
	"avg_speed_mps" real,
	"max_speed_mps" real,
	"avg_cadence_rpm" real,
	"max_cadence_rpm" real,
	"energy_kcal" real,
	"work_kj" real,
	"avg_temperature_c" real,
	"pool_length_m" real,
	"start_lat" double precision,
	"start_lng" double precision,
	"intensity_factor" real,
	"training_stress" real,
	"training_stress_method" text,
	"hr_zone_seconds" jsonb,
	"power_zone_seconds" jsonb
);
--> statement-breakpoint
CREATE TABLE "workout_laps" (
	"event_id" uuid NOT NULL,
	"index" smallint NOT NULL,
	"start_at" timestamp with time zone NOT NULL,
	"elapsed_time_s" real,
	"moving_time_s" real,
	"distance_m" double precision,
	"avg_hr_bpm" real,
	"max_hr_bpm" real,
	"avg_power_w" real,
	"avg_speed_mps" real,
	"avg_cadence_rpm" real,
	"elevation_gain_m" real,
	"trigger_method" text,
	CONSTRAINT "workout_laps_event_id_index_pk" PRIMARY KEY("event_id","index")
);
--> statement-breakpoint
CREATE TABLE "workout_streams" (
	"event_id" uuid NOT NULL,
	"channel" text NOT NULL,
	"sample_count" integer NOT NULL,
	"data" "bytea" NOT NULL,
	CONSTRAINT "workout_streams_event_id_channel_pk" PRIMARY KEY("event_id","channel")
);
--> statement-breakpoint
ALTER TABLE "athlete_settings" ADD CONSTRAINT "athlete_settings_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_log" ADD CONSTRAINT "audit_log_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connections" ADD CONSTRAINT "connections_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "daily_aggregates" ADD CONSTRAINT "daily_aggregates_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "daily_aggregates" ADD CONSTRAINT "daily_aggregates_data_source_id_data_sources_id_fk" FOREIGN KEY ("data_source_id") REFERENCES "public"."data_sources"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "daily_load" ADD CONSTRAINT "daily_load_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "data_sources" ADD CONSTRAINT "data_sources_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "data_sources" ADD CONSTRAINT "data_sources_connection_id_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."connections"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_data_source_id_data_sources_id_fk" FOREIGN KEY ("data_source_id") REFERENCES "public"."data_sources"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_raw_payload_id_raw_payloads_id_fk" FOREIGN KEY ("raw_payload_id") REFERENCES "public"."raw_payloads"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notes" ADD CONSTRAINT "notes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "raw_payloads" ADD CONSTRAINT "raw_payloads_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "raw_payloads" ADD CONSTRAINT "raw_payloads_connection_id_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."connections"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "samples" ADD CONSTRAINT "samples_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "samples" ADD CONSTRAINT "samples_data_source_id_data_sources_id_fk" FOREIGN KEY ("data_source_id") REFERENCES "public"."data_sources"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scores" ADD CONSTRAINT "scores_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scores" ADD CONSTRAINT "scores_data_source_id_data_sources_id_fk" FOREIGN KEY ("data_source_id") REFERENCES "public"."data_sources"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scores" ADD CONSTRAINT "scores_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sleep_details" ADD CONSTRAINT "sleep_details_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_priorities" ADD CONSTRAINT "source_priorities_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workout_details" ADD CONSTRAINT "workout_details_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workout_laps" ADD CONSTRAINT "workout_laps_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workout_streams" ADD CONSTRAINT "workout_streams_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "athlete_settings_user_date_uq" ON "athlete_settings" USING btree ("user_id","effective_from");--> statement-breakpoint
CREATE INDEX "audit_log_user_at_idx" ON "audit_log" USING btree ("user_id","at");--> statement-breakpoint
CREATE UNIQUE INDEX "connections_user_provider_uq" ON "connections" USING btree ("user_id","provider");--> statement-breakpoint
CREATE INDEX "connections_provider_external_idx" ON "connections" USING btree ("provider","external_user_id");--> statement-breakpoint
CREATE INDEX "daily_aggregates_user_metric_date_idx" ON "daily_aggregates" USING btree ("user_id","metric_id","local_date");--> statement-breakpoint
CREATE UNIQUE INDEX "data_sources_identity_uq" ON "data_sources" USING btree ("user_id","provider","key");--> statement-breakpoint
CREATE UNIQUE INDEX "events_source_external_uq" ON "events" USING btree ("data_source_id","category","external_id") WHERE "events"."external_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "events_source_time_uq" ON "events" USING btree ("data_source_id","category","start_at","end_at") WHERE "events"."external_id" is null;--> statement-breakpoint
CREATE INDEX "events_user_start_idx" ON "events" USING btree ("user_id","category","start_at");--> statement-breakpoint
CREATE INDEX "notes_user_updated_idx" ON "notes" USING btree ("user_id","updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "raw_payloads_dedup_uq" ON "raw_payloads" USING btree ("user_id","provider","kind","content_hash");--> statement-breakpoint
CREATE INDEX "raw_payloads_user_received_idx" ON "raw_payloads" USING btree ("user_id","received_at");--> statement-breakpoint
CREATE INDEX "samples_user_metric_time_idx" ON "samples" USING btree ("user_id","metric_id","recorded_at");--> statement-breakpoint
CREATE UNIQUE INDEX "scores_source_kind_date_uq" ON "scores" USING btree ("data_source_id","kind","local_date");