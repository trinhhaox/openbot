import { createHash, timingSafeEqual } from "node:crypto";
import type {
  ConfigValidationResult,
  ExternalChannelAdapter,
  ParseInboundResult,
  WebhookVerificationResult,
} from "./adapter";

const DEFAULT_ZALO_OA_API_BASE_URL = "https://openapi.zalo.me";
const DEFAULT_ZALO_OAUTH_BASE_URL = "https://oauth.zaloapp.com";
const ZALO_MAX_TEXT_LENGTH = 1900;
const ZALO_TOKEN_EXPIRED_ERROR_CODE = -216;

export class ZaloTokenExpiredError extends Error {
  readonly code = ZALO_TOKEN_EXPIRED_ERROR_CODE;
  constructor(message: string) {
    super(message);
    this.name = "ZaloTokenExpiredError";
  }
}

export type ZaloOaConfig = {
  appId: string;
  oaId?: string;
  apiBaseUrl?: string;
  oauthBaseUrl?: string;
  refreshTokenCredentialId?: string;
};

type ZaloWebhookPayload = {
  app_id?: string;
  event_name?: string;
  timestamp?: string | number;
  sender?: { id?: string };
  recipient?: { id?: string };
  message?: {
    msg_id?: string;
    text?: string;
  };
};

type ZaloApiResponse = {
  error?: number;
  message?: string;
  data?: {
    message_id?: string;
  };
};

/**
 * Compute Zalo OA v3 webhook MAC:
 * `mac=sha256(appId + rawBody + timestamp + oaSecretKey)`
 */
export function computeZaloOaSignature(input: {
  appId: string;
  rawBody: string;
  timestamp: string;
  oaSecretKey: string;
}): string {
  const digest = createHash("sha256")
    .update(
      `${input.appId}${input.rawBody}${input.timestamp}${input.oaSecretKey}`,
      "utf8",
    )
    .digest("hex");
  return `mac=${digest}`;
}

