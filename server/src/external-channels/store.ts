import { and, desc, eq } from "drizzle-orm";
import type { Database } from "../db/client";
import {
  externalChannelBindings,
  externalChannelConversations,
} from "../db/schema";
import type { ExternalChannelBinding, ExternalChannelKind } from "./adapter";

export type ConversationTurnMessage = {
  role: "user" | "assistant";
  content: string;
  at: string;
};

export type ExternalChannelConversation = {
  bindingId: string;
  externalChatId: string;
  externalUserName: string | null;
  threadId: string;
  messages: ConversationTurnMessage[];
  lastMessageAt: string | null;
};

export type CreateExternalChannelBindingInput = {
  id?: string;
  kind: ExternalChannelKind;
  name: string;
  agentId: string;
  enabled: boolean;
  credentialId: string | null;
  webhookSecretCredentialId: string | null;
  config: Record<string, unknown>;
  createdBy: string;
};

export type UpdateExternalChannelBindingInput = {
  name?: string;
  agentId?: string;
  enabled?: boolean;
  credentialId?: string | null;
  webhookSecretCredentialId?: string | null;
  config?: Record<string, unknown>;
};

export type ExternalChannelStore = {
  listBindings(): Promise<ExternalChannelBinding[]>;
  getBinding(id: string): Promise<ExternalChannelBinding | null>;
  createBinding(
    input: CreateExternalChannelBindingInput,
  ): Promise<ExternalChannelBinding>;
  updateBinding(
    id: string,
    patch: UpdateExternalChannelBindingInput,
  ): Promise<ExternalChannelBinding | null>;
  deleteBinding(id: string): Promise<boolean>;
  getConversation(
    bindingId: string,
    externalChatId: string,
  ): Promise<ExternalChannelConversation | null>;
  saveConversationTurn(input: {
    bindingId: string;
    externalChatId: string;
    externalUserName?: string;
    threadId: string;
    userMessage: string;
    assistantMessage: string;
    maxMessages?: number;
  }): Promise<ExternalChannelConversation>;
};

const DEFAULT_MAX_CONVERSATION_MESSAGES = 20;

