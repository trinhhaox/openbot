import { type AuditStore, recordAuditEvent } from "../audit";
import type { RegisteredAgent } from "../copilot";
import {
  type CredentialSecretReader,
  type CredentialStore,
  decryptCredentialForUse,
  rotateCredential,
} from "../credentials";
import type {
  ExternalChannelAdapterRegistry,
  ExternalChannelBinding,
  InboundExternalMessage,
} from "./adapter";
import type { ExternalAgentRunner } from "./ag-ui-runner";
import type { ExternalChannelStore } from "./store";

export type ExternalChannelBridgeDeps = {
  store: ExternalChannelStore;
  adapters: ExternalChannelAdapterRegistry;
  auditStore: AuditStore;
  vault: {
    reader: CredentialSecretReader;
    store?: CredentialStore;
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

export type TokenRefreshResult =
  | {
      ok: true;
      credentialId: string;
      refreshTokenCredentialId?: string;
      expiresInSeconds?: number;
    }
  | { ok: false; status: 400 | 404 | 502; error: string };

export type TestMessageResult =
  | { ok: true; messageIds: string[]; refreshedToken: boolean }
  | { ok: false; status: 400 | 404 | 502; error: string };

export type ExternalChannelBridge = {
  handleWebhook(input: {
    kind: string;
    bindingId: string;
    headers: Headers;
    rawBody: string;
  }): Promise<WebhookHandleResult>;
  processInboundMessage(input: {
    binding: ExternalChannelBinding;
    message: InboundExternalMessage;
  }): Promise<WebhookHandleResult>;
  refreshToken(
    bindingId: string,
    actorUserId?: string,
  ): Promise<TokenRefreshResult>;
  sendTestMessage(input: {
    bindingId: string;
    externalChatId: string;
    text: string;
    actorUserId?: string;
  }): Promise<TestMessageResult>;
};

const MAX_SEEN_EVENT_IDS = 1000;

export function createExternalChannelBridge(
  deps: ExternalChannelBridgeDeps,
): ExternalChannelBridge {
  const mintThreadId =
    deps.mintThreadId ?? (() => `ext_thread_${crypto.randomUUID()}`);
  const seenEventKeys = new Set<string>();

  function rememberEvent(bindingId: string, eventId: string): boolean {
    const key = `${bindingId}:${eventId}`;
    if (seenEventKeys.has(key)) {
      return false;
    }
    seenEventKeys.add(key);
    if (seenEventKeys.size > MAX_SEEN_EVENT_IDS) {
      const oldest = seenEventKeys.values().next().value;
      if (oldest) seenEventKeys.delete(oldest);
    }
    return true;
  }

  async function safeAudit(
    eventType:
      | "external_channel.message_received"
      | "external_channel.reply_sent"
      | "external_channel.refused"
      | "external_channel.failed"
      | "external_channel.token_refreshed"
      | "external_channel.test_sent",
    bindingId: string,
    payload: Record<string, unknown>,
    actorUserId?: string,
  ) {
    try {
      await recordAuditEvent(deps.auditStore, {
        eventType,
        targetType: "external_channel",
        targetId: bindingId,
        ...(actorUserId ? { actorUserId } : {}),
        payload,
      });
    } catch {
      // Audit failures must not crash webhook handling, though in production Postgres is available.
    }
  }

  async function refreshBindingToken(
    bindingId: string,
    actorUserId?: string,
  ): Promise<TokenRefreshResult> {
    const binding = await deps.store.getBinding(bindingId);
    if (!binding) {
      return {
        ok: false,
        status: 404,
        error: "External channel binding not found.",
      };
    }

    const adapter = deps.adapters.get(binding.kind);
    if (!adapter?.refreshAccessToken) {
      return {
        ok: false,
        status: 400,
        error: `Channel adapter "${binding.kind}" does not support token refresh.`,
      };
    }

    if (!deps.vault.store) {
      return {
        ok: false,
        status: 502,
        error: "Credential vault writer is not configured.",
      };
    }

    const refreshCredId =
      typeof binding.config.refreshTokenCredentialId === "string"
        ? binding.config.refreshTokenCredentialId.trim()
        : "";
    if (!refreshCredId) {
      return {
        ok: false,
        status: 400,
        error:
          "Binding does not have refreshTokenCredentialId configured in config.",
      };
    }
    if (!binding.webhookSecretCredentialId) {
      return {
        ok: false,
        status: 400,
        error:
          "Binding does not have webhookSecretCredentialId (app secret) configured.",
      };
    }

    let refreshToken: string;
    let appSecret: string;
    try {
      refreshToken = await decryptCredentialForUse(
        deps.vault.encryptionKey,
        deps.vault.reader,
        refreshCredId,
      );
      appSecret = await decryptCredentialForUse(
        deps.vault.encryptionKey,
        deps.vault.reader,
        binding.webhookSecretCredentialId,
      );
    } catch (error) {
      return {
        ok: false,
        status: 502,
        error:
          error instanceof Error
            ? error.message
            : "Could not read refresh credentials from vault.",
      };
    }

    try {
      const refreshed = await adapter.refreshAccessToken({
        config: binding.config,
        refreshToken,
        appSecret,
      });

      const vaultService = {
        encryptionKey: deps.vault.encryptionKey,
        store: deps.vault.store,
        auditStore: deps.auditStore,
      };

      let newAccessCredId: string;
      if (binding.credentialId) {
        const rotated = await rotateCredential(vaultService, {
          previousCredentialId: binding.credentialId,
          kind: "channel",
          provider: binding.kind,
          keyId: `${binding.id}:access-token`,
          metadata: { bindingId: binding.id, rotatedBy: "auto-refresh" },
          plaintext: refreshed.accessToken,
          actorUserId,
        });
        newAccessCredId = rotated.id;
      } else {
        const created = await deps.vault.store.create({
          kind: "channel",
          provider: binding.kind,
          keyId: `${binding.id}:access-token`,
          metadata: { bindingId: binding.id },
          encryptedValue: refreshed.accessToken,
        });
        newAccessCredId = created.id;
      }

      let newRefreshCredId = refreshCredId;
      if (refreshed.refreshToken) {
        const rotatedRefresh = await rotateCredential(vaultService, {
          previousCredentialId: refreshCredId,
          kind: "channel",
          provider: binding.kind,
          keyId: `${binding.id}:refresh-token`,
          metadata: { bindingId: binding.id, rotatedBy: "auto-refresh" },
          plaintext: refreshed.refreshToken,
          actorUserId,
        });
        newRefreshCredId = rotatedRefresh.id;
      }

      await deps.store.updateBinding(binding.id, {
        credentialId: newAccessCredId,
        config: {
          ...binding.config,
          refreshTokenCredentialId: newRefreshCredId,
        },
      });

      await safeAudit(
        "external_channel.token_refreshed",
        binding.id,
        {
          kind: binding.kind,
          rotatedRefreshToken: Boolean(refreshed.refreshToken),
          ...(refreshed.expiresInSeconds !== undefined
            ? { expiresInSeconds: refreshed.expiresInSeconds }
            : {}),
        },
        actorUserId,
      );

      return {
        ok: true,
        credentialId: newAccessCredId,
        refreshTokenCredentialId: newRefreshCredId,
        ...(refreshed.expiresInSeconds !== undefined
          ? { expiresInSeconds: refreshed.expiresInSeconds }
          : {}),
      };
    } catch (error) {
      await safeAudit(
        "external_channel.failed",
        binding.id,
        {
          kind: binding.kind,
          reason: "token_refresh_failed",
          error: error instanceof Error ? error.message : String(error),
        },
        actorUserId,
      );
      return {
        ok: false,
        status: 502,
        error:
          error instanceof Error
            ? error.message
            : "Failed to refresh channel access token.",
      };
    }
  }

  async function sendWithAutoRefresh(input: {
    bindingId: string;
    kind: string;
    config: Record<string, unknown>;
    credentialId: string;
    externalChatId: string;
    text: string;
    actorUserId?: string;
  }): Promise<{ messageIds: string[]; refreshedToken: boolean }> {
    const adapter = deps.adapters.get(input.kind);
    if (!adapter) {
      throw new Error(`Unknown external channel adapter: ${input.kind}`);
    }

    const accessToken = await decryptCredentialForUse(
      deps.vault.encryptionKey,
      deps.vault.reader,
      input.credentialId,
    );

    try {
      const sent = await adapter.sendReply({
        externalChatId: input.externalChatId,
        text: input.text,
        config: input.config,
        accessToken,
      });
      return { messageIds: sent.messageIds, refreshedToken: false };
    } catch (error) {
      const canAutoRefresh =
        Boolean(adapter.isTokenExpiredError?.(error)) &&
        Boolean(adapter.refreshAccessToken) &&
        typeof input.config.refreshTokenCredentialId === "string" &&
        input.config.refreshTokenCredentialId.trim().length > 0;

      if (!canAutoRefresh) {
        throw error;
      }

      const refreshed = await refreshBindingToken(
        input.bindingId,
        input.actorUserId,
      );
      if (!refreshed.ok) {
        throw new Error(
          `Access token expired and auto-refresh failed: ${refreshed.error}`,
        );
      }

      const updatedToken = await decryptCredentialForUse(
        deps.vault.encryptionKey,
        deps.vault.reader,
        refreshed.credentialId,
      );
      const retried = await adapter.sendReply({
        externalChatId: input.externalChatId,
        text: input.text,
        config: input.config,
        accessToken: updatedToken,
      });
      return { messageIds: retried.messageIds, refreshedToken: true };
    }
  }

  async function processInboundMessage(input: {
    binding: ExternalChannelBinding;
    message: InboundExternalMessage;
  }): Promise<WebhookHandleResult> {
    const { binding, message: inbound } = input;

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

    if (!rememberEvent(binding.id, inbound.eventId)) {
      return {
        status: 200,
        body: { ok: true, duplicate: true, eventId: inbound.eventId },
      };
    }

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

      const sent = await sendWithAutoRefresh({
        bindingId: binding.id,
        kind: binding.kind,
        config: binding.config,
        credentialId: binding.credentialId,
        externalChatId: inbound.externalChatId,
        text: reply.text,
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
        refreshedToken: sent.refreshedToken,
      });

      return {
        status: 200,
        body: {
          ok: true,
          replied: true,
          threadId,
          messageIds: sent.messageIds,
          refreshedToken: sent.refreshedToken,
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
  }

  return {
    refreshToken: refreshBindingToken,
    processInboundMessage,

    async sendTestMessage({ bindingId, externalChatId, text, actorUserId }) {
      const binding = await deps.store.getBinding(bindingId);
      if (!binding) {
        return {
          ok: false,
          status: 404,
          error: "External channel binding not found.",
        };
      }
      if (!binding.credentialId) {
        return {
          ok: false,
          status: 400,
          error: "Channel access token credential is not configured.",
        };
      }
      if (!externalChatId.trim() || !text.trim()) {
        return {
          ok: false,
          status: 400,
          error: "externalChatId and text are required.",
        };
      }

      try {
        const sent = await sendWithAutoRefresh({
          bindingId: binding.id,
          kind: binding.kind,
          config: binding.config,
          credentialId: binding.credentialId,
          externalChatId: externalChatId.trim(),
          text: text.trim(),
          actorUserId,
        });
        await safeAudit(
          "external_channel.test_sent",
          binding.id,
          {
            kind: binding.kind,
            externalChatId: externalChatId.trim(),
            messageCount: sent.messageIds.length,
            refreshedToken: sent.refreshedToken,
          },
          actorUserId,
        );
        return {
          ok: true,
          messageIds: sent.messageIds,
          refreshedToken: sent.refreshedToken,
        };
      } catch (error) {
        await safeAudit(
          "external_channel.failed",
          binding.id,
          {
            kind: binding.kind,
            reason: "test_message_failed",
            error: error instanceof Error ? error.message : String(error),
          },
          actorUserId,
        );
        return {
          ok: false,
          status: 502,
          error:
            error instanceof Error
              ? error.message
              : "Failed to send test message.",
        };
      }
    },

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

      return processInboundMessage({
        binding,
        message: parsed.message,
      });
    },
  };
}
