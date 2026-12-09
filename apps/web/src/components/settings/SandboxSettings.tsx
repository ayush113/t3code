import {
  SANDBOX_ROUTE_PUBLIC,
  SANDBOX_ROUTE_SSH,
  SANDBOX_ROUTE_TAILSCALE,
  type SandboxProviderSummary,
  type SandboxRouteKind,
  type SecretReference,
  isSecretReference,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { useId, useState } from "react";

import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import type { EnvironmentPresentation } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import {
  sandboxEnvironment,
  sandboxOptionsComplete,
  sandboxOptionValues,
} from "../../state/sandboxes";
import { useEnvironmentSessionState } from "../../state/session";
import { SandboxOptionField } from "../NewSandboxDialog";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import {
  classifyProviderEnvironmentAccess,
  resolveRemoteOperateAccess,
} from "./ProviderSettingsPanel.logic";
import { SecretSourceInput, useSecretSources } from "./SecretSourceInput";
import { useSearchableSetting } from "./settingsSearch";
import { SettingsRow, SettingsSection } from "./settingsLayout";

type GT = ReturnType<typeof useGT>;

function routeLabel(gt: GT, route: SandboxRouteKind) {
  if (route === SANDBOX_ROUTE_SSH) return gt`SSH tunnel through this machine`;
  if (route === SANDBOX_ROUTE_TAILSCALE) return gt`Tailscale`;
  if (route === SANDBOX_ROUTE_PUBLIC) return gt`Public URL with pairing`;
  return route;
}

/**
 * Sandbox providers and how sandboxes are reached, for one host. The server lists every driver it
 * has, set up or not, so a host without sandbox support shows nothing here.
 */
export function SandboxSettings({
  environment,
  showLabel,
}: {
  readonly environment: EnvironmentPresentation;
  readonly showLabel: boolean;
}) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const environmentId = environment.environmentId;
  const query = useEnvironmentQuery(sandboxEnvironment.providers(environmentId));
  const sessionState = useEnvironmentSessionState(environmentId);
  const sandboxes = useEnvironmentSettings(environmentId, (settings) => settings.sandboxes);
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const [editing, setEditing] = useState<SandboxProviderSummary | null>(null);
  if (query.data === null) return null;
  // The server requires the same grant as for provider settings.
  const editable =
    classifyProviderEnvironmentAccess({
      connectionPhase: environment.connection.phase,
      hasServerConfig: environment.serverConfig !== null,
      operateAccess: resolveRemoteOperateAccess({
        session: sessionState.data,
        isPending: sessionState.isPending,
        hasError: sessionState.hasError,
      }),
    }).kind === "editable";
  const providers = query.data.providers;
  const routes = [
    ...new Set([sandboxes.route, ...providers.flatMap((provider) => provider.driver.routes)]),
  ];
  const { id, title } = setting("sandboxes");

  return (
    <>
      <SettingsSection
        id={id}
        title={showLabel ? `${title} · ${environment.label}` : title}
        description={gt`Cloud machines T3 Code makes for a thread from the composer's Run on menu. Provider keys stay on this machine.`}
      >
        {providers.map((provider) => (
          <SettingsRow
            key={provider.id}
            title={provider.label}
            description={
              provider.problem ??
              (!provider.configured
                ? gt`Add an API key to use it.`
                : provider.enabled
                  ? gt`Ready`
                  : gt`Off`)
            }
            control={
              editable ? (
                <Button size="xs" variant="outline" onClick={() => setEditing(provider)}>
                  {provider.configured ? <T>Edit</T> : <T>Set up</T>}
                </Button>
              ) : null
            }
          />
        ))}
        <SettingsRow
          title={gt`Route`}
          description={gt`How this machine and your devices reach a sandbox. Nothing on the sandbox listens publicly unless you pick a public URL.`}
          control={
            <Select
              value={sandboxes.route}
              disabled={!editable}
              onValueChange={(route) => {
                if (route) updateSettings({ sandboxes: { route } });
              }}
              items={routes.map((route) => ({ value: route, label: routeLabel(gt, route) }))}
            >
              <SelectTrigger size="sm" className="w-72" aria-label={gt`Route`}>
                <SelectValue />
              </SelectTrigger>
              <SelectPopup alignItemWithTrigger={false}>
                {routes.map((route) => (
                  <SelectItem key={route} value={route}>
                    {routeLabel(gt, route)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          }
        />
        <SettingsRow
          title={gt`Stop when idle after`}
          description={gt`Minutes with nothing pending before a sandbox stops. The next message starts it again. 0 never stops it.`}
          control={
            <NumberSetting
              label={gt`Minutes`}
              value={sandboxes.idleStopMinutes}
              max={24 * 60}
              disabled={!editable}
              onCommit={(idleStopMinutes) => updateSettings({ sandboxes: { idleStopMinutes } })}
            />
          }
        />
        <SettingsRow
          title={gt`Delete after settled for`}
          description={gt`A settled thread's sandbox is deleted after these days, and work done on it is lost. 0 deletes at settle.`}
          control={
            <NumberSetting
              label={gt`Days`}
              value={sandboxes.settledDeleteDays}
              max={365}
              disabled={!editable}
              onCommit={(settledDeleteDays) => updateSettings({ sandboxes: { settledDeleteDays } })}
            />
          }
        />
      </SettingsSection>
      {editing !== null ? (
        <SandboxProviderDialog
          key={editing.id}
          environment={environment}
          provider={editing}
          onClose={() => setEditing(null)}
          onSaved={query.refresh}
        />
      ) : null}
    </>
  );
}

function NumberSetting({
  label,
  value,
  max,
  disabled,
  onCommit,
}: {
  readonly label: string;
  readonly value: number;
  readonly max: number;
  readonly disabled: boolean;
  readonly onCommit: (value: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft === null) return;
    const next = Number(draft);
    setDraft(null);
    if (Number.isInteger(next) && next >= 0 && next <= max && next !== value) onCommit(next);
  };
  return (
    <Input
      size="sm"
      type="number"
      inputMode="numeric"
      min={0}
      max={max}
      className="w-20"
      aria-label={label}
      disabled={disabled}
      value={draft ?? String(value)}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") commit();
      }}
    />
  );
}

function SandboxProviderDialog({
  environment,
  provider,
  onClose,
  onSaved,
}: {
  readonly environment: EnvironmentPresentation;
  readonly provider: SandboxProviderSummary;
  readonly onClose: () => void;
  readonly onSaved: () => void;
}) {
  const gt = useGT();
  const formId = useId();
  const environmentId = environment.environmentId;
  const saved = useEnvironmentSettings(
    environmentId,
    (settings) => settings.sandboxProviders[provider.id],
  );
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const secretSources = useSecretSources(environmentId);
  const [keyDraft, setKeyDraft] = useState<string | SecretReference>(
    isSecretReference(saved?.apiKey) ? saved.apiKey : "",
  );
  const [keyValid, setKeyValid] = useState(true);
  const [fields, setFields] = useState<Record<string, string>>(saved?.settings ?? {});
  const [enabled, setEnabled] = useState(saved?.enabled ?? true);
  // A saved literal key arrives redacted; sending the marker back keeps it.
  const storedKey = typeof saved?.apiKey === "string" ? saved.apiKey : "";
  const apiKey = typeof keyDraft === "string" ? keyDraft.trim() || storedKey : keyDraft;
  const settings = sandboxOptionValues(provider.driver, fields, "settings");
  const canSave =
    keyValid && apiKey !== "" && sandboxOptionsComplete(provider.driver, settings, "settings");

  const save = () => {
    if (!canSave) return;
    updateSettings(
      {
        sandboxProviders: {
          [provider.id]: {
            driver: provider.driver.kind,
            ...(saved?.label ? { label: saved.label } : {}),
            apiKey,
            settings,
            enabled,
          },
        },
      },
      // The provider list reads the saved key, so refresh it only once the save lands.
      { onSaved },
    );
    onClose();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            <T>
              Set up <Var>{provider.driver.label}</Var>
            </T>
          </DialogTitle>
          <DialogDescription>
            <T>
              The key stays on <Var>{environment.label}</Var>. Sandboxes bill the provider account
              it belongs to.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              save();
            }}
          >
            <div className="grid gap-1.5">
              <Label htmlFor={`${formId}-key`}>
                <T>API key</T>
              </Label>
              <SecretSourceInput
                id={`${formId}-key`}
                aria-label={gt`API key`}
                environmentId={environmentId}
                value={keyDraft}
                configured={storedKey !== ""}
                sources={secretSources}
                onChange={(event) => setKeyDraft(event.target.value)}
                onSecretChange={(secret) => setKeyDraft(secret ?? "")}
                onValidityChange={setKeyValid}
                autoFocus
              />
            </div>
            {provider.driver.settings.map((field) => (
              <SandboxOptionField
                key={field.id}
                option={field}
                value={fields[field.id] ?? ""}
                onChange={(value) => setFields((current) => ({ ...current, [field.id]: value }))}
              />
            ))}
            <label className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={enabled}
                onCheckedChange={(checked) => setEnabled(checked === true)}
              />
              <T>Offer it in the Run on menu</T>
            </label>
          </form>
        </DialogPanel>
        <DialogFooter>
          {saved !== undefined ? (
            <Button
              variant="destructive-outline"
              size="sm"
              className="mr-auto"
              onClick={() => {
                updateSettings({ sandboxProviders: { [provider.id]: null } });
                onSaved();
                onClose();
              }}
            >
              <T>Remove</T>
            </Button>
          ) : null}
          <Button variant="outline" size="sm" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button size="sm" type="submit" form={formId} disabled={!canSave}>
            <T>Save</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
