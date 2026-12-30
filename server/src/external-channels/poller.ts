import {
  type CredentialSecretReader,
  decryptCredentialForUse,
} from "../credentials";
import type {
  ExternalChannelAdapterRegistry,
  ExternalChannelBinding,
} from "./adapter";
import type { ExternalChannelBridge } from "./bridge";
import type { ExternalChannelStore } from "./store";

export type ExternalChannelPollerDeps = {
  store: ExternalChannelStore;
  adapters: ExternalChannelAdapterRegistry;
  bridge: ExternalChannelBridge;
  vault: {
    reader: CredentialSecretReader;
    encryptionKey: string;
  };
  timeoutSeconds?: number;
  scanIntervalMs?: number;
  errorBackoffMs?: number;
};

export type ExternalChannelPoller = {
  /** Polls all enabled polling-mode bindings once (deterministic entry point for tests). */
  pollOnce(): Promise<{ polledBindings: number; processedMessages: number }>;
  /** Starts background polling loops and periodically reconciles added/removed bindings. */
  start(): void;
  /** Aborts all active long-poll loops cleanly. */
  stop(): void;
};

function isPollingBinding(binding: ExternalChannelBinding): boolean {
  return (
    binding.enabled &&
    binding.config.deliveryMode === "polling" &&
    Boolean(binding.credentialId)
  );
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

/**
 * Background long-polling supervisor for internal LAN deployments.
 *
 * Lets teams run Zalo Bot Platform bots behind private networks without exposing a public HTTPS
 * webhook endpoint. Periodically scans bindings so newly enabled or disabled channels take effect
 * without restarting the server.
 */
export function createExternalChannelPoller(
  deps: ExternalChannelPollerDeps,
): ExternalChannelPoller {
  const timeoutSeconds = deps.timeoutSeconds ?? 25;
  const scanIntervalMs = deps.scanIntervalMs ?? 15_000;
  const errorBackoffMs = deps.errorBackoffMs ?? 5_000;

  let running = false;
  let scanTimer: ReturnType<typeof setInterval> | null = null;
  const activeControllers = new Map<string, AbortController>();

  async function pollBindingOnce(
    binding: ExternalChannelBinding,
    signal?: AbortSignal,
  ): Promise<number> {
    const adapter = deps.adapters.get(binding.kind);
    if (!adapter?.pollUpdates || !binding.credentialId) {
      return 0;
    }

    const accessToken = await decryptCredentialForUse(
      deps.vault.encryptionKey,
      deps.vault.reader,
      binding.credentialId,
    );

    const { messages } = await adapter.pollUpdates({
      config: binding.config,
      accessToken,
      timeoutSeconds,
      signal,
    });

    let processed = 0;
    for (const message of messages) {
      if (signal?.aborted) break;
      await deps.bridge.processInboundMessage({ binding, message });
      processed += 1;
    }
    return processed;
  }

  function startBindingLoop(bindingId: string) {
    if (activeControllers.has(bindingId)) return;
    const controller = new AbortController();
    activeControllers.set(bindingId, controller);

    void (async () => {
      while (running && !controller.signal.aborted) {
        try {
          const latest = await deps.store.getBinding(bindingId);
          if (!latest || !isPollingBinding(latest)) {
            break;
          }
          await pollBindingOnce(latest, controller.signal);
        } catch (error) {
          if (controller.signal.aborted) break;
          console.warn(
            JSON.stringify({
              type: "external-channel-poll-error",
              bindingId,
              message: error instanceof Error ? error.message : String(error),
            }),
          );
          await sleep(errorBackoffMs, controller.signal);
        }
      }
      activeControllers.delete(bindingId);
    })();
  }

  async function reconcile() {
    if (!running) return;
    try {
      const bindings = await deps.store.listBindings();
      const desiredIds = new Set<string>();
      for (const binding of bindings) {
        const adapter = deps.adapters.get(binding.kind);
        if (isPollingBinding(binding) && adapter?.pollUpdates) {
          desiredIds.add(binding.id);
          startBindingLoop(binding.id);
        }
      }
      for (const [id, controller] of activeControllers.entries()) {
        if (!desiredIds.has(id)) {
          controller.abort();
          activeControllers.delete(id);
        }
      }
    } catch (error) {
      console.warn(
        JSON.stringify({
          type: "external-channel-poll-reconcile-error",
          message: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  }

  return {
    async pollOnce() {
      const bindings = await deps.store.listBindings();
      let polledBindings = 0;
      let processedMessages = 0;

      for (const binding of bindings) {
        const adapter = deps.adapters.get(binding.kind);
        if (!isPollingBinding(binding) || !adapter?.pollUpdates) continue;
        polledBindings += 1;
        processedMessages += await pollBindingOnce(binding);
      }

      return { polledBindings, processedMessages };
    },

    start() {
      if (running) return;
      running = true;
      void reconcile();
      scanTimer = setInterval(() => {
        void reconcile();
      }, scanIntervalMs);
    },

    stop() {
      running = false;
      if (scanTimer) {
        clearInterval(scanTimer);
        scanTimer = null;
      }
      for (const controller of activeControllers.values()) {
        controller.abort();
      }
      activeControllers.clear();
    },
  };
}