export function splitZaloMessage(
  text: string,
  maxLength = ZALO_MAX_TEXT_LENGTH,
): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.length <= maxLength) return [trimmed];

  const chunks: string[] = [];
  let remaining = trimmed;

  while (remaining.length > maxLength) {
    let cut = remaining.lastIndexOf("\n", maxLength);
    if (cut < maxLength * 0.5) {
      cut = remaining.lastIndexOf(" ", maxLength);
    }
    if (cut <= 0) {
      cut = maxLength;
    }
    chunks.push(remaining.slice(0, cut).trimEnd());
    remaining = remaining.slice(cut).trimStart();
  }

  if (remaining.length > 0) {
    chunks.push(remaining);
  }
  return chunks;
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function createZaloOaAdapter(options?: {
  fetch?: typeof fetch;
}): ExternalChannelAdapter {
  const fetchImpl = options?.fetch ?? fetch;

  return {
    kind: "zalo_oa",
    displayName: "Zalo OA",
    description:
      "Connect an internal Zalo Official Account via Webhook v3 (HMAC-SHA256) and Customer Service Message API.",

    validateConfig(config: Record<string, unknown>): ConfigValidationResult {
      const appId = typeof config.appId === "string" ? config.appId.trim() : "";
      if (!appId) {
        return { ok: false, error: "Zalo OA requires a non-empty appId." };
      }

      const oaId = typeof config.oaId === "string" ? config.oaId.trim() : "";
      const apiBaseUrl =
        typeof config.apiBaseUrl === "string" ? config.apiBaseUrl.trim() : "";
      const oauthBaseUrl =
        typeof config.oauthBaseUrl === "string"
          ? config.oauthBaseUrl.trim()
          : "";
      const refreshTokenCredentialId =
        typeof config.refreshTokenCredentialId === "string"
          ? config.refreshTokenCredentialId.trim()
          : "";

      for (const [label, candidate] of [
        ["apiBaseUrl", apiBaseUrl],
        ["oauthBaseUrl", oauthBaseUrl],
      ] as const) {
        if (!candidate) continue;
        try {
          const parsed = new URL(candidate);
          if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
            return {
              ok: false,
              error: `${label} must use http or https protocol.`,
            };
          }
        } catch {
          return { ok: false, error: `${label} must be a valid URL.` };
        }
      }

      return {
        ok: true,
        value: {
          appId,
          ...(oaId ? { oaId } : {}),
          ...(apiBaseUrl ? { apiBaseUrl: apiBaseUrl.replace(/\/$/, "") } : {}),
          ...(oauthBaseUrl
            ? { oauthBaseUrl: oauthBaseUrl.replace(/\/$/, "") }
            : {}),
          ...(refreshTokenCredentialId ? { refreshTokenCredentialId } : {}),
        },
      };
    },

    verifyWebhook({
      headers,
      rawBody,
      config,
      webhookSecret,
    }): WebhookVerificationResult {
      if (!webhookSecret) {
        return {
          ok: false,
          reason: "Webhook secret credential is not configured.",
        };
      }

      const signature = headers.get("x-zevent-signature")?.trim();
      if (!signature) {
        return { ok: false, reason: "Missing X-ZEvent-Signature header." };
      }

      let payload: ZaloWebhookPayload;
      try {
        payload = JSON.parse(rawBody) as ZaloWebhookPayload;
      } catch {
        return { ok: false, reason: "Webhook payload is not valid JSON." };
      }

      const configuredAppId =
        typeof config.appId === "string" ? config.appId.trim() : "";
      const payloadAppId =
        typeof payload.app_id === "string" ? payload.app_id.trim() : "";
      const appId = configuredAppId || payloadAppId;
      if (!appId) {
        return { ok: false, reason: "Missing Zalo app_id for verification." };
      }
      if (configuredAppId && payloadAppId && configuredAppId !== payloadAppId) {
        return {
          ok: false,
          reason: "Payload app_id does not match the configured binding appId.",
        };
      }

      const timestamp =
        payload.timestamp !== undefined && payload.timestamp !== null
          ? String(payload.timestamp).trim()
          : "";
      if (!timestamp) {
        return {
          ok: false,
          reason: "Missing timestamp in Zalo webhook payload.",
        };
      }

      const expected = computeZaloOaSignature({
        appId,
        rawBody,
        timestamp,
        oaSecretKey: webhookSecret,
      });

      if (!safeEqual(signature.toLowerCase(), expected.toLowerCase())) {
        return { ok: false, reason: "Invalid Zalo OA webhook signature." };
      }

      return { ok: true };
    },

    parseInbound(rawBody: string): ParseInboundResult {
      let payload: ZaloWebhookPayload;
      try {
        payload = JSON.parse(rawBody) as ZaloWebhookPayload;
      } catch {
        return { kind: "invalid", reason: "Payload is not valid JSON." };
      }

      const eventName =
        typeof payload.event_name === "string" ? payload.event_name.trim() : "";
      if (!eventName) {
        return { kind: "invalid", reason: "Missing event_name in payload." };
      }

      if (eventName !== "user_send_text") {
        return {
          kind: "ignore",
          reason: `Unsupported Zalo OA event: ${eventName}`,
        };
      }

      const senderId =
        typeof payload.sender?.id === "string" ? payload.sender.id.trim() : "";
      const text =
        typeof payload.message?.text === "string"
          ? payload.message.text.trim()
          : "";
      if (!senderId || !text) {
        return {
          kind: "invalid",
          reason:
            "Zalo user_send_text event requires sender.id and message.text.",
        };
      }

      const eventId =
        typeof payload.message?.msg_id === "string" &&
        payload.message.msg_id.trim()
          ? payload.message.msg_id.trim()
          : `zalo_${crypto.randomUUID()}`;
      const numericTimestamp = Number(payload.timestamp);

      return {
        kind: "message",
        message: {
          eventId,
          externalChatId: senderId,
          externalUserId: senderId,
          text,
          timestamp: Number.isFinite(numericTimestamp)
            ? numericTimestamp
            : Date.now(),
          rawEventName: eventName,
        },
      };
    },

    async sendReply({ externalChatId, text, config, accessToken }) {
      const baseUrl =
        typeof config.apiBaseUrl === "string" && config.apiBaseUrl.trim()
          ? config.apiBaseUrl.trim().replace(/\/$/, "")
          : DEFAULT_ZALO_OA_API_BASE_URL;
      const chunks = splitZaloMessage(text);
      if (chunks.length === 0) {
        return { messageIds: [] };
      }

      const messageIds: string[] = [];
      for (const chunk of chunks) {
        const response = await fetchImpl(`${baseUrl}/v3.0/oa/message/cs`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            access_token: accessToken,
          },
          body: JSON.stringify({
            recipient: { user_id: externalChatId },
            message: { text: chunk },
          }),
        });

        const body = (await response
          .json()
          .catch(() => ({}))) as ZaloApiResponse;
        if (body.error === ZALO_TOKEN_EXPIRED_ERROR_CODE) {
          throw new ZaloTokenExpiredError(
            `Zalo OA access token expired or invalid (error=${body.error}): ${body.message ?? "Access token invalid"}`,
          );
        }
        if (
          !response.ok ||
          (typeof body.error === "number" && body.error !== 0)
        ) {
          throw new Error(
            `Zalo OA send failed (HTTP ${response.status}, error=${body.error ?? "unknown"}): ${body.message ?? "Unknown error"}`,
          );
        }

        if (body.data?.message_id) {
          messageIds.push(body.data.message_id);
        }
      }

      return { messageIds };
    },

    isTokenExpiredError(error: unknown): boolean {
      return error instanceof ZaloTokenExpiredError;
    },

    async refreshAccessToken({ config, refreshToken, appSecret }) {
      const appId = typeof config.appId === "string" ? config.appId.trim() : "";
      if (!appId) {
        throw new Error("Zalo OA binding is missing appId for token refresh.");
      }

      const oauthBaseUrl =
        typeof config.oauthBaseUrl === "string" && config.oauthBaseUrl.trim()
          ? config.oauthBaseUrl.trim().replace(/\/$/, "")
          : DEFAULT_ZALO_OAUTH_BASE_URL;

      const form = new URLSearchParams({
        refresh_token: refreshToken,
        app_id: appId,
        grant_type: "refresh_token",
      });

      const response = await fetchImpl(`${oauthBaseUrl}/v4/oa/access_token`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          secret_key: appSecret,
        },
        body: form.toString(),
      });

      const body = (await response.json().catch(() => ({}))) as {
        access_token?: string;
        refresh_token?: string;
        expires_in?: string | number;
        error?: number;
        error_name?: string;
        error_description?: string;
      };

      if (!response.ok || !body.access_token) {
        throw new Error(
          `Zalo OA token refresh failed (HTTP ${response.status}, error=${body.error ?? body.error_name ?? "unknown"}): ${body.error_description ?? "No access_token returned"}`,
        );
      }

      const parsedExpires = Number(body.expires_in);
      return {
        accessToken: body.access_token,
        ...(body.refresh_token ? { refreshToken: body.refresh_token } : {}),
        ...(Number.isFinite(parsedExpires)
          ? { expiresInSeconds: parsedExpires }
          : {}),
      };
    },
  };
}
