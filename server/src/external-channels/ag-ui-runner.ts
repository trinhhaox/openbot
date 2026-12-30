import type { RegisteredAgent } from "../copilot";
import type { ConversationTurnMessage } from "./store";

export type ExternalAgentTurnInput = {
  agent: RegisteredAgent;
  threadId: string;
  history: ConversationTurnMessage[];
  userMessage: string;
  channelName: string;
};

export type ExternalAgentRunner = (
  input: ExternalAgentTurnInput,
) => Promise<{ text: string }>;

type AgUiEvent = {
  type?: string;
  delta?: string;
  message?: string;
};

/**
 * Parse an AG-UI SSE stream and collect assistant text deltas.
 */
export function collectAgUiTextFromSse(sseBody: string): {
  text: string;
  error?: string;
} {
  const parts: string[] = [];
  let runError: string | undefined;

  for (const rawLine of sseBody.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) continue;
    const jsonText = line.slice(5).trim();
    if (!jsonText || jsonText === "[DONE]") continue;

    try {
      const event = JSON.parse(jsonText) as AgUiEvent;
      if (
        (event.type === "TEXT_MESSAGE_CONTENT" ||
          event.type === "TEXT_MESSAGE_CHUNK") &&
        typeof event.delta === "string"
      ) {
        parts.push(event.delta);
      } else if (event.type === "RUN_ERROR") {
        runError = event.message ?? "AG-UI agent returned a run error.";
      }
    } catch {
      // Ignore malformed SSE lines from upstream.
    }
  }

  return { text: parts.join("").trim(), error: runError };
}

/**
 * Run a single conversational turn against a remote AG-UI agent over HTTP SSE.
 *
 * External channels (such as Zalo OA) run without a browser surface, so no browser/computer tools
 * are attached to this turn. The coworker still receives its standing role and recent channel
 * history as standard AG-UI messages.
 */
export function createAgUiExternalRunner(options?: {
  fetch?: typeof fetch;
}): ExternalAgentRunner {
  const fetchImpl = options?.fetch ?? fetch;

  return async (input) => {
    if (input.agent.type !== "remote_ag_ui") {
      throw new Error(
        `Agent "${input.agent.id}" cannot run on external channels (type: ${input.agent.type}).`,
      );
    }

    const messages = [
      input.agent.standingMessage,
      {
        id: `external-channel-context:${input.threadId}`,
        role: "system",
        content: `You are replying to a team member over the external messaging channel "${input.channelName}". Keep replies concise, clear, and plain-text friendly.`,
      },
      ...input.history.map((item, index) => ({
        id: `hist-${index}`,
        role: item.role,
        content: item.content,
      })),
      {
        id: `user-${crypto.randomUUID()}`,
        role: "user",
        content: input.userMessage,
      },
    ];

    const response = await fetchImpl(input.agent.endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream",
        ...(input.agent.headers ?? {}),
      },
      body: JSON.stringify({
        threadId: input.threadId,
        runId: `ext_${crypto.randomUUID()}`,
        state: {},
        messages,
        tools: [],
        context: [],
        forwardedProps: {},
      }),
    });

    if (!response.ok) {
      throw new Error(`AG-UI endpoint responded with HTTP ${response.status}.`);
    }

    const rawSse = await response.text();
    const collected = collectAgUiTextFromSse(rawSse);
    if (collected.error) {
      throw new Error(collected.error);
    }
    if (!collected.text) {
      throw new Error("AG-UI agent returned an empty response.");
    }

    return { text: collected.text };
  };
}
