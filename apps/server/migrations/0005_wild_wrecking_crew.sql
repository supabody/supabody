CREATE TABLE "apple_health_links" (
	"connection_id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"token_created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"send_nutrition" boolean DEFAULT false NOT NULL,
	"include_water" boolean DEFAULT false NOT NULL,
	"nutrition_from" date,
	"lease_until" timestamp with time zone,
	CONSTRAINT "apple_health_links_user_id_unique" UNIQUE("user_id"),
	CONSTRAINT "apple_health_links_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "apple_health_sent_days" (
	"user_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"local_date" date NOT NULL,
	"sent_values" jsonb,
	"top_ups" integer DEFAULT 0 NOT NULL,
	"offers" integer DEFAULT 0 NOT NULL,
	"notified" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"first_sent_at" timestamp with time zone,
	"last_sent_at" timestamp with time zone,
	CONSTRAINT "apple_health_sent_days_user_id_local_date_pk" PRIMARY KEY("user_id","local_date")
);
--> statement-breakpoint
ALTER TABLE "apple_health_links" ADD CONSTRAINT "apple_health_links_connection_id_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "apple_health_links" ADD CONSTRAINT "apple_health_links_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "apple_health_sent_days" ADD CONSTRAINT "apple_health_sent_days_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "apple_health_sent_days" ADD CONSTRAINT "apple_health_sent_days_connection_id_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."connections"("id") ON DELETE cascade ON UPDATE no action;