import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { resolveSandboxOptions } from "@t3tools/client-runtime/state/sandboxes";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { SandboxProviderId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import type { DetailRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { promoteNewChatDraft } from "../../state/newChat.ts";
import { sandboxEnvironment } from "../../state/sandboxes.ts";
import { threadEnvironment } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { impactHaptic } from "../../ui/uikit.ts";
import { ChoiceRow, ToggleRow } from "../settings/controls.tsx";
import { SandboxOptionFields } from "./SandboxOptionFields.tsx";

/**
 * apps/mobile's NewSandboxSheet: Run on → New sandbox. Picks a provider the host has set up and
 * the options its driver declares; the VMs section shows provisioning once it is created.
 */
export function NewSandboxSheet() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const focused = useIsFocused();
  const { environmentId, threadId, draft } = useRoute().params as DetailRoutes["NewSandbox"];
  const result = useAtomValue(sandboxEnvironment.providers({ environmentId, input: {} }));
  const data = AsyncResult.getOrElse(result, () => null);
  const loadError =
    result._tag === "Failure"
      ? (errorDisplayMessage(Cause.squash(result.cause), m) ??
        m(msg("Could not load sandbox providers.")))
      : null;
  const usable = (data?.providers ?? []).filter((provider) => provider.enabled);
  const [pickedId, setPickedId] = useState<SandboxProviderId | null>(null);
  const provider =
    usable.find((entry) => entry.id === pickedId) ??
    usable.find((entry) => entry.configured && entry.problem === null) ??
    null;
  const [values, setValues] = useState<Readonly<Record<string, string>>>({});
  const [forwardSignIns, setForwardSignIns] = useState(false);
  const [starting, setStarting] = useState(false);
  const [threadCreated, setThreadCreated] = useState(draft === undefined);
  const [error, setError] = useState<string | null>(null);
  const resolved =
    provider === null ? null : resolveSandboxOptions(provider.driver.options, values);
  const ready =
    provider !== null &&
    provider.configured &&
    provider.problem === null &&
    resolved?.missing === null;

  const start = async () => {
    if (provider === null || resolved === null) return;
    impactHaptic();
    setStarting(true);
    setError(null);
    if (draft !== undefined && !threadCreated) {
      const made = await runAtomCommand(
        appAtomRegistry,
        threadEnvironment.create,
        { environmentId, input: { ...draft, threadId, creationSource: "mobile" } },
        { reportFailure: false },
      );
      if (made._tag !== "Success") {
        setStarting(false);
        if (isAtomCommandInterrupted(made)) return;
        const failure = squashAtomCommandFailure(made);
        setError(
          failure instanceof Error ? failure.message : mNow(msg("Could not start the sandbox.")),
        );
        return;
      }
      setThreadCreated(true);
      promoteNewChatDraft();
    }
    const created = await runAtomCommand(
      appAtomRegistry,
      sandboxEnvironment.create,
      {
        environmentId,
        input: {
          threadId,
          providerId: provider.id,
          options: resolved.values,
          forwardAgentSignIns: forwardSignIns,
        },
      },
      { reportFailure: false },
    );
    setStarting(false);
    if (created._tag === "Success") {
      // A promoted draft leaves an empty new chat behind; Home's VMs section shows the sandbox.
      if (draft !== undefined) navigation.popToTop();
      else if (focused) navigation.goBack();
      return;
    }
    if (isAtomCommandInterrupted(created)) return;
    const failure = squashAtomCommandFailure(created);
    setError(
      failure instanceof Error ? failure.message : mNow(msg("Could not start the sandbox.")),
    );
  };

  return (
    <ScrollPage
      gap={20}
      paddingTop={16}
      paddingBottom={24}
      paddingHorizontal={20}
      background={theme.sheet}
    >
      <Text fontSize={14} lineHeight={20} color={theme.secondary} numberOfLines={0}>
        {m(
          msg(
            "The thread moves to a new cloud machine with its draft and uncommitted work. The machine stops when the thread goes idle and resumes on your next message.",
          ),
        )}
      </Text>
      {data === null ? (
        <Text fontSize={14} color={theme.muted}>
          {loadError ?? m(msg("Asking for sandbox providers…"))}
        </Text>
      ) : usable.length === 0 ? (
        <Text fontSize={14} color={theme.muted} numberOfLines={0}>
          {m(msg("This machine has no sandbox provider. Add one in Settings → Sandboxes."))}
        </Text>
      ) : (
        <>
          <GroupedSection title={m(msg("Provider"))}>
            {usable.map((entry) => (
              <ChoiceRow
                key={entry.id}
                title={entry.label}
                {...(entry.problem !== null
                  ? { description: entry.problem }
                  : !entry.configured
                    ? { description: m(msg("Add its API key in Settings → Sandboxes.")) }
                    : {})}
                selected={provider?.id === entry.id}
                disabled={starting}
                onPress={() => {
                  setPickedId(entry.id);
                  setValues({});
                }}
              />
            ))}
          </GroupedSection>
          {provider === null ? null : (
            <SandboxOptionFields
              key={provider.id}
              options={provider.driver.options}
              values={values}
              disabled={starting}
              onChange={(id, value) => setValues({ ...values, [id]: value })}
            />
          )}
          <GroupedSection>
            <ToggleRow
              title={m(msg("Pass agent sign-ins"))}
              description={m(msg("Copy this machine's agent sign-ins to the sandbox."))}
              value={forwardSignIns}
              disabled={starting}
              onChange={setForwardSignIns}
            />
          </GroupedSection>
          <Button
            label={starting ? m(msg("Starting sandbox…")) : m(msg("Start sandbox"))}
            tone="primary"
            fullWidth
            disabled={!ready || starting}
            onPress={() => void start()}
          />
        </>
      )}
      {error === null ? null : (
        <Text fontSize={14} color={theme.danger} numberOfLines={0}>
          {error}
        </Text>
      )}
    </ScrollPage>
  );
}
