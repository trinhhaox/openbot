import { timingSafeEqual } from "node:crypto";
import type {
  ConfigValidationResult,
  ExternalChannelAdapter,
  ParseInboundResult,
  WebhookVerificationResult,
} from "./adapter";
import { splitZaloMessage } from "./zalo-oa";

const DEFAULT_ZALO_BOT_API_BASE_URL = "https://bot-api.zapps.me";

type ZaloBotWebhookPayload = {
  event_name?: string;
  message?: {
    message_id?: string;
    text?: string;
    date?: number;
    chat?: {
      id?: string;
      chat_type?: string;
    };
    from?: {
      id?: string;
      display_name?: string;
    };
  };
};

type ZaloBotApiResponse = {
  ok?: boolean;
  error_code?: number;
  description?: string;
  result?: {
    message_id?: string;
  };
};

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/**
 * Zalo Bot Platform adapter (`bot-api.zapps.me`).
 *
 * Uses `X-Bot-Api-Secret-Token` for fail-closed webhook authentication and sends text replies via
 * `POST /bot<token>/sendMessage`.
 */
export function createZaloBotAdapter(options?: {
  fetch?: typeof fetch;
}): ExternalChannelAdapter {
  const fetchImpl = options?.fetch ?? fetch;

  return {
    kind: "zalo_bot",
    displayName: "Zalo Bot Platform",
    description:
      "Connect a Zalo Bot Platform bot (bot-api.zapps.me) with secret-token webhook verification.",

    validateConfig(config: Record<string, unknown>): ConfigValidationResult {
      const apiBaseUrl =
        typeof config.apiBaseUrl === "string" ? config.apiBaseUrl.trim() : "";

      if (apiBaseUrl) {
        try {
          const parsed = new URL(apiBaseUrl);
          if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
            return {
              ok: false,
              error: "apiBaseUrl must use http or https protocol.",
            };
          }
        } catch {
          return { ok: false, error: "apiBaseUrl must be a valid URL." };
        }
      }

      return {
        ok: true,
        value: {
          ...(apiBaseUrl ? { apiBaseUrl: apiBaseUrl.replace(/\/$/, "") } : {}),
        },
      };
    },

    verifyWebhook({ headers, webhookSecret }): WebhookVerificationResult {
      if (!webhookSecret) {
        return {
          ok: false,
          reason: "Webhook secret token credential is not configured.",
        };
      }

      const provided = headers.get("x-bot-api-secret-token")?.trim();
      if (!provided) {
        return {
          ok: false,
          reason: "Missing X-Bot-Api-Secret-Token header.",
        };
      }

      if (!safeEqual(provided, webhookSecret)) {
        return { ok: false, reason: "Invalid Zalo Bot secret token." };
      }

      return { ok: true };
    },

    parseInbound(rawBody: string): ParseInboundResult {
      let payload: ZaloBotWebhookPayload;
      try {
        payload = JSON.parse(rawBody) as ZaloBotWebhookPayload;
      } catch {
        return { kind: "invalid", reason: "Payload is not valid JSON." };
      }

      const eventName =
        typeof payload.event_name === "string" ? payload.event_name.trim() : "";
      if (!eventName) {
        return { kind: "invalid", reason: "Missing event_name in payload." };
      }

      if (eventName !== "message.text.received") {
        return {
          kind: "ignore",
          reason: `Unsupported Zalo Bot event: ${eventName}`,
        };
      }

      const chatId =
        typeof payload.message?.chat?.id === "string"
          ? payload.message.chat.id.trim()
          : "";
      const fromId =
        typeof payload.message?.from?.id === "string"
          ? payload.message.from.id.trim()
          : chatId;
      const text =
        typeof payload.message?.text === "string"
          ? payload.message.text.trim()
          : "";

      if (!chatId || !text) {
        return {
          kind: "invalid",
          reason:
            "Zalo Bot message.text.received event requires message.chat.id and message.text.",
        };
      }

      const eventId =
        typeof payload.message?.message_id === "string" &&
        payload.message.message_id.trim()
          ? payload.message.message_id.trim()
          : `zbot_${crypto.randomUUID()}`;
      const displayName =
        typeof payload.message?.from?.display_name === "string" &&
        payload.message.from.display_name.trim()
          ? payload.message.from.display_name.trim()
          : undefined;

      return {
        kind: "message",
        message: {
          eventId,
          externalChatId: chatId,
          externalUserId: fromId,
          ...(displayName ? { externalUserName: displayName } : {}),
          text,
          timestamp:
            typeof payload.message?.date === "number"
              ? payload.message.date
              : Date.now(),
          rawEventName: eventName,
        },
      };
    },

    async sendReply({ externalChatId, text, config, accessToken }) {
      const baseUrl =
        typeof config.apiBaseUrl === "string" && config.apiBaseUrl.trim()
          ? config.apiBaseUrl.trim().replace(/\/$/, "")
          : DEFAULT_ZALO_BOT_API_BASE_URL;
      const chunks = splitZaloMessage(text);
      if (chunks.length === 0) {
        return { messageIds: [] };
      }

      const messageIds: string[] = [];
      for (const chunk of chunks) {
        const response = await fetchImpl(
          `${baseUrl}/bot${encodeURIComponent(accessToken)}/sendMessage`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              chat_id: externalChatId,
              text: chunk,
            }),
          },
        );

        const body = (await response
          .json()
          .catch(() => ({}))) as ZaloBotApiResponse;
        if (!response.ok || body.ok === false) {
          throw new Error(
            `Zalo Bot send failed (HTTP ${response.status}, error=${body.error_code ?? "unknown"}): ${body.description ?? "Unknown error"}`,
          );
        }

        if (body.result?.message_id) {
          messageIds.push(body.result.message_id);
        }
      }

      return { messageIds };
    },
  };
}