function toBinding(
  row: typeof externalChannelBindings.$inferSelect,
): ExternalChannelBinding {
  return {
    id: row.id,
    kind: row.kind as ExternalChannelKind,
    name: row.name,
    agentId: row.agentId,
    enabled: row.enabled,
    credentialId: row.credentialId,
    webhookSecretCredentialId: row.webhookSecretCredentialId,
    config: (row.config ?? {}) as Record<string, unknown>,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function parseMessages(raw: unknown): ConversationTurnMessage[] {
  const list = Array.isArray(raw)
    ? raw
    : raw &&
        typeof raw === "object" &&
        Array.isArray((raw as Record<string, unknown>).items)
      ? ((raw as Record<string, unknown>).items as unknown[])
      : [];
  const valid: ConversationTurnMessage[] = [];
  for (const item of list) {
    if (
      item &&
      typeof item === "object" &&
      ((item as Record<string, unknown>).role === "user" ||
        (item as Record<string, unknown>).role === "assistant") &&
      typeof (item as Record<string, unknown>).content === "string" &&
      typeof (item as Record<string, unknown>).at === "string"
    ) {
      valid.push({
        role: (item as Record<string, unknown>).role as "user" | "assistant",
        content: (item as Record<string, unknown>).content as string,
        at: (item as Record<string, unknown>).at as string,
      });
    }
  }
  return valid;
}

function toConversation(
  row: typeof externalChannelConversations.$inferSelect,
): ExternalChannelConversation {
  return {
    bindingId: row.bindingId,
    externalChatId: row.externalChatId,
    externalUserName: row.externalUserName,
    threadId: row.threadId,
    messages: parseMessages(row.messages),
    lastMessageAt: row.lastMessageAt ? row.lastMessageAt.toISOString() : null,
  };
}

export function createExternalChannelStore(
  database: Database,
): ExternalChannelStore {
  return {
    async listBindings() {
      const rows = await database
        .select()
        .from(externalChannelBindings)
        .orderBy(desc(externalChannelBindings.createdAt));
      return rows.map(toBinding);
    },

    async getBinding(id) {
      const [row] = await database
        .select()
        .from(externalChannelBindings)
        .where(eq(externalChannelBindings.id, id))
        .limit(1);
      return row ? toBinding(row) : null;
    },

    async createBinding(input) {
      const id = input.id?.trim() || `${input.kind}_${crypto.randomUUID()}`;
      const [row] = await database
        .insert(externalChannelBindings)
        .values({
          id,
          kind: input.kind,
          name: input.name,
          agentId: input.agentId,
          enabled: input.enabled,
          credentialId: input.credentialId,
          webhookSecretCredentialId: input.webhookSecretCredentialId,
          config: input.config,
          createdBy: input.createdBy,
        })
        .returning();
      if (!row) {
        throw new Error("External channel binding could not be created.");
      }
      return toBinding(row);
    },

    async updateBinding(id, patch) {
      const updates: Partial<typeof externalChannelBindings.$inferInsert> = {
        updatedAt: new Date(),
      };
      if (patch.name !== undefined) updates.name = patch.name;
      if (patch.agentId !== undefined) updates.agentId = patch.agentId;
      if (patch.enabled !== undefined) updates.enabled = patch.enabled;
      if (patch.credentialId !== undefined) {
        updates.credentialId = patch.credentialId;
      }
      if (patch.webhookSecretCredentialId !== undefined) {
        updates.webhookSecretCredentialId = patch.webhookSecretCredentialId;
      }
      if (patch.config !== undefined) updates.config = patch.config;

      const [row] = await database
        .update(externalChannelBindings)
        .set(updates)
        .where(eq(externalChannelBindings.id, id))
        .returning();
      return row ? toBinding(row) : null;
    },

    async deleteBinding(id) {
      const deleted = await database
        .delete(externalChannelBindings)
        .where(eq(externalChannelBindings.id, id))
        .returning({ id: externalChannelBindings.id });
      return deleted.length > 0;
    },

    async getConversation(bindingId, externalChatId) {
      const [row] = await database
        .select()
        .from(externalChannelConversations)
        .where(
          and(
            eq(externalChannelConversations.bindingId, bindingId),
            eq(externalChannelConversations.externalChatId, externalChatId),
          ),
        )
        .limit(1);
      return row ? toConversation(row) : null;
    },

    async saveConversationTurn(input) {
      const existing = await this.getConversation(
        input.bindingId,
        input.externalChatId,
      );
      const now = new Date();
      const nowIso = now.toISOString();
      const maxMessages =
        input.maxMessages ?? DEFAULT_MAX_CONVERSATION_MESSAGES;
      const merged: ConversationTurnMessage[] = [
        ...(existing?.messages ?? []),
        { role: "user" as const, content: input.userMessage, at: nowIso },
        {
          role: "assistant" as const,
          content: input.assistantMessage,
          at: nowIso,
        },
      ].slice(-maxMessages);
      const storedMessages = { items: merged };

      const [row] = await database
        .insert(externalChannelConversations)
        .values({
          bindingId: input.bindingId,
          externalChatId: input.externalChatId,
          externalUserName: input.externalUserName ?? null,
          threadId: existing?.threadId ?? input.threadId,
          messages: storedMessages,
          lastMessageAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [
            externalChannelConversations.bindingId,
            externalChannelConversations.externalChatId,
          ],
          set: {
            externalUserName:
              input.externalUserName ?? existing?.externalUserName ?? null,
            messages: storedMessages,
            lastMessageAt: now,
            updatedAt: now,
          },
        })
        .returning();

      if (!row) {
        throw new Error("Could not persist external channel conversation.");
      }
      return toConversation(row);
    },
  };
}
