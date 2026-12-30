ALTER TYPE "public"."credential_kind" ADD VALUE IF NOT EXISTS 'channel';--> statement-breakpoint

CREATE TABLE "external_channel_bindings" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"agent_id" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"credential_id" text,
	"webhook_secret_credential_id" text,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint

CREATE TABLE "external_channel_conversations" (
	"binding_id" text NOT NULL,
	"external_chat_id" text NOT NULL,
	"external_user_name" text,
	"thread_id" text NOT NULL,
	"messages" jsonb DEFAULT '{"items":[]}'::jsonb NOT NULL,
	"last_message_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "external_channel_conversations_binding_id_external_chat_id_pk" PRIMARY KEY("binding_id","external_chat_id")
);
--> statement-breakpoint

ALTER TABLE "external_channel_bindings" ADD CONSTRAINT "external_channel_bindings_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_channel_conversations" ADD CONSTRAINT "external_channel_conversations_binding_id_external_channel_bindings_id_fk" FOREIGN KEY ("binding_id") REFERENCES "public"."external_channel_bindings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint

CREATE INDEX "external_channel_bindings_kind_idx" ON "external_channel_bindings" USING btree ("kind");--> statement-breakpoint
CREATE INDEX "external_channel_bindings_agent_idx" ON "external_channel_bindings" USING btree ("agent_id");--> statement-breakpoint
CREATE INDEX "external_channel_conversations_binding_idx" ON "external_channel_conversations" USING btree ("binding_id");
