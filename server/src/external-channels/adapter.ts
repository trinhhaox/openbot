/**
 * Generic External Channel Adapter contract.
 *
 * Every external messaging platform (Zalo OA, Zalo Bot, Telegram, Slack...) implements this
 * interface so the bridge, audit trail, credential lookup, and admin UI stay platform-agnostic.
 */

export const externalChannelKinds = ["zalo_oa", "zalo_bot"] as const;
export type ExternalChannelKind = (typeof externalChannelKinds)[number];

export type ExternalChannelBinding = {
  id: string;
  kind: ExternalChannelKind;
  name: string;
  agentId: string;
  enabled: boolean;
  credentialId: string | null;
  webhookSecretCredentialId: string | null;
  config: Record<string, unknown>;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
};

export type InboundExternalMessage = {
  eventId: string;
  externalChatId: string;
  externalUserId: string;
  externalUserName?: string;
  text: string;
  timestamp: number;
  rawEventName: string;
};

export type ParseInboundResult =
  | { kind: "message"; message: InboundExternalMessage }
  | { kind: "ignore"; reason: string }
  | { kind: "invalid"; reason: string };

export type WebhookVerificationResult =
  | { ok: true }
  | { ok: false; reason: string };

export type ConfigValidationResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; error: string };

export type RefreshedTokenBundle = {
  accessToken: string;
  refreshToken?: string;
  expiresInSeconds?: number;
};

export type ExternalChannelAdapter = {
  readonly kind: ExternalChannelKind;
  readonly displayName: string;
  readonly description: string;
  validateConfig(config: Record<string, unknown>): ConfigValidationResult;
  verifyWebhook(input: {
    headers: Headers;
    rawBody: string;
    config: Record<string, unknown>;
    webhookSecret: string | null;
  }): WebhookVerificationResult;
  parseInbound(rawBody: string): ParseInboundResult;
  sendReply(input: {
    externalChatId: string;
    text: string;
    config: Record<string, unknown>;
    accessToken: string;
  }): Promise<{ messageIds: string[] }>;
  /** Optional token refresh hook for OAuth-backed channels such as Zalo OA. */
  refreshAccessToken?: (input: {
    config: Record<string, unknown>;
    refreshToken: string;
    appSecret: string;
  }) => Promise<RefreshedTokenBundle>;
  /** Returns true when a sendReply error indicates an expired access token eligible for auto-refresh. */
  isTokenExpiredError?: (error: unknown) => boolean;
  /** Optional long-polling hook (e.g. Zalo Bot Platform `getUpdates`) for internal LAN deployments without public HTTPS. */
  pollUpdates?: (input: {
    config: Record<string, unknown>;
    accessToken: string;
    timeoutSeconds?: number;
    signal?: AbortSignal;
  }) => Promise<{ messages: InboundExternalMessage[] }>;
};

export type ExternalChannelAdapterRegistry = {
  get(kind: string): ExternalChannelAdapter | undefined;
  list(): ExternalChannelAdapter[];
};

export function createExternalChannelAdapterRegistry(
  adapters: ExternalChannelAdapter[],
): ExternalChannelAdapterRegistry {
  const byKind = new Map<string, ExternalChannelAdapter>();
  for (const adapter of adapters) {
    byKind.set(adapter.kind, adapter);
  }
  return {
    get: (kind) => byKind.get(kind),
    list: () => [...byKind.values()],
  };
}
