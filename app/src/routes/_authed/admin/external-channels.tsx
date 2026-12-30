import {
  IconCopy,
  IconMessageCircle,
  IconPlus,
  IconRefresh,
  IconSend,
  IconTrash,
} from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import {
  PageEmpty,
  PageRows,
  PageSection,
  PageShell,
} from "@/components/layout/page-shell";
import { StaggerItem } from "@/components/layout/stagger";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
import { agentListQueryOptions } from "@/lib/agents/queries";
import { credentialListQueryOptions } from "@/lib/credentials/queries";
import {
  createExternalChannelMutationOptions,
  deleteExternalChannelMutationOptions,
  type ExternalChannelBinding,
  type ExternalChannelKind,
  externalChannelListQueryOptions,
  refreshExternalChannelTokenMutationOptions,
  testExternalChannelMutationOptions,
  updateExternalChannelMutationOptions,
} from "@/lib/external-channels/queries";

export const Route = createFileRoute("/_authed/admin/external-channels")({
  component: ExternalChannelsPage,
});

function ExternalChannelsPage() {
  const queryClient = useQueryClient();
  const [adding, setAdding] = useState(false);
  const [testingBinding, setTestingBinding] =
    useState<ExternalChannelBinding | null>(null);
  const [testChatId, setTestChatId] = useState("");
  const [testText, setTestText] = useState("Xin chào từ OpenBot!");
  const [testFeedback, setTestFeedback] = useState<string | null>(null);

  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const [kind, setKind] = useState<ExternalChannelKind>("zalo_oa");
  const [deliveryMode, setDeliveryMode] = useState<"webhook" | "polling">(
    "polling",
  );
  const [name, setName] = useState("");
  const [agentId, setAgentId] = useState("");
  const [appId, setAppId] = useState("");
  const [oaId, setOaId] = useState("");
  const [credentialId, setCredentialId] = useState("");
  const [webhookSecretCredentialId, setWebhookSecretCredentialId] =
    useState("");
  const [refreshTokenCredentialId, setRefreshTokenCredentialId] = useState("");

  const bindings = useQuery(externalChannelListQueryOptions());
  const agents = useQuery(agentListQueryOptions());
  const credentials = useQuery(credentialListQueryOptions());

  const createBinding = useMutation(
    createExternalChannelMutationOptions(queryClient),
  );
  const updateBinding = useMutation(
    updateExternalChannelMutationOptions(queryClient),
  );
  const deleteBinding = useMutation(
    deleteExternalChannelMutationOptions(queryClient),
  );
  const refreshToken = useMutation(
    refreshExternalChannelTokenMutationOptions(queryClient),
  );
  const sendTest = useMutation(testExternalChannelMutationOptions());

  const activeCredentials = (credentials.data ?? []).filter(
    (item) => !item.revokedAt,
  );
  const agentNameById = new Map(
    (agents.data ?? []).map((agent) => [agent.id, agent.name]),
  );

  const resetForm = () => {
    setKind("zalo_oa");
    setDeliveryMode("polling");
    setName("");
    setAgentId("");
    setAppId("");
    setOaId("");
    setCredentialId("");
    setWebhookSecretCredentialId("");
    setRefreshTokenCredentialId("");
    setFormError(null);
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setFormError(null);

    if (!name.trim() || !agentId) {
      setFormError("Channel name and assigned Bot are required.");
      return;
    }
    if (kind === "zalo_oa" && !appId.trim()) {
      setFormError("Zalo App ID is required for Zalo OA.");
      return;
    }

    try {
      await createBinding.mutateAsync({
        kind,
        name: name.trim(),
        agentId,
        enabled: true,
        credentialId: credentialId || null,
        webhookSecretCredentialId: webhookSecretCredentialId || null,
        config:
          kind === "zalo_oa"
            ? {
                appId: appId.trim(),
                ...(oaId.trim() ? { oaId: oaId.trim() } : {}),
                ...(refreshTokenCredentialId
                  ? { refreshTokenCredentialId }
                  : {}),
              }
            : { deliveryMode },
      });
      resetForm();
      setAdding(false);
    } catch (error) {
      setFormError(
        error instanceof Error
          ? error.message
          : "Could not create external channel.",
      );
    }
  };

  const handleSendTest = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!testingBinding) return;
    setTestFeedback(null);
    try {
      const res = await sendTest.mutateAsync({
        id: testingBinding.id,
        externalChatId: testChatId.trim(),
        text: testText.trim(),
      });
      setTestFeedback(
        `Sent successfully${res.refreshedToken ? " (token auto-refreshed)" : ""}. Message IDs: ${res.messageIds.join(", ") || "ok"}`,
      );
    } catch (error) {
      setTestFeedback(
        error instanceof Error ? error.message : "Failed to send test message.",
      );
    }
  };

  const webhookUrlFor = (binding: ExternalChannelBinding) => {
    const path =
      binding.kind === "zalo_oa"
        ? `/api/webhooks/zalo/${binding.id}`
        : `/api/webhooks/zalo-bot/${binding.id}`;
    if (typeof window === "undefined") return path;
    return `${window.location.origin}${path}`;
  };

  const labelForKind = (value: ExternalChannelKind) =>
    value === "zalo_oa" ? "Zalo OA" : "Zalo Bot Platform";

  return (
    <PageShell
      action={
        <Button onClick={() => setAdding(true)} size="sm" variant="ghost">
          <IconPlus />
          Add channel
        </Button>
      }
      description="Connect external messaging channels (Zalo OA or Zalo Bot Platform) to a designated Bot for your team."
      title="External channels"
    >
      <Dialog
        onOpenChange={(open) => {
          setAdding(open);
          if (!open) resetForm();
        }}
        open={adding}
      >
        <DialogContent>
          <form onSubmit={handleSubmit}>
            <DialogHeader>
              <DialogTitle>Connect external channel</DialogTitle>
              <DialogDescription>
                Inbound webhooks are verified before reaching the assigned Bot.
                Store tokens and webhook secrets in Credentials first.
              </DialogDescription>
            </DialogHeader>
            <DialogBody className="mt-4">
              <FieldGroup className="space-y-4">
                <Field>
                  <FieldLabel htmlFor="channel-kind">Adapter</FieldLabel>
                  <Select
                    onValueChange={(value) =>
                      setKind((value as ExternalChannelKind) ?? "zalo_oa")
                    }
                    value={kind}
                  >
                    <SelectTrigger id="channel-kind">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        <SelectItem value="zalo_oa">Zalo OA</SelectItem>
                        <SelectItem value="zalo_bot">
                          Zalo Bot Platform
                        </SelectItem>
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </Field>

                <Field>
                  <FieldLabel htmlFor="channel-name">Channel name</FieldLabel>
                  <Input
                    id="channel-name"
                    onChange={(event) => setName(event.target.value)}
                    placeholder={
                      kind === "zalo_oa"
                        ? "Internal Team Zalo OA"
                        : "Internal Team Zalo Bot"
                    }
                    value={name}
                  />
                </Field>

                <Field>
                  <FieldLabel htmlFor="channel-agent">Assigned Bot</FieldLabel>
                  <Select
                    onValueChange={(value) => setAgentId(value ?? "")}
                    value={agentId}
                  >
                    <SelectTrigger id="channel-agent">
                      <SelectValue placeholder="Select a Bot" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {(agents.data ?? []).map((agent) => (
                          <SelectItem key={agent.id} value={agent.id}>
                            {agent.name}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </Field>

                {kind === "zalo_oa" ? (
                  <div className="grid gap-4 sm:grid-cols-2">
                    <Field>
                      <FieldLabel htmlFor="zalo-app-id">Zalo App ID</FieldLabel>
                      <Input
                        id="zalo-app-id"
                        onChange={(event) => setAppId(event.target.value)}
                        placeholder="1234567890123456789"
                        value={appId}
                      />
                    </Field>
                    <Field>
                      <FieldLabel htmlFor="zalo-oa-id">
                        Zalo OA ID (optional)
                      </FieldLabel>
                      <Input
                        id="zalo-oa-id"
                        onChange={(event) => setOaId(event.target.value)}
                        placeholder="3972600953931944918"
                        value={oaId}
                      />
                    </Field>
                  </div>
                ) : null}

                {kind === "zalo_bot" ? (
                  <Field>
                    <FieldLabel htmlFor="zalo-bot-delivery-mode">
                      Delivery mode
                    </FieldLabel>
                    <Select
                      onValueChange={(value) =>
                        setDeliveryMode(
                          (value as "webhook" | "polling") ?? "polling",
                        )
                      }
                      value={deliveryMode}
                    >
                      <SelectTrigger id="zalo-bot-delivery-mode">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          <SelectItem value="polling">
                            Long-Polling (Internal LAN — no public HTTPS)
                          </SelectItem>
                          <SelectItem value="webhook">
                            Webhook (Public HTTPS)
                          </SelectItem>
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  </Field>
                ) : null}

                <Field>
                  <FieldLabel htmlFor="zalo-token-cred">
                    {kind === "zalo_oa"
                      ? "OA Access Token credential"
                      : "Bot Token credential"}
                  </FieldLabel>
                  <Select
                    onValueChange={(value) => setCredentialId(value ?? "")}
                    value={credentialId}
                  >
                    <SelectTrigger id="zalo-token-cred">
                      <SelectValue placeholder="Select encrypted credential" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {activeCredentials.map((cred) => (
                          <SelectItem key={cred.id} value={cred.id}>
                            {cred.provider} / {cred.keyId} ({cred.kind})
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </Field>

                {kind === "zalo_oa" || deliveryMode === "webhook" ? (
                  <Field>
                    <FieldLabel htmlFor="zalo-secret-cred">
                      {kind === "zalo_oa"
                        ? "OA Webhook Secret credential"
                        : "Bot Secret Token credential (X-Bot-Api-Secret-Token)"}
                    </FieldLabel>
                    <Select
                      onValueChange={(value) =>
                        setWebhookSecretCredentialId(value ?? "")
                      }
                      value={webhookSecretCredentialId}
                    >
                      <SelectTrigger id="zalo-secret-cred">
                        <SelectValue placeholder="Select encrypted credential" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          {activeCredentials.map((cred) => (
                            <SelectItem key={cred.id} value={cred.id}>
                              {cred.provider} / {cred.keyId} ({cred.kind})
                            </SelectItem>
                          ))}
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  </Field>
                ) : null}

                {kind === "zalo_oa" ? (
                  <Field>
                    <FieldLabel htmlFor="zalo-refresh-cred">
                      OA Refresh Token credential (optional, for auto-refresh)
                    </FieldLabel>
                    <Select
                      onValueChange={(value) =>
                        setRefreshTokenCredentialId(value ?? "")
                      }
                      value={refreshTokenCredentialId}
                    >
                      <SelectTrigger id="zalo-refresh-cred">
                        <SelectValue placeholder="Select encrypted refresh token" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          {activeCredentials.map((cred) => (
                            <SelectItem key={cred.id} value={cred.id}>
                              {cred.provider} / {cred.keyId} ({cred.kind})
                            </SelectItem>
                          ))}
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  </Field>
                ) : null}

                {formError ? (
                  <p className="text-destructive text-sm" role="alert">
                    {formError}
                  </p>
                ) : null}
              </FieldGroup>
            </DialogBody>
            <DialogFooter className="mt-6">
              <Button
                onClick={() => setAdding(false)}
                type="button"
                variant="outline"
              >
                Cancel
              </Button>
              <Button disabled={createBinding.isPending} type="submit">
                {createBinding.isPending ? "Saving…" : "Save channel"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog
        onOpenChange={(open) => {
          if (!open) {
            setTestingBinding(null);
            setTestFeedback(null);
          }
        }}
        open={Boolean(testingBinding)}
      >
        <DialogContent>
          <form onSubmit={handleSendTest}>
            <DialogHeader>
              <DialogTitle>
                Send test message ({testingBinding?.name})
              </DialogTitle>
              <DialogDescription>
                Verify outbound delivery directly to a Zalo user or chat ID.
              </DialogDescription>
            </DialogHeader>
            <DialogBody className="mt-4">
              <FieldGroup className="space-y-4">
                <Field>
                  <FieldLabel htmlFor="test-chat-id">
                    Recipient Zalo User / Chat ID
                  </FieldLabel>
                  <Input
                    id="test-chat-id"
                    onChange={(event) => setTestChatId(event.target.value)}
                    placeholder="zalo-user-id"
                    value={testChatId}
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="test-message-text">Message</FieldLabel>
                  <Input
                    id="test-message-text"
                    onChange={(event) => setTestText(event.target.value)}
                    value={testText}
                  />
                </Field>
                {testFeedback ? (
                  <p className="text-muted-foreground text-sm" role="status">
                    {testFeedback}
                  </p>
                ) : null}
              </FieldGroup>
            </DialogBody>
            <DialogFooter className="mt-6">
              <Button
                onClick={() => setTestingBinding(null)}
                type="button"
                variant="outline"
              >
                Close
              </Button>
              <Button disabled={sendTest.isPending} type="submit">
                {sendTest.isPending ? "Sending…" : "Send test"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <PageSection title="Configured channels">
        {actionMessage ? (
          <p className="mb-3 text-muted-foreground text-sm" role="status">
            {actionMessage}
          </p>
        ) : null}
        {bindings.isPending ? (
          <PageEmpty>Loading external channels…</PageEmpty>
        ) : bindings.error ? (
          <p className="mt-4 text-destructive text-sm" role="alert">
            Could not load external channels.
          </p>
        ) : (bindings.data?.length ?? 0) === 0 ? (
          <PageEmpty>
            No external channels yet. Add a Zalo OA or Zalo Bot Platform binding
            to let your team chat with a designated Bot from Zalo.
          </PageEmpty>
        ) : (
          <PageRows>
            {bindings.data?.map((binding, index) => {
              const isPolling =
                binding.kind === "zalo_bot" &&
                binding.config.deliveryMode === "polling";
              const webhookUrl = webhookUrlFor(binding);
              const hasRefreshToken =
                binding.kind === "zalo_oa" &&
                typeof binding.config.refreshTokenCredentialId === "string" &&
                binding.config.refreshTokenCredentialId.length > 0;
              return (
                <StaggerItem index={index} key={binding.id}>
                  <Item size="sm">
                    <ItemMedia variant="icon">
                      <IconMessageCircle />
                    </ItemMedia>
                    <ItemContent>
                      <ItemTitle>{binding.name}</ItemTitle>
                      <ItemDescription>
                        {labelForKind(binding.kind)} · Bot:{" "}
                        {agentNameById.get(binding.agentId) ?? binding.agentId}
                        {binding.kind === "zalo_oa"
                          ? ` · App ID: ${String(binding.config.appId ?? "—")}`
                          : ` · Mode: ${isPolling ? "Polling (LAN)" : "Webhook"}`}{" "}
                        · {binding.enabled ? "Active" : "Disabled"}
                      </ItemDescription>
                      <p className="mt-1 font-mono text-muted-foreground text-xs">
                        {isPolling
                          ? "Delivery: Background Long-Polling (no public webhook required)"
                          : `Webhook: ${webhookUrl}`}
                      </p>
                    </ItemContent>
                    <ItemActions className="flex items-center gap-2">
                      {!isPolling ? (
                        <Button
                          onClick={() => {
                            void navigator.clipboard?.writeText(webhookUrl);
                            setCopiedId(binding.id);
                            setTimeout(() => setCopiedId(null), 2000);
                          }}
                          size="sm"
                          variant="outline"
                        >
                          <IconCopy className="h-3.5 w-3.5" />
                          {copiedId === binding.id ? "Copied" : "Copy webhook"}
                        </Button>
                      ) : null}
                      <Button
                        onClick={() => {
                          setTestFeedback(null);
                          setTestingBinding(binding);
                        }}
                        size="sm"
                        variant="outline"
                      >
                        <IconSend className="h-3.5 w-3.5" />
                        Test
                      </Button>
                      {hasRefreshToken ? (
                        <Button
                          disabled={refreshToken.isPending}
                          onClick={async () => {
                            setActionMessage(null);
                            try {
                              await refreshToken.mutateAsync(binding.id);
                              setActionMessage(
                                `Refreshed access token for ${binding.name}.`,
                              );
                            } catch (error) {
                              setActionMessage(
                                error instanceof Error
                                  ? error.message
                                  : "Token refresh failed.",
                              );
                            }
                          }}
                          size="sm"
                          variant="outline"
                        >
                          <IconRefresh className="h-3.5 w-3.5" />
                          Refresh token
                        </Button>
                      ) : null}
                      <Switch
                        aria-label={`Toggle ${binding.name}`}
                        checked={binding.enabled}
                        onCheckedChange={(checked) =>
                          updateBinding.mutate({
                            id: binding.id,
                            patch: { enabled: checked },
                          })
                        }
                      />
                      <Button
                        aria-label={`Delete ${binding.name}`}
                        onClick={() => deleteBinding.mutate(binding.id)}
                        size="sm"
                        variant="ghost"
                      >
                        <IconTrash className="h-4 w-4 text-destructive" />
                      </Button>
                    </ItemActions>
                  </Item>
                  {index !== (bindings.data?.length ?? 0) - 1 && <Separator />}
                </StaggerItem>
              );
            })}
          </PageRows>
        )}
      </PageSection>
    </PageShell>
  );
}
