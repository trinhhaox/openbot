import { type AuditStore, recordAuditEvent } from "../audit";
import type { RegisteredAgent } from "../copilot";
import {
  type CredentialSecretReader,
  decryptCredentialForUse,
} from "../credentials";
import type { ExternalChannelAdapterRegistry } from "./adapter";
import type { ExternalAgentRunner } from "./ag-ui-runner";
import type { ExternalChannelStore } from "./store";

export type ExternalChannelBridgeDeps = {
  store: ExternalChannelStore;
  adapters: ExternalChannelAdapterRegistry;
  auditStore: AuditStore;
  vault: {
    reader: CredentialSecretReader;
    encryptionKey: string;
  };
  /**
   * Resolves the single Bot designated by the administrator for a binding.
   * Returning null (or an unavailable agent) fails closed.
   */
  resolveAgent: (agentId: string) => Promise<RegisteredAgent | null>;
  runAgentTurn: ExternalAgentRunner;
  /** Generates a thread id when a new external conversation starts. */
  mintThreadId?: () => string;
};

export type WebhookHandleResult =
  | { status: 200; body: Record<string, unknown> }
  | { status: 400 | 401 | 403 | 404 | 502; body: { error: string } };

export type ExternalChannelBridge = {
  handleWebhook(input: {
    kind: string;
    bindingId: string;
    headers: Headers;
    rawBody: string;
  }): Promise<WebhookHandleResult>;
};

