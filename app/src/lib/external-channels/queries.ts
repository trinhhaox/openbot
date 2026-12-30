import {
  type QueryClient,
  queryOptions,
  type UseMutationOptions,
} from "@tanstack/react-query";

export type ExternalChannelAdapterInfo = {
  kind: "zalo_oa";
  displayName: string;
  description: string;
};

export type ExternalChannelBinding = {
  id: string;
  kind: "zalo_oa";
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

export type CreateExternalChannelPayload = {
  kind: "zalo_oa";
  name: string;
  agentId: string;
  enabled: boolean;
  credentialId: string | null;
  webhookSecretCredentialId: string | null;
  config: Record<string, unknown>;
};

export type UpdateExternalChannelPayload = {
  id: string;
  patch: Partial<Omit<CreateExternalChannelPayload, "kind">>;
};

export const externalChannelKeys = {
  all: ["external-channels"] as const,
  list: () => [...externalChannelKeys.all, "list"] as const,
  adapters: () => [...externalChannelKeys.all, "adapters"] as const,
};

export function externalChannelListQueryOptions() {
  return queryOptions({
    queryKey: externalChannelKeys.list(),
    queryFn: async (): Promise<ExternalChannelBinding[]> => {
      const response = await fetch("/api/admin/external-channels", {
        credentials: "include",
      });
      if (!response.ok) throw new Error("Could not load external channels");
      return ((await response.json()) as { bindings: ExternalChannelBinding[] })
        .bindings;
    },
  });
}

export function externalChannelAdaptersQueryOptions() {
  return queryOptions({
    queryKey: externalChannelKeys.adapters(),
    queryFn: async (): Promise<ExternalChannelAdapterInfo[]> => {
      const response = await fetch("/api/admin/external-channels/adapters", {
        credentials: "include",
      });
      if (!response.ok) throw new Error("Could not load channel adapters");
      return (
        (await response.json()) as { adapters: ExternalChannelAdapterInfo[] }
      ).adapters;
    },
  });
}

export function createExternalChannelMutationOptions(
  queryClient: QueryClient,
): UseMutationOptions<
  ExternalChannelBinding,
  Error,
  CreateExternalChannelPayload
> {
  return {
    mutationFn: async (payload) => {
      const response = await fetch("/api/admin/external-channels", {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const body = (await response.json().catch(() => ({}))) as {
        binding?: ExternalChannelBinding;
        error?: string;
      };
      if (!response.ok || !body.binding) {
        throw new Error(body.error ?? "Could not create external channel");
      }
      return body.binding;
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: externalChannelKeys.all,
      });
    },
  };
}

export function updateExternalChannelMutationOptions(
  queryClient: QueryClient,
): UseMutationOptions<
  ExternalChannelBinding,
  Error,
  UpdateExternalChannelPayload
> {
  return {
    mutationFn: async ({ id, patch }) => {
      const response = await fetch(
        `/api/admin/external-channels/${encodeURIComponent(id)}`,
        {
          method: "PATCH",
          credentials: "include",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(patch),
        },
      );
      const body = (await response.json().catch(() => ({}))) as {
        binding?: ExternalChannelBinding;
        error?: string;
      };
      if (!response.ok || !body.binding) {
        throw new Error(body.error ?? "Could not update external channel");
      }
      return body.binding;
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: externalChannelKeys.all,
      });
    },
  };
}

export function deleteExternalChannelMutationOptions(
  queryClient: QueryClient,
): UseMutationOptions<{ deleted: boolean }, Error, string> {
  return {
    mutationFn: async (id) => {
      const response = await fetch(
        `/api/admin/external-channels/${encodeURIComponent(id)}`,
        {
          method: "DELETE",
          credentials: "include",
        },
      );
      if (!response.ok) {
        throw new Error("Could not delete external channel");
      }
      return (await response.json()) as { deleted: boolean };
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: externalChannelKeys.all,
      });
    },
  };
}
