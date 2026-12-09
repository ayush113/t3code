import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthProvidersManageScope,
  type SandboxProviderConfig,
  type SandboxProviderSummary,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { sandboxEnvironment } from "../../state/sandboxes.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { prompt, promptSecret } from "../../ui/uikit.ts";
import { type SettingsTarget, settingsTargetsAtom } from "../settings/EnvironmentPicker.tsx";
import { ActionRow, Note, SettingsPage, TextBlock, ToggleRow } from "../settings/controls.tsx";

/** apps/mobile's SettingsSandboxesRouteScreen: providers, their keys and settings, and lifecycle. */
export function SandboxesScreen() {
  const m = useMessages();
  const targets = useAtomValue(settingsTargetsAtom);
  return (
    <SettingsPage>
      {targets.length === 0 ? <Note>{m(msg("Select a connected environment."))}</Note> : null}
      {targets.map((target) => (
        <EnvironmentSandboxes
          key={target.environmentId}
          target={target}
          labeled={targets.length > 1}
        />
      ))}
    </SettingsPage>
  );
}

const save = async (target: SettingsTarget, patch: ServerSettingsPatch) => {
  const result = await runAtomCommand(
    appAtomRegistry,
    serverEnvironment.updateSettings,
    { environmentId: target.environmentId, input: { patch } },
    { label: "save sandbox settings", reportFailure: false },
  );
  if (result._tag === "Success") return null;
  const error = squashAtomCommandFailure(result);
  return error instanceof Error ? error.message : mNow(msg("The settings could not be saved."));
};

function EnvironmentSandboxes(props: {
  readonly target: SettingsTarget;
  readonly labeled: boolean;
}) {
  const m = useMessages();
  const { target } = props;
  const canManage = useEnvironmentScope(target.environmentId, AuthProvidersManageScope);
  const result = useAtomValue(
    sandboxEnvironment.providers({ environmentId: target.environmentId, input: {} }),
  );
  const data = AsyncResult.getOrElse(result, () => null);
  const [failure, setFailure] = useState<string | null>(null);
  const prefix = props.labeled ? `${target.label} · ` : "";
  const lifecycle = target.serverConfig.settings.sandboxes;
  const write = (patch: ServerSettingsPatch) => {
    setFailure(null);
    void save(target, patch).then(setFailure);
  };
  const enterNumber = async (title: string, value: number, max: number) => {
    const raw = await prompt({ title, initialValue: String(value), confirmText: m(msg("Save")) });
    const parsed = Math.round(Number(raw?.trim()));
    return raw === undefined || !Number.isFinite(parsed)
      ? null
      : Math.min(max, Math.max(0, parsed));
  };
  if (data === null) {
    return (
      <GroupedSection title={`${prefix}${m(msg("Sandbox providers"))}`}>
        <TextBlock
          lines={[
            result._tag === "Failure"
              ? (errorDisplayMessage(Cause.squash(result.cause), m) ??
                m(msg("Could not load sandbox providers.")))
              : m(msg("Asking for sandbox providers…")),
          ]}
        />
      </GroupedSection>
    );
  }
  return (
    <>
      {data.providers.map((provider) => (
        <ProviderSection
          key={provider.id}
          target={target}
          provider={provider}
          title={`${prefix}${provider.label}`}
          disabled={!canManage}
        />
      ))}
      <GroupedSection
        title={`${prefix}${m(msg("Lifecycle"))}`}
        footer={m(
          msg(
            "A settled thread's sandbox is deleted after these days, and work done on it is lost. 0 deletes at settle.",
          ),
        )}
      >
        <GroupedRow
          title={m(msg("Stop after idle minutes"))}
          detail={String(lifecycle.idleStopMinutes)}
          disabled={!canManage}
          onPress={() =>
            void enterNumber(
              m(msg("Stop after idle minutes")),
              lifecycle.idleStopMinutes,
              24 * 60,
            ).then((value) => {
              if (value !== null) write({ sandboxes: { idleStopMinutes: value } });
            })
          }
        />
        <GroupedRow
          title={m(msg("Delete after settled days"))}
          detail={String(lifecycle.settledDeleteDays)}
          disabled={!canManage}
          onPress={() =>
            void enterNumber(
              m(msg("Delete after settled days")),
              lifecycle.settledDeleteDays,
              365,
            ).then((value) => {
              if (value !== null) write({ sandboxes: { settledDeleteDays: value } });
            })
          }
        />
      </GroupedSection>
      {failure === null ? null : <Note tone="danger">{failure}</Note>}
    </>
  );
}

function ProviderSection(props: {
  readonly target: SettingsTarget;
  readonly provider: SandboxProviderSummary;
  readonly title: string;
  readonly disabled: boolean;
}) {
  const m = useMessages();
  const { target, provider } = props;
  // The saved entry carries a redacted key; sending it back keeps the stored one.
  const saved: SandboxProviderConfig | undefined =
    target.serverConfig.settings.sandboxProviders[provider.id];
  const [failure, setFailure] = useState<string | null>(null);
  const write = (change: Partial<SandboxProviderConfig>) => {
    setFailure(null);
    void save(target, {
      sandboxProviders: {
        [provider.id]: {
          driver: provider.driver.kind,
          apiKey: saved?.apiKey ?? "",
          settings: saved?.settings ?? {},
          enabled: saved?.enabled ?? true,
          ...change,
        },
      },
    }).then((error) => {
      setFailure(error);
      if (error === null) {
        appAtomRegistry.refresh(
          sandboxEnvironment.providers({ environmentId: target.environmentId, input: {} }),
        );
      }
    });
  };
  return (
    <GroupedSection
      title={props.title}
      {...(failure !== null
        ? { footer: failure }
        : provider.problem !== null
          ? { footer: provider.problem }
          : provider.configured
            ? {}
            : { footer: m(msg("Add an API key to start sandboxes here.")) })}
    >
      <ToggleRow
        title={m(msg("Offer in Run on"))}
        description={m(msg("New sandboxes can use this provider."))}
        value={provider.enabled}
        disabled={props.disabled || !provider.configured}
        onChange={(enabled) => write({ enabled })}
      />
      <GroupedRow
        icon="key"
        title={m(msg("API key"))}
        subtitle={provider.configured ? m(msg("Saved. Tap to replace it.")) : m(msg("Not set"))}
        disabled={props.disabled}
        onPress={() =>
          void promptSecret({
            title: m(msg`${{ provider: provider.label }} API key`),
            placeholder: m(msg("API key")),
            confirmText: m(msg("Save")),
          }).then((value) => {
            const trimmed = value?.trim();
            if (trimmed) write({ apiKey: trimmed });
          })
        }
      />
      {provider.driver.settings.map((field) => (
        <GroupedRow
          key={field.id}
          title={field.label}
          {...(field.description === undefined ? {} : { subtitle: field.description })}
          detail={saved?.settings[field.id] || field.default || m(msg("Not set"))}
          disabled={props.disabled}
          onPress={() =>
            void prompt({
              title: field.label,
              initialValue: saved?.settings[field.id] ?? "",
              confirmText: m(msg("Save")),
            }).then((value) => {
              if (value === undefined) return;
              write({ settings: { ...saved?.settings, [field.id]: value.trim() } });
            })
          }
        />
      ))}
      {provider.configured ? (
        <ActionRow
          icon="trash"
          title={m(msg({ context: "verb, removes a saved API key" })`Remove key`)}
          disabled={props.disabled}
          onPress={() => write({ apiKey: "", enabled: false })}
        />
      ) : null}
    </GroupedSection>
  );
}