export function createExternalChannelBridge(
  deps: ExternalChannelBridgeDeps,
): ExternalChannelBridge {
  const mintThreadId =
    deps.mintThreadId ?? (() => `ext_thread_${crypto.randomUUID()}`);

  async function safeAudit(
    eventType:
      | "external_channel.message_received"
      | "external_channel.reply_sent"
      | "external_channel.refused"
      | "external_channel.failed",
    bindingId: string,
    payload: Record<string, unknown>,
  ) {
    try {
      await recordAuditEvent(deps.auditStore, {
        eventType,
        targetType: "external_channel",
        targetId: bindingId,
        payload,
      });
    } catch {
      // Audit failures must not crash webhook handling, though in production Postgres is available.
    }
  }

  return {
    async handleWebhook({ kind, bindingId, headers, rawBody }) {
      const adapter = deps.adapters.get(kind);
      if (!adapter) {
        return {
          status: 404,
          body: { error: `Unknown external channel adapter: ${kind}` },
        };
      }

      const binding = await deps.store.getBinding(bindingId);
      if (!binding || binding.kind !== adapter.kind) {
        return {
          status: 404,
          body: { error: "External channel binding not found." },
        };
      }

      if (!binding.enabled) {
        await safeAudit("external_channel.refused", binding.id, {
          kind: binding.kind,
          agentId: binding.agentId,
          reason: "binding_disabled",
        });
        return {
          status: 403,
          body: { error: "External channel binding is disabled." },
        };
      }

      // Fail-closed: webhook verification requires an active encrypted secret credential.
      let webhookSecret: string | null = null;
      if (binding.webhookSecretCredentialId) {
        try {
          webhookSecret = await decryptCredentialForUse(
            deps.vault.encryptionKey,
            deps.vault.reader,
            binding.webhookSecretCredentialId,
          );
        } catch (error) {
          await safeAudit("external_channel.refused", binding.id, {
            kind: binding.kind,
            agentId: binding.agentId,
            reason: "webhook_secret_unavailable",
            detail: error instanceof Error ? error.message : String(error),
          });
          return {
            status: 401,
            body: { error: "Webhook verification secret is unavailable." },
          };
        }
      }

      const verification = adapter.verifyWebhook({
        headers,
        rawBody,
        config: binding.config,
        webhookSecret,
      });
      if (!verification.ok) {
        await safeAudit("external_channel.refused", binding.id, {
          kind: binding.kind,
          agentId: binding.agentId,
          reason: "invalid_webhook_signature",
          detail: verification.reason,
        });
        return {
          status: 401,
          body: { error: verification.reason },
        };
      }

      const parsed = adapter.parseInbound(rawBody);
      if (parsed.kind === "invalid") {
        return { status: 400, body: { error: parsed.reason } };
      }
      if (parsed.kind === "ignore") {
        return {
          status: 200,
          body: { ok: true, ignored: true, reason: parsed.reason },
        };
      }

      const inbound = parsed.message;
      await safeAudit("external_channel.message_received", binding.id, {
        kind: binding.kind,
        agentId: binding.agentId,
        externalChatId: inbound.externalChatId,
        eventId: inbound.eventId,
        rawEventName: inbound.rawEventName,
        textLength: inbound.text.length,
      });

      // Mode 2B: Open to any team member messaging this channel, strictly scoped to the single
      // administrator-designated Bot on the binding.
      const agent = await deps.resolveAgent(binding.agentId);
      if (agent?.type !== "remote_ag_ui") {
        await safeAudit("external_channel.refused", binding.id, {
          kind: binding.kind,
          agentId: binding.agentId,
          externalChatId: inbound.externalChatId,
          reason: !agent ? "agent_not_found" : `agent_type_${agent.type}`,
        });
        return {
          status: 403,
          body: {
            error:
              "Configured Bot is unavailable or does not support external channels.",
          },
        };
      }

      if (!binding.credentialId) {
        await safeAudit("external_channel.failed", binding.id, {
          kind: binding.kind,
          agentId: binding.agentId,
          externalChatId: inbound.externalChatId,
          reason: "missing_access_token_credential",
        });
        return {
          status: 502,
          body: { error: "Channel access token credential is not configured." },
        };
      }

      let accessToken: string;
      try {
        accessToken = await decryptCredentialForUse(
          deps.vault.encryptionKey,
          deps.vault.reader,
          binding.credentialId,
        );
      } catch (error) {
        await safeAudit("external_channel.failed", binding.id, {
          kind: binding.kind,
          agentId: binding.agentId,
          externalChatId: inbound.externalChatId,
          reason: "access_token_unavailable",
          detail: error instanceof Error ? error.message : String(error),
        });
        return {
          status: 502,
          body: { error: "Channel access token credential could not be read." },
        };
      }

      const conversation = await deps.store.getConversation(
        binding.id,
        inbound.externalChatId,
      );
      const threadId = conversation?.threadId ?? mintThreadId();

      try {
        const reply = await deps.runAgentTurn({
          agent,
          threadId,
          history: conversation?.messages ?? [],
          userMessage: inbound.text,
          channelName: binding.name,
        });

        const sent = await adapter.sendReply({
          externalChatId: inbound.externalChatId,
          text: reply.text,
          config: binding.config,
          accessToken,
        });

        await deps.store.saveConversationTurn({
          bindingId: binding.id,
          externalChatId: inbound.externalChatId,
          externalUserName: inbound.externalUserName,
          threadId,
          userMessage: inbound.text,
          assistantMessage: reply.text,
        });

        await safeAudit("external_channel.reply_sent", binding.id, {
          kind: binding.kind,
          agentId: binding.agentId,
          externalChatId: inbound.externalChatId,
          threadId,
          replyLength: reply.text.length,
          messageCount: sent.messageIds.length,
        });

        return {
          status: 200,
          body: {
            ok: true,
            replied: true,
            threadId,
            messageIds: sent.messageIds,
          },
        };
      } catch (error) {
        await safeAudit("external_channel.failed", binding.id, {
          kind: binding.kind,
          agentId: binding.agentId,
          externalChatId: inbound.externalChatId,
          threadId,
          error: error instanceof Error ? error.message : String(error),
        });
        return {
          status: 502,
          body: {
            error:
              error instanceof Error
                ? error.message
                : "Failed to process external channel message.",
          },
        };
      }
    },
  };
}
