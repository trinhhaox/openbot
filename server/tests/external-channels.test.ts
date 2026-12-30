import { describe, expect, it } from "bun:test";
import { createApp } from "../src/app";
import type { AuditEventInput, AuditStore } from "../src/audit";
import type { DeploymentConfig } from "../src/config";
import type { RegisteredAgent } from "../src/copilot";
import {
  type CredentialSecretReader,
  type CredentialStore,
  encryptSecret,
} from "../src/credentials";
import {
  createExternalChannelAdapterRegistry,
  type ExternalChannelBinding,
} from "../src/external-channels/adapter";
import {
  collectAgUiTextFromSse,
  createAgUiExternalRunner,
} from "../src/external-channels/ag-ui-runner";
import { createExternalChannelBridge } from "../src/external-channels/bridge";
import { createExternalChannelPoller } from "../src/external-channels/poller";
import type {
  ExternalChannelConversation,
  ExternalChannelStore,
} from "../src/external-channels/store";
import { createZaloBotAdapter } from "../src/external-channels/zalo-bot";
import {
  computeZaloOaSignature,
  createZaloOaAdapter,
  splitZaloMessage,
} from "../src/external-channels/zalo-oa";

const TEST_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");

function createMemoryStore(): ExternalChannelStore {
  const bindings = new Map<string, ExternalChannelBinding>();
  const conversations = new Map<string, ExternalChannelConversation>();

  return {
    async listBindings() {
      return [...bindings.values()];
    },
    async getBinding(id) {
      return bindings.get(id) ?? null;
    },
    async createBinding(input) {
      const now = new Date().toISOString();
      const binding: ExternalChannelBinding = {
        id: input.id ?? `${input.kind}_${crypto.randomUUID()}`,
        kind: input.kind,
        name: input.name,
        agentId: input.agentId,
        enabled: input.enabled,
        credentialId: input.credentialId,
        webhookSecretCredentialId: input.webhookSecretCredentialId,
        config: input.config,
        createdBy: input.createdBy,
        createdAt: now,
        updatedAt: now,
      };
      bindings.set(binding.id, binding);
      return binding;
    },
    async updateBinding(id, patch) {
      const current = bindings.get(id);
      if (!current) return null;
      const updated: ExternalChannelBinding = {
        ...current,
        ...patch,
        updatedAt: new Date().toISOString(),
      };
      bindings.set(id, updated);
      return updated;
    },
    async deleteBinding(id) {
      return bindings.delete(id);
    },
    async getConversation(bindingId, externalChatId) {
      return conversations.get(`${bindingId}:${externalChatId}`) ?? null;
    },
    async saveConversationTurn(input) {
      const key = `${input.bindingId}:${input.externalChatId}`;
      const existing = conversations.get(key);
      const now = new Date().toISOString();
      const updated: ExternalChannelConversation = {
        bindingId: input.bindingId,
        externalChatId: input.externalChatId,
        externalUserName: input.externalUserName ?? null,
        threadId: existing?.threadId ?? input.threadId,
        messages: [
          ...(existing?.messages ?? []),
          { role: "user", content: input.userMessage, at: now },
          { role: "assistant", content: input.assistantMessage, at: now },
        ].slice(-(input.maxMessages ?? 20)),
        lastMessageAt: now,
      };
      conversations.set(key, updated);
      return updated;
    },
  };
}

function createMemoryAudit(): {
  store: AuditStore;
  events: AuditEventInput[];
} {
  const events: AuditEventInput[] = [];
  return {
    events,
    store: {
      async insert(event) {
        events.push(event);
      },
    },
  };
}

function createMemoryVault(secrets: Record<string, string>) {
  const entries = new Map<
    string,
    { encryptedValue: string; revokedAt: Date | null }
  >();
  let seq = 1;
  const ready = Promise.all(
    Object.entries(secrets).map(async ([id, plaintext]) => {
      entries.set(id, {
        encryptedValue: await encryptSecret(TEST_ENCRYPTION_KEY, plaintext),
        revokedAt: null,
      });
    }),
  );

  const reader: CredentialSecretReader = {
    async readSecret(id) {
      await ready;
      return entries.get(id) ?? null;
    },
  };

  const store: CredentialStore = {
    async create(value) {
      await ready;
      const id = `rotated-${seq++}`;
      entries.set(id, {
        encryptedValue: value.encryptedValue,
        revokedAt: null,
      });
      return { id, revokedAt: null };
    },
    async revoke(id) {
      await ready;
      const existing = entries.get(id);
      if (!existing) throw new Error("Credential was not found");
      const revokedAt = new Date();
      existing.revokedAt = revokedAt;
      return revokedAt;
    },
  };

  return { reader, store, encryptionKey: TEST_ENCRYPTION_KEY };
}

