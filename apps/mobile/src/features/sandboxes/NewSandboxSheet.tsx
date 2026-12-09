import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { resolveSandboxOptions } from "@t3tools/client-runtime/state/sandboxes";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  ModelSelection,
  ProjectId,
  ProviderInteractionMode,
  RuntimeMode,
  SandboxProviderId,
  ThreadId,
} from "@t3tools/contracts";
import * as Haptics from "expo-haptics";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Platform, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListSection } from "../../components/ui/ListSection";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { useEnvironmentQuery } from "../../state/query";
import { sandboxEnvironment } from "../../state/sandboxes";
import { threadEnvironment } from "../../state/threads";
import { getComposerDraftSnapshot, setComposerDraftText } from "../../state/use-composer-drafts";
import { useAtomCommand } from "../../state/use-atom-command";
import { SandboxOptionFields } from "./SandboxOptionFields";

const TITLE = msg("New sandbox");

/** An unsent draft's thread, which the host creates before the sandbox can take it. */
export interface SandboxDraftThread {
  readonly projectId: ProjectId;
  readonly title: string;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly branch: string | null;
  readonly worktreePath: string | null;
}

type SandboxTarget = {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly draft?: SandboxDraftThread;
  /** The new-task composer draft the thread came from; its text moves to the thread. */
  readonly draftKey?: string;
};

/**
 * Run on → New sandbox: picks a provider the host has set up and the options its driver declares.
 * Creating returns once the record exists; the VMs section shows provisioning from there.
 */
export function NewSandboxSheet({ route }: StaticScreenProps<SandboxTarget>) {
  const { environmentId, threadId, draft, draftKey } = route.params;
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const providers = useEnvironmentQuery(sandboxEnvironment.providers({ environmentId, input: {} }));
  const create = useAtomCommand(sandboxEnvironment.create, { reportFailure: false });
  const createThread = useAtomCommand(threadEnvironment.create, { reportFailure: false });
  const [threadCreated, setThreadCreated] = useState(draft === undefined);
  const usable = (providers.data?.providers ?? []).filter((provider) => provider.enabled);
  const [pickedId, setPickedId] = useState<SandboxProviderId | null>(null);
  const provider =
    usable.find((entry) => entry.id === pickedId) ??
    usable.find((entry) => entry.configured && entry.problem === null) ??
    null;
  const [values, setValues] = useState<Readonly<Record<string, string>>>({});
  const [forwardSignIns, setForwardSignIns] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const close = () => navigation.goBack();
  const resolved =
    provider === null ? null : resolveSandboxOptions(provider.driver.options, values);
  const ready =
    provider !== null &&
    provider.configured &&
    provider.problem === null &&
    resolved?.missing === null;

  const start = async () => {
    if (provider === null || resolved === null) return;
    void Haptics.selectionAsync();
    setStarting(true);
    setError(null);
    if (draft !== undefined && !threadCreated) {
      const made = await createThread({
        environmentId,
        input: { ...draft, threadId, creationSource: "mobile" },
      });
      if (made._tag !== "Success") {
        setStarting(false);
        if (isAtomCommandInterrupted(made)) return;
        const failure = squashAtomCommandFailure(made);
        setError(failure instanceof Error ? failure.message : gt`Could not start the sandbox.`);
        return;
      }
      setThreadCreated(true);
      if (draftKey !== undefined) {
        setComposerDraftText(
          scopedThreadKey(environmentId, threadId),
          getComposerDraftSnapshot(draftKey).text,
        );
        setComposerDraftText(draftKey, "");
      }
    }
    const result = await create({
      environmentId,
      input: {
        threadId,
        providerId: provider.id,
        options: resolved.values,
        forwardAgentSignIns: forwardSignIns,
      },
    });
    setStarting(false);
    if (result._tag === "Success") {
      // A promoted draft leaves an empty new task behind; Home's VMs section shows the sandbox.
      if (draft !== undefined) navigation.dispatch(StackActions.popTo("Home"));
      else if (navigation.isFocused()) close();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    setError(failure instanceof Error ? failure.message : gt`Could not start the sandbox.`);
  };

  const content = (
    <ScrollView
      className="flex-1"
      contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
      contentContainerClassName="gap-5 px-5 pt-4"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
    >
      <Text className="text-sm leading-normal text-foreground-secondary">
        <T>
          The thread moves to a new cloud machine with its draft and uncommitted work. The machine
          stops when the thread goes idle and resumes on your next message.
        </T>
      </Text>
      {providers.data === null ? (
        <Text className="text-sm text-foreground-muted">
          {providers.error ?? gt`Asking for sandbox providers…`}
        </Text>
      ) : usable.length === 0 ? (
        <Text className="text-sm text-foreground-muted">
          <T>This machine has no sandbox provider. Add one in Settings → Sandboxes.</T>
        </Text>
      ) : (
        <>
          <ListSection title={gt`Provider`}>
            {usable.map((entry, index) => (
              <ListChoiceRow
                key={entry.id}
                label={entry.label}
                {...(entry.problem !== null
                  ? { description: entry.problem }
                  : !entry.configured
                    ? { description: gt`Add its API key in Settings → Sandboxes.` }
                    : {})}
                selected={provider?.id === entry.id}
                separated={index > 0}
                disabled={starting}
                onPress={() => {
                  setPickedId(entry.id);
                  setValues({});
                }}
              />
            ))}
          </ListSection>
          {provider === null ? null : (
            <SandboxOptionFields
              options={provider.driver.options}
              values={values}
              disabled={starting}
              onChange={(id, value) => setValues({ ...values, [id]: value })}
            />
          )}
          <ListSection>
            <ListToggleRow
              label={gt`Pass agent sign-ins`}
              description={gt`Copy this machine's agent sign-ins to the sandbox.`}
              value={forwardSignIns}
              disabled={starting}
              onValueChange={setForwardSignIns}
            />
          </ListSection>
          <Button
            label={gt`Start sandbox`}
            tone="primary"
            loading={starting}
            disabled={!ready}
            onPress={() => void start()}
          />
        </>
      )}
      {error === null ? null : (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {error}
        </Text>
      )}
    </ScrollView>
  );

  if (Platform.OS === "ios") {
    return (
      <View collapsable={false} className="flex-1 bg-sheet">
        <SheetHeader presentation="native" title={m(TITLE)} onClose={close} />
        {content}
      </View>
    );
  }

  return (
    <View collapsable={false} className="flex-1 bg-header">
      <NativeStackScreenOptions options={{ sheetCornerRadius: 28 }} />
      <AppBar sheet title={m(TITLE)} hideBottomBorder onBack={close} />
      <ScreenContent>{content}</ScreenContent>
    </View>
  );
}
