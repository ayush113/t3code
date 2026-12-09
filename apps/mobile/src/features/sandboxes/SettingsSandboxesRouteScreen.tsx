import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthProvidersManageScope,
  type SandboxProviderConfig,
  type SandboxProviderSummary,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { NumberField } from "../../components/ui/NumberField";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { SecretTextInput } from "../../components/ui/SecretTextInput";
import { useEnvironmentQuery } from "../../state/query";
import { sandboxEnvironment } from "../../state/sandboxes";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSettingsEnvironmentMenu } from "../settings/components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { SettingsSection } from "../settings/components/SettingsSection";
import {
  useSettingsEnvironmentFilter,
  type SettingsTarget,
} from "../settings/settings-environment-filter";
import { SandboxOptionFields } from "./SandboxOptionFields";

/** Sandbox providers each selected host has, their keys and declared settings, and lifecycle. */
export function SettingsSandboxesRouteScreen() {
  const gt = useGT();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { selectedTargets } = useSettingsEnvironmentFilter();
  const permitted = useEnvironmentsWithScope(selectedTargets, AuthProvidersManageScope);
  const insets = useSafeAreaInsets();
  return (
    <SettingsScreen title={gt`Sandboxes`} menus={[environmentMenu]}>
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {selectedTargets.length === 0 ? (
          <Text className="text-foreground-muted">
            <T>Select a connected environment.</T>
          </Text>
        ) : (
          selectedTargets.map((environment) => (
            <EnvironmentSandboxes
              key={environment.environmentId}
              environment={environment}
              disabled={!permitted.has(environment.environmentId)}
              labeled={selectedTargets.length > 1}
            />
          ))
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function EnvironmentSandboxes(props: {
  readonly environment: SettingsTarget;
  readonly disabled: boolean;
  readonly labeled: boolean;
}) {
  const gt = useGT();
  const { environment } = props;
  const { environmentId } = environment;
  const providers = useEnvironmentQuery(sandboxEnvironment.providers({ environmentId, input: {} }));
  const canUpdate = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "save sandbox settings",
  });
  const disabled = props.disabled || !canUpdate;
  const lifecycle = environment.serverConfig.settings.sandboxes;
  const prefix = props.labeled ? `${environment.label} · ` : "";
  if (providers.data === null) {
    return (
      <SettingsSection title={`${prefix}${gt`Sandbox providers`}`}>
        <Text className="p-4 text-sm text-foreground-muted">
          {providers.error ?? gt`Asking for sandbox providers…`}
        </Text>
      </SettingsSection>
    );
  }
  return (
    <>
      {providers.data.providers.map((provider) => (
        <ProviderSection
          key={provider.id}
          environment={environment}
          provider={provider}
          title={`${prefix}${provider.label}`}
          disabled={disabled}
          onSaved={providers.refresh}
        />
      ))}
      <SettingsSection
        title={`${prefix}${gt`Lifecycle`}`}
        footer={gt`A settled thread's sandbox is deleted after these days, and work done on it is lost. 0 deletes at settle.`}
      >
        <View className="flex-row items-center gap-3 px-4 py-3">
          <Text className="flex-1 text-base text-foreground">
            <T>Stop after idle minutes</T>
          </Text>
          <NumberField
            label={gt`Stop after idle minutes`}
            min={0}
            max={24 * 60}
            value={lifecycle.idleStopMinutes}
            disabled={disabled}
            onValueChange={(value) =>
              void updateSettings({
                environmentId,
                input: { patch: { sandboxes: { idleStopMinutes: value } } },
              })
            }
          />
        </View>
        <View className="flex-row items-center gap-3 border-t border-border-subtle px-4 py-3">
          <Text className="flex-1 text-base text-foreground">
            <T>Delete after settled days</T>
          </Text>
          <NumberField
            label={gt`Delete after settled days`}
            min={0}
            max={365}
            value={lifecycle.settledDeleteDays}
            disabled={disabled}
            onValueChange={(value) =>
              void updateSettings({
                environmentId,
                input: { patch: { sandboxes: { settledDeleteDays: value } } },
              })
            }
          />
        </View>
      </SettingsSection>
    </>
  );
}

function ProviderSection(props: {
  readonly environment: SettingsTarget;
  readonly provider: SandboxProviderSummary;
  readonly title: string;
  readonly disabled: boolean;
  readonly onSaved: () => void;
}) {
  const gt = useGT();
  const { provider } = props;
  const { environmentId } = props.environment;
  // The saved entry carries a redacted key; sending it back keeps the stored one.
  const saved: SandboxProviderConfig | undefined =
    props.environment.serverConfig.settings.sandboxProviders[provider.id];
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: `save ${provider.label} sandbox provider`,
    reportFailure: false,
  });
  const [key, setKey] = useState("");
  const [drafts, setDrafts] = useState<Readonly<Record<string, string>>>({});
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const settings = { ...saved?.settings, ...drafts };
  const save = async (change: Partial<SandboxProviderConfig>) => {
    setSaving(true);
    setFailure(null);
    const result = await updateSettings({
      environmentId,
      input: {
        patch: {
          sandboxProviders: {
            [provider.id]: {
              driver: provider.driver.kind,
              apiKey: saved?.apiKey ?? "",
              settings,
              enabled: saved?.enabled ?? true,
              ...change,
            },
          },
        },
      },
    });
    setSaving(false);
    if (result._tag !== "Success") {
      const error = squashAtomCommandFailure(result);
      setFailure(error instanceof Error ? error.message : gt`The settings could not be saved.`);
      return;
    }
    setKey("");
    setDrafts({});
    props.onSaved();
  };
  const locked = props.disabled || saving;
  return (
    <SettingsSection
      title={props.title}
      footer={
        provider.problem ??
        (provider.configured ? undefined : gt`Add an API key to start sandboxes here.`)
      }
    >
      <ListToggleRow
        label={gt`Offer in Run on`}
        description={gt`New sandboxes can use this provider.`}
        value={provider.enabled}
        disabled={locked || !provider.configured}
        onValueChange={(enabled) => void save({ enabled })}
      />
      <View className="gap-4 border-t border-border-subtle p-4">
        <View className="gap-1.5">
          <Text
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            className="text-2xs font-t3-bold tracking-[0.8px] uppercase text-foreground-muted"
          >
            {gt`API key`}
          </Text>
          <SecretTextInput
            accessibilityLabel={gt`${{ provider: provider.label }} API key`}
            placeholder={
              provider.configured ? gt`Saved. Enter a new key to replace it` : gt`API key`
            }
            value={key}
            onChangeText={setKey}
            onSubmitEditing={(value) => {
              if (value.trim()) void save({ apiKey: value.trim() });
            }}
            editable={!locked}
          />
        </View>
        {provider.driver.settings.length > 0 ? (
          <SandboxOptionFields
            options={provider.driver.settings}
            values={settings}
            disabled={locked}
            onChange={(id, value) => setDrafts({ ...drafts, [id]: value })}
          />
        ) : null}
        {failure ? (
          <Text selectable className="text-xs text-danger-foreground">
            {failure}
          </Text>
        ) : null}
        <View className="flex-row flex-wrap justify-end gap-2">
          {provider.configured ? (
            <Button
              label={gt({ context: "verb, removes a saved API key" })`Remove key`}
              tone="secondary"
              size="compact"
              disabled={locked}
              onPress={() => void save({ apiKey: "", enabled: false })}
            />
          ) : null}
          <Button
            label={gt`Save`}
            tone="primary"
            size="compact"
            loading={saving}
            disabled={locked || (!key.trim() && Object.keys(drafts).length === 0)}
            onPress={() => void save(key.trim() ? { apiKey: key.trim() } : {})}
          />
        </View>
      </View>
    </SettingsSection>
  );
}
