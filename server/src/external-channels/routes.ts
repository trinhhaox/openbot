import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import { type AuditStore, recordAuditEvent } from "../audit";
import { type AppVariables, requireAdmin } from "../auth/guards";
import {
  type ExternalChannelAdapterRegistry,
  type ExternalChannelKind,
  externalChannelKinds,
} from "./adapter";
import type { ExternalChannelBridge } from "./bridge";
import type {
  CreateExternalChannelBindingInput,
  ExternalChannelStore,
  UpdateExternalChannelBindingInput,
} from "./store";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isExternalChannelKind(value: unknown): value is ExternalChannelKind {
  return (
    typeof value === "string" &&
    (externalChannelKinds as readonly string[]).includes(value)
  );
}

function parseCreateBody(
  body: unknown,
  actorId: string,
): CreateExternalChannelBindingInput | null {
  if (!isPlainObject(body)) return null;
  if (!isExternalChannelKind(body.kind)) return null;
  if (typeof body.name !== "string" || !body.name.trim()) return null;
  if (typeof body.agentId !== "string" || !body.agentId.trim()) return null;
  if (
    body.credentialId !== undefined &&
    body.credentialId !== null &&
    typeof body.credentialId !== "string"
  ) {
    return null;
  }
  if (
    body.webhookSecretCredentialId !== undefined &&
    body.webhookSecretCredentialId !== null &&
    typeof body.webhookSecretCredentialId !== "string"
  ) {
    return null;
  }
  if (body.config !== undefined && !isPlainObject(body.config)) {
    return null;
  }

  return {
    ...(typeof body.id === "string" && body.id.trim()
      ? { id: body.id.trim() }
      : {}),
    kind: body.kind,
    name: body.name.trim(),
    agentId: body.agentId.trim(),
    enabled: body.enabled !== false,
    credentialId:
      typeof body.credentialId === "string" && body.credentialId.trim()
        ? body.credentialId.trim()
        : null,
    webhookSecretCredentialId:
      typeof body.webhookSecretCredentialId === "string" &&
      body.webhookSecretCredentialId.trim()
        ? body.webhookSecretCredentialId.trim()
        : null,
    config: (body.config as Record<string, unknown> | undefined) ?? {},
    createdBy: actorId,
  };
}

function parseUpdateBody(
  body: unknown,
): UpdateExternalChannelBindingInput | null {
  if (!isPlainObject(body)) return null;
  const patch: UpdateExternalChannelBindingInput = {};

  if (body.name !== undefined) {
    if (typeof body.name !== "string" || !body.name.trim()) return null;
    patch.name = body.name.trim();
  }
  if (body.agentId !== undefined) {
    if (typeof body.agentId !== "string" || !body.agentId.trim()) return null;
    patch.agentId = body.agentId.trim();
  }
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== "boolean") return null;
    patch.enabled = body.enabled;
  }
  if (body.credentialId !== undefined) {
    if (body.credentialId !== null && typeof body.credentialId !== "string") {
      return null;
    }
    patch.credentialId =
      typeof body.credentialId === "string" && body.credentialId.trim()
        ? body.credentialId.trim()
        : null;
  }
  if (body.webhookSecretCredentialId !== undefined) {
    if (
      body.webhookSecretCredentialId !== null &&
      typeof body.webhookSecretCredentialId !== "string"
    ) {
      return null;
    }
    patch.webhookSecretCredentialId =
      typeof body.webhookSecretCredentialId === "string" &&
      body.webhookSecretCredentialId.trim()
        ? body.webhookSecretCredentialId.trim()
        : null;
  }
  if (body.config !== undefined) {
    if (!isPlainObject(body.config)) return null;
    patch.config = body.config;
  }

  return patch;
}

