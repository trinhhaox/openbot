import {
  boolean,
  index,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import { agents } from "./core";
import { jsonb } from "./json";

const createdAt = () =>
  timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const updatedAt = () =>
  timestamp("updated_at", { withTimezone: true }).notNull().defaultNow();

/**
 * External messaging channel bindings (e.g. Zalo OA, Zalo Bot, Telegram).
 *
 * Each binding connects one external channel endpoint to a single administrator-selected Bot
 * (coworker). Secrets such as OA access tokens and webhook signing keys stay in the encrypted
 * `credentials` vault and are referenced by id here.
 */
export const externalChannelBindings = pgTable(
  "external_channel_bindings",
  {
    id: text("id").primaryKey(),
    /** Adapter identifier, e.g. `zalo_oa`. */
    kind: text("kind").notNull(),
    name: text("name").notNull(),
    /** The single coworker this external channel is permitted to invoke. */
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    enabled: boolean("enabled").notNull().default(true),
    /** Vault pointer for the outbound API token (e.g. Zalo OA access token). */
    credentialId: text("credential_id"),
    /** Vault pointer for the webhook verification secret (e.g. Zalo OA secret key). */
    webhookSecretCredentialId: text("webhook_secret_credential_id"),
    /** Adapter-specific non-secret settings (e.g. `{ appId, oaId }`). */
    config: jsonb("config").notNull().default({}),
    createdBy: text("created_by"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    index("external_channel_bindings_kind_idx").on(table.kind),
    index("external_channel_bindings_agent_idx").on(table.agentId),
  ],
);

/**
 * Conversation state per external chat mapped to an external channel binding.
 *
 * Keeps a bounded rolling window of recent turns so an AG-UI Bot receives conversational context
 * across Zalo messages without coupling webhook handling to browser sessions.
 */
export const externalChannelConversations = pgTable(
  "external_channel_conversations",
  {
    bindingId: text("binding_id")
      .notNull()
      .references(() => externalChannelBindings.id, { onDelete: "cascade" }),
    externalChatId: text("external_chat_id").notNull(),
    externalUserName: text("external_user_name"),
    threadId: text("thread_id").notNull(),
    messages: jsonb("messages").notNull().default({ items: [] }),
    lastMessageAt: timestamp("last_message_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    primaryKey({ columns: [table.bindingId, table.externalChatId] }),
    index("external_channel_conversations_binding_idx").on(table.bindingId),
  ],
);