const minimalConfig: DeploymentConfig = {
  databaseUrl: "postgres://openbot:openbot@localhost:5432/openbot",
  keyEncryptionKey: TEST_ENCRYPTION_KEY,
  managedAgentAgUiUrl: "http://localhost:4200",
  tenantPackageDirectory: "../examples/fintech",
  devNoAuth: true,
  runtime: {
    mode: "intelligence",
    durableHistory: true,
    intelligenceApiUrl: "https://intelligence.example.test",
    intelligenceGatewayWsUrl: "wss://intelligence.example.test",
    intelligenceApiKey: "cpk-test",
    licenseToken: "lic-test",
  },
};

describe("Zalo OA adapter", () => {
  it("validates config and rejects missing appId", () => {
    const adapter = createZaloOaAdapter();
    expect(adapter.validateConfig({})).toEqual({
      ok: false,
      error: "Zalo OA requires a non-empty appId.",
    });
    expect(
      adapter.validateConfig({
        appId: " 12345 ",
        oaId: " 999 ",
        apiBaseUrl: "https://openapi.zalo.me/",
      }),
    ).toEqual({
      ok: true,
      value: {
        appId: "12345",
        oaId: "999",
        apiBaseUrl: "https://openapi.zalo.me",
      },
    });
  });

  it("verifies HMAC-SHA256 X-ZEvent-Signature and fails closed on mismatch", () => {
    const adapter = createZaloOaAdapter();
    const rawBody = JSON.stringify({
      app_id: "app-123",
      event_name: "user_send_text",
      timestamp: "1735540000000",
      sender: { id: "zalo-user-1" },
      message: { msg_id: "m1", text: "Xin chao" },
    });
    const secret = "oa-secret-key";
    const signature = computeZaloOaSignature({
      appId: "app-123",
      rawBody,
      timestamp: "1735540000000",
      oaSecretKey: secret,
    });

    expect(
      adapter.verifyWebhook({
        headers: new Headers({ "x-zevent-signature": signature }),
        rawBody,
        config: { appId: "app-123" },
        webhookSecret: secret,
      }),
    ).toEqual({ ok: true });

    expect(
      adapter.verifyWebhook({
        headers: new Headers({ "x-zevent-signature": "mac=deadbeef" }),
        rawBody,
        config: { appId: "app-123" },
        webhookSecret: secret,
      }).ok,
    ).toBe(false);

    expect(
      adapter.verifyWebhook({
        headers: new Headers({ "x-zevent-signature": signature }),
        rawBody,
        config: { appId: "app-123" },
        webhookSecret: null,
      }).ok,
    ).toBe(false);
  });

  it("parses user_send_text and ignores non-text events", () => {
    const adapter = createZaloOaAdapter();
    const parsed = adapter.parseInbound(
      JSON.stringify({
        event_name: "user_send_text",
        timestamp: "1735540000000",
        sender: { id: "u-1" },
        message: { msg_id: "msg-1", text: "Bao cao doanh thu hom nay" },
      }),
    );
    expect(parsed.kind).toBe("message");
    if (parsed.kind === "message") {
      expect(parsed.message.externalChatId).toBe("u-1");
      expect(parsed.message.text).toBe("Bao cao doanh thu hom nay");
    }

    const ignored = adapter.parseInbound(
      JSON.stringify({ event_name: "follow", timestamp: "1735540000000" }),
    );
    expect(ignored.kind).toBe("ignore");
  });

  it("splits long replies cleanly within Zalo message limits", () => {
    const longText = `${"a".repeat(1200)}\n${"b".repeat(1200)}`;
    const chunks = splitZaloMessage(longText, 1900);
    expect(chunks.length).toBe(2);
    expect(chunks[0]?.length).toBeLessThanOrEqual(1900);
    expect(chunks[1]?.length).toBeLessThanOrEqual(1900);
  });
});