export function createExternalChannelAdminRoutes(deps: {
  store: ExternalChannelStore;
  adapters: ExternalChannelAdapterRegistry;
  bridge?: ExternalChannelBridge;
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>;
  auditStore?: AuditStore;
}) {
  const routes = new Hono<{ Variables: AppVariables }>();

  routes.use("*", deps.requireUser);
  routes.use("*", async (context, next) => {
    const denied = requireAdmin(context);
    if (denied) return denied;
    return next();
  });

  routes.get("/adapters", (context) =>
    context.json({
      adapters: deps.adapters.list().map((adapter) => ({
        kind: adapter.kind,
        displayName: adapter.displayName,
        description: adapter.description,
      })),
    }),
  );

  routes.get("/", async (context) => {
    const bindings = await deps.store.listBindings();
    return context.json({ bindings });
  });

  routes.post("/", async (context) => {
    const body = await context.req.json().catch(() => null);
    const input = parseCreateBody(body, context.var.actor.id);
    if (!input) {
      return context.json(
        { error: "Invalid external channel binding payload." },
        400,
      );
    }

    const adapter = deps.adapters.get(input.kind);
    if (!adapter) {
      return context.json(
        { error: `Unsupported channel adapter: ${input.kind}` },
        400,
      );
    }

    const validatedConfig = adapter.validateConfig(input.config);
    if (!validatedConfig.ok) {
      return context.json({ error: validatedConfig.error }, 400);
    }

    const binding = await deps.store.createBinding({
      ...input,
      config: validatedConfig.value,
    });

    if (deps.auditStore) {
      await recordAuditEvent(deps.auditStore, {
        eventType: "external_channel.created",
        targetType: "external_channel",
        targetId: binding.id,
        actorUserId: context.var.actor.id,
        payload: {
          kind: binding.kind,
          name: binding.name,
          agentId: binding.agentId,
          enabled: binding.enabled,
        },
      });
    }

    return context.json({ binding }, 201);
  });

  routes.patch("/:id", async (context) => {
    const id = context.req.param("id");
    const existing = await deps.store.getBinding(id);
    if (!existing) {
      return context.json(
        { error: "External channel binding not found." },
        404,
      );
    }

    const body = await context.req.json().catch(() => null);
    const patch = parseUpdateBody(body);
    if (!patch) {
      return context.json(
        { error: "Invalid external channel update payload." },
        400,
      );
    }

    if (patch.config) {
      const adapter = deps.adapters.get(existing.kind);
      if (!adapter) {
        return context.json(
          { error: `Unsupported channel adapter: ${existing.kind}` },
          400,
        );
      }
      const validated = adapter.validateConfig(patch.config);
      if (!validated.ok) {
        return context.json({ error: validated.error }, 400);
      }
      patch.config = validated.value;
    }

    const binding = await deps.store.updateBinding(id, patch);
    if (!binding) {
      return context.json(
        { error: "External channel binding not found." },
        404,
      );
    }

    if (deps.auditStore) {
      await recordAuditEvent(deps.auditStore, {
        eventType: "external_channel.updated",
        targetType: "external_channel",
        targetId: binding.id,
        actorUserId: context.var.actor.id,
        payload: {
          kind: binding.kind,
          name: binding.name,
          agentId: binding.agentId,
          enabled: binding.enabled,
        },
      });
    }

    return context.json({ binding });
  });

  routes.delete("/:id", async (context) => {
    const id = context.req.param("id");
    const deleted = await deps.store.deleteBinding(id);
    if (!deleted) {
      return context.json(
        { error: "External channel binding not found." },
        404,
      );
    }

    if (deps.auditStore) {
      await recordAuditEvent(deps.auditStore, {
        eventType: "external_channel.deleted",
        targetType: "external_channel",
        targetId: id,
        actorUserId: context.var.actor.id,
        payload: {},
      });
    }

    return context.json({ deleted: true });
  });

  routes.post("/:id/refresh-token", async (context) => {
    if (!deps.bridge) {
      return context.json({ error: "Channel bridge is not configured." }, 503);
    }
    const result = await deps.bridge.refreshToken(
      context.req.param("id"),
      context.var.actor.id,
    );
    if (!result.ok) {
      return context.json({ error: result.error }, result.status);
    }
    return context.json(result);
  });

  routes.post("/:id/test", async (context) => {
    if (!deps.bridge) {
      return context.json({ error: "Channel bridge is not configured." }, 503);
    }
    const body = await context.req.json().catch(() => null);
    if (
      !isPlainObject(body) ||
      typeof body.externalChatId !== "string" ||
      typeof body.text !== "string"
    ) {
      return context.json(
        { error: "Test payload requires externalChatId and text." },
        400,
      );
    }

    const result = await deps.bridge.sendTestMessage({
      bindingId: context.req.param("id"),
      externalChatId: body.externalChatId,
      text: body.text,
      actorUserId: context.var.actor.id,
    });
    if (!result.ok) {
      return context.json({ error: result.error }, result.status);
    }
    return context.json(result);
  });

  return routes;
}

export function createExternalChannelWebhookRoutes(
  bridge: ExternalChannelBridge,
) {
  const routes = new Hono();

  routes.post("/zalo/:bindingId", async (context) => {
    const rawBody = await context.req.text();
    const result = await bridge.handleWebhook({
      kind: "zalo_oa",
      bindingId: context.req.param("bindingId"),
      headers: context.req.raw.headers,
      rawBody,
    });
    return context.json(result.body, result.status);
  });

  routes.post("/zalo-bot/:bindingId", async (context) => {
    const rawBody = await context.req.text();
    const result = await bridge.handleWebhook({
      kind: "zalo_bot",
      bindingId: context.req.param("bindingId"),
      headers: context.req.raw.headers,
      rawBody,
    });
    return context.json(result.body, result.status);
  });

  routes.post("/external/:kind/:bindingId", async (context) => {
    const rawBody = await context.req.text();
    const result = await bridge.handleWebhook({
      kind: context.req.param("kind"),
      bindingId: context.req.param("bindingId"),
      headers: context.req.raw.headers,
      rawBody,
    });
    return context.json(result.body, result.status);
  });

  return routes;
}