describe("AG-UI external runner", () => {
  it("collects streamed assistant text from SSE", () => {
    const sse = [
      'data: {"type":"RUN_STARTED","threadId":"t1","runId":"r1"}',
      'data: {"type":"TEXT_MESSAGE_CONTENT","delta":"Chao "}',
      'data: {"type":"TEXT_MESSAGE_CONTENT","delta":"doi nhom!"}',
      'data: {"type":"RUN_FINISHED","threadId":"t1","runId":"r1"}',
    ].join("\n\n");

    expect(collectAgUiTextFromSse(sse)).toEqual({
      text: "Chao doi nhom!",
      error: undefined,
    });
  });

  it("invokes remote AG-UI endpoint with standing role and history", async () => {
    let capturedBody: Record<string, unknown> | null = null;
    const runner = createAgUiExternalRunner({
      fetch: (async (_url, init) => {
        capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        return new Response(
          'data: {"type":"TEXT_MESSAGE_CONTENT","delta":"OK tu Bot"}\n\n',
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }) as typeof fetch,
    });

    const agent: RegisteredAgent = {
      id: "assistant",
      name: "General Assistant",
      type: "remote_ag_ui",
      endpoint: "http://agent-bot:4200",
      standingMessage: {
        id: "standing-role:assistant",
        role: "system",
        content: "You are General Assistant.",
      },
    };

    const result = await runner({
      agent,
      threadId: "thread-1",
      history: [{ role: "user", content: "Hi", at: "2026-01-01T00:00:00Z" }],
      userMessage: "Tom tat lich hop",
      channelName: "Zalo Noi Bo",
    });

    expect(result.text).toBe("OK tu Bot");
    expect(capturedBody?.threadId).toBe("thread-1");
    expect(capturedBody?.tools).toEqual([]);
  });
});

describe("External channel bridge & routes", () => {
  it("handles valid Zalo OA webhook end-to-end and records audit trail", async () => {
    const store = createMemoryStore();
    const audit = createMemoryAudit();
    const vault = createMemoryVault({
      "cred-token": "zalo-oa-access-token",
      "cred-secret": "zalo-oa-secret",
    });

    const sentRequests: Array<{
      url: string;
      token: string | null;
      body: unknown;
    }> = [];
    const zaloAdapter = createZaloOaAdapter({
      fetch: (async (url, init) => {
        const headers = new Headers(init?.headers);
        sentRequests.push({
          url: String(url),
          token: headers.get("access_token"),
          body: JSON.parse(String(init?.body ?? "{}")),
        });
        return new Response(
          JSON.stringify({
            error: 0,
            message: "Success",
            data: { message_id: "z-msg-99" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch,
    });
    const adapters = createExternalChannelAdapterRegistry([zaloAdapter]);

    const binding = await store.createBinding({
      id: "zalo-team",
      kind: "zalo_oa",
      name: "Zalo Noi Bo",
      agentId: "assistant",
      enabled: true,
      credentialId: "cred-token",
      webhookSecretCredentialId: "cred-secret",
      config: { appId: "app-999" },
      createdBy: "admin-1",
    });

    const bridge = createExternalChannelBridge({
      store,
      adapters,
      auditStore: audit.store,
      vault,
      resolveAgent: async (agentId) =>
        agentId === "assistant"
          ? {
              id: "assistant",
              name: "General Assistant",
              type: "remote_ag_ui",
              endpoint: "http://agent-bot:4200",
              standingMessage: {
                id: "standing-role:assistant",
                role: "system",
                content: "You are General Assistant.",
              },
            }
          : null,
      runAgentTurn: async ({ userMessage }) => ({
        text: `Da nhan: ${userMessage}`,
      }),
      mintThreadId: () => "thread-zalo-1",
    });

    const app = createApp(
      minimalConfig,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      audit.store,
      undefined,
      undefined,
      undefined,
      undefined,
      { store, adapters, bridge },
    );

    const rawBody = JSON.stringify({
      app_id: "app-999",
      event_name: "user_send_text",
      timestamp: "1735540000123",
      sender: { id: "zalo-member-42" },
      message: { msg_id: "m-42", text: "Kiem tra trang thai deploy" },
    });
    const signature = computeZaloOaSignature({
      appId: "app-999",
      rawBody,
      timestamp: "1735540000123",
      oaSecretKey: "zalo-oa-secret",
    });

    const response = await app.request(`/api/webhooks/zalo/${binding.id}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-zevent-signature": signature,
      },
      body: rawBody,
    });

    expect(response.status).toBe(200);
    const json = (await response.json()) as Record<string, unknown>;
    expect(json.ok).toBe(true);
    expect(json.replied).toBe(true);
    expect(json.messageIds).toEqual(["z-msg-99"]);

    expect(sentRequests.length).toBe(1);
    expect(sentRequests[0]?.token).toBe("zalo-oa-access-token");
    expect(sentRequests[0]?.url).toBe(
      "https://openapi.zalo.me/v3.0/oa/message/cs",
    );

    const conversation = await store.getConversation(
      binding.id,
      "zalo-member-42",
    );
    expect(conversation?.messages.length).toBe(2);
    expect(conversation?.messages[1]?.content).toBe(
      "Da nhan: Kiem tra trang thai deploy",
    );

    const eventTypes = audit.events.map((e) => e.eventType);
    expect(eventTypes).toContain("external_channel.message_received");
    expect(eventTypes).toContain("external_channel.reply_sent");
  });

  it("refuses webhook when binding is disabled or signature is invalid", async () => {
    const store = createMemoryStore();
    const audit = createMemoryAudit();
    const vault = createMemoryVault({
      "cred-token": "tok",
      "cred-secret": "sec",
    });
    const adapters = createExternalChannelAdapterRegistry([
      createZaloOaAdapter(),
    ]);

    await store.createBinding({
      id: "zalo-off",
      kind: "zalo_oa",
      name: "Disabled Channel",
      agentId: "assistant",
      enabled: false,
      credentialId: "cred-token",
      webhookSecretCredentialId: "cred-secret",
      config: { appId: "app-1" },
      createdBy: "admin-1",
    });

    const bridge = createExternalChannelBridge({
      store,
      adapters,
      auditStore: audit.store,
      vault,
      resolveAgent: async () => null,
      runAgentTurn: async () => ({ text: "never" }),
    });

    const disabledResult = await bridge.handleWebhook({
      kind: "zalo_oa",
      bindingId: "zalo-off",
      headers: new Headers(),
      rawBody: "{}",
    });
    expect(disabledResult.status).toBe(403);

    await store.updateBinding("zalo-off", { enabled: true });
    const badSigResult = await bridge.handleWebhook({
      kind: "zalo_oa",
      bindingId: "zalo-off",
      headers: new Headers({ "x-zevent-signature": "mac=invalid" }),
      rawBody: JSON.stringify({ app_id: "app-1", timestamp: "123" }),
    });
    expect(badSigResult.status).toBe(401);
    expect(
      audit.events.filter((e) => e.eventType === "external_channel.refused")
        .length,
    ).toBe(2);
  });

  it("exposes admin CRUD routes for external channels", async () => {
    const store = createMemoryStore();
    const audit = createMemoryAudit();
    const adapters = createExternalChannelAdapterRegistry([
      createZaloOaAdapter(),
    ]);
    const bridge = createExternalChannelBridge({
      store,
      adapters,
      auditStore: audit.store,
      vault: createMemoryVault({}),
      resolveAgent: async () => null,
      runAgentTurn: async () => ({ text: "" }),
    });

    const app = createApp(
      minimalConfig,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      audit.store,
      undefined,
      undefined,
      undefined,
      undefined,
      { store, adapters, bridge },
    );

    const createRes = await app.request("/api/admin/external-channels", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        kind: "zalo_oa",
        name: "Team Zalo",
        agentId: "assistant",
        enabled: true,
        config: { appId: "app-555" },
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      binding: ExternalChannelBinding;
    };
    expect(created.binding.name).toBe("Team Zalo");

    const listRes = await app.request("/api/admin/external-channels");
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as {
      bindings: ExternalChannelBinding[];
    };
    expect(listed.bindings.length).toBe(1);

    const patchRes = await app.request(
      `/api/admin/external-channels/${created.binding.id}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      },
    );
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as {
      binding: ExternalChannelBinding;
    };
    expect(patched.binding.enabled).toBe(false);

    const deleteRes = await app.request(
      `/api/admin/external-channels/${created.binding.id}`,
      { method: "DELETE" },
    );
    expect(deleteRes.status).toBe(200);
  });

  it("auto-refreshes expired Zalo OA access token (-216), rotates vault credentials, and retries reply", async () => {
    const store = createMemoryStore();
    const audit = createMemoryAudit();
    const vault = createMemoryVault({
      "cred-token": "expired-oa-token",
      "cred-refresh": "old-refresh-token",
      "cred-secret": "oa-app-secret",
    });

    const usedTokens: string[] = [];
    const zaloOa = createZaloOaAdapter({
      fetch: (async (url, init) => {
        const urlStr = String(url);
        if (urlStr.includes("/v4/oa/access_token")) {
          const headers = new Headers(init?.headers);
          expect(headers.get("secret_key")).toBe("oa-app-secret");
          return new Response(
            JSON.stringify({
              access_token: "fresh-oa-token",
              refresh_token: "fresh-refresh-token",
              expires_in: "90000",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        const headers = new Headers(init?.headers);
        const token = headers.get("access_token") ?? "";
        usedTokens.push(token);
        if (token === "expired-oa-token") {
          return new Response(
            JSON.stringify({
              error: -216,
              message: "Access token has expired",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            error: 0,
            message: "Success",
            data: { message_id: "z-msg-refreshed" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch,
    });

    const adapters = createExternalChannelAdapterRegistry([zaloOa]);
    await store.createBinding({
      id: "zalo-auto",
      kind: "zalo_oa",
      name: "Zalo Auto Refresh",
      agentId: "assistant",
      enabled: true,
      credentialId: "cred-token",
      webhookSecretCredentialId: "cred-secret",
      config: {
        appId: "app-777",
        refreshTokenCredentialId: "cred-refresh",
      },
      createdBy: "admin-1",
    });

    const bridge = createExternalChannelBridge({
      store,
      adapters,
      auditStore: audit.store,
      vault,
      resolveAgent: async () => null,
      runAgentTurn: async () => ({ text: "" }),
    });

    const testResult = await bridge.sendTestMessage({
      bindingId: "zalo-auto",
      externalChatId: "user-88",
      text: "Ping thu nghiem",
      actorUserId: "admin-1",
    });

    expect(testResult).toEqual({
      ok: true,
      messageIds: ["z-msg-refreshed"],
      refreshedToken: true,
    });
    expect(usedTokens).toEqual(["expired-oa-token", "fresh-oa-token"]);

    const updatedBinding = await store.getBinding("zalo-auto");
    expect(updatedBinding?.credentialId).not.toBe("cred-token");
    expect(updatedBinding?.config.refreshTokenCredentialId).not.toBe(
      "cred-refresh",
    );
    expect((await vault.reader.readSecret("cred-token"))?.revokedAt).not.toBe(
      null,
    );
    expect((await vault.reader.readSecret("cred-refresh"))?.revokedAt).not.toBe(
      null,
    );
    expect(audit.events.map((e) => e.eventType)).toContain(
      "external_channel.token_refreshed",
    );
    expect(audit.events.map((e) => e.eventType)).toContain(
      "external_channel.test_sent",
    );
  });

  it("handles Zalo Bot Platform webhook verification, inbound parsing, and outbound sendMessage", async () => {
    const store = createMemoryStore();
    const audit = createMemoryAudit();
    const vault = createMemoryVault({
      "bot-token": "123456:zalo-bot-token",
      "bot-secret": "my-webhook-secret",
    });

    const sentUrls: string[] = [];
    const zaloBot = createZaloBotAdapter({
      fetch: (async (url) => {
        sentUrls.push(String(url));
        return new Response(
          JSON.stringify({ ok: true, result: { message_id: "zb-1" } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch,
    });
    const adapters = createExternalChannelAdapterRegistry([zaloBot]);

    await store.createBinding({
      id: "zbot-team",
      kind: "zalo_bot",
      name: "Zalo Bot Team",
      agentId: "assistant",
      enabled: true,
      credentialId: "bot-token",
      webhookSecretCredentialId: "bot-secret",
      config: {},
      createdBy: "admin-1",
    });

    const bridge = createExternalChannelBridge({
      store,
      adapters,
      auditStore: audit.store,
      vault,
      resolveAgent: async () => ({
        id: "assistant",
        name: "General Assistant",
        type: "remote_ag_ui",
        endpoint: "http://agent-bot:4200",
        standingMessage: {
          id: "standing-role:assistant",
          role: "system",
          content: "You are General Assistant.",
        },
      }),
      runAgentTurn: async ({ userMessage }) => ({
        text: `Bot tra loi: ${userMessage}`,
      }),
      mintThreadId: () => "thread-zbot-1",
    });

    const app = createApp(
      minimalConfig,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      audit.store,
      undefined,
      undefined,
      undefined,
      undefined,
      { store, adapters, bridge },
    );

    const payload = JSON.stringify({
      event_name: "message.text.received",
      message: {
        message_id: "in-1",
        text: "Bao cao KPI",
        chat: { id: "chat-99", chat_type: "PRIVATE" },
        from: { id: "u-99", display_name: "Minh" },
      },
    });

    const badRes = await app.request("/api/webhooks/zalo-bot/zbot-team", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-bot-api-secret-token": "wrong",
      },
      body: payload,
    });
    expect(badRes.status).toBe(401);

    const okRes = await app.request("/api/webhooks/zalo-bot/zbot-team", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-bot-api-secret-token": "my-webhook-secret",
      },
      body: payload,
    });
    expect(okRes.status).toBe(200);
    expect(sentUrls[0]).toBe(
      "https://bot-api.zapps.me/bot123456%3Azalo-bot-token/sendMessage",
    );

    const conv = await store.getConversation("zbot-team", "chat-99");
    expect(conv?.externalUserName).toBe("Minh");
    expect(conv?.messages[1]?.content).toBe("Bot tra loi: Bao cao KPI");
  });

  it("polls Zalo Bot getUpdates in LAN polling mode and deduplicates repeated events", async () => {
    const store = createMemoryStore();
    const audit = createMemoryAudit();
    const vault = createMemoryVault({
      "bot-token": "999:lan-bot-token",
    });

    let sentCount = 0;
    let pollCalls = 0;
    const zaloBot = createZaloBotAdapter({
      fetch: (async (url) => {
        const urlStr = String(url);
        if (urlStr.endsWith("/getUpdates")) {
          pollCalls += 1;
          if (pollCalls === 1 || pollCalls === 2) {
            // Return the exact same message_id twice to verify deduplication.
            return new Response(
              JSON.stringify({
                ok: true,
                result: {
                  event_name: "message.text.received",
                  message: {
                    message_id: "poll-msg-1",
                    text: "Kiem tra server noi bo",
                    chat: { id: "lan-chat-1", chat_type: "PRIVATE" },
                    from: { id: "lan-user-1", display_name: "Lan" },
                  },
                },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({
              ok: false,
              error_code: 408,
              description: "Timeout",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        sentCount += 1;
        return new Response(
          JSON.stringify({
            ok: true,
            result: { message_id: `out-${sentCount}` },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch,
    });

    const adapters = createExternalChannelAdapterRegistry([zaloBot]);
    await store.createBinding({
      id: "zbot-lan",
      kind: "zalo_bot",
      name: "Zalo Bot LAN",
      agentId: "assistant",
      enabled: true,
      credentialId: "bot-token",
      webhookSecretCredentialId: null,
      config: { deliveryMode: "polling" },
      createdBy: "admin-1",
    });

    let botRuns = 0;
    const bridge = createExternalChannelBridge({
      store,
      adapters,
      auditStore: audit.store,
      vault,
      resolveAgent: async () => ({
        id: "assistant",
        name: "General Assistant",
        type: "remote_ag_ui",
        endpoint: "http://agent-bot:4200",
        standingMessage: {
          id: "standing-role:assistant",
          role: "system",
          content: "You are General Assistant.",
        },
      }),
      runAgentTurn: async ({ userMessage }) => {
        botRuns += 1;
        return { text: `LAN OK: ${userMessage}` };
      },
      mintThreadId: () => "thread-lan-1",
    });

    const poller = createExternalChannelPoller({
      store,
      adapters,
      bridge,
      vault,
      timeoutSeconds: 5,
    });

    const first = await poller.pollOnce();
    expect(first).toEqual({ polledBindings: 1, processedMessages: 1 });
    expect(botRuns).toBe(1);
    expect(sentCount).toBe(1);

    // Second poll returns the same eventId -> must be deduplicated, no second bot run or reply.
    const second = await poller.pollOnce();
    expect(second).toEqual({ polledBindings: 1, processedMessages: 1 });
    expect(botRuns).toBe(1);
    expect(sentCount).toBe(1);

    // Third poll returns Zalo 408 timeout -> cleanly yields 0 messages without throwing.
    const third = await poller.pollOnce();
    expect(third).toEqual({ polledBindings: 1, processedMessages: 0 });
  });
});
