import { linkedThreadCommands } from "@t3tools/client-runtime/state/peerLinks";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { derivePendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import {
  CommandId,
  type EnvironmentId,
  type OrchestrationV2Command,
  type OrchestrationV2ThreadProjection,
  type ThreadId,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { randomUUID } from "../../platform/native.ts";
import { clearComposerDraft, readComposerDraft } from "../../state/composerDrafts.ts";
import { peerLinkEnvironment } from "../../state/peerLinks.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";

/**
 * apps/mobile's SandboxThreadComposer: on a sandbox thread this app reads through its host, the
 * host forwards text sends, Stop, and answers to approvals. Attachments do not forward yet.
 */
export function SandboxThreadComposer(props: {
  readonly via: EnvironmentId;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projection: OrchestrationV2ThreadProjection | null;
  readonly working: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  // A draft promoted to this thread before it moved left its text under the host's key.
  const draftKey = `${props.via}:${props.threadId}`;
  const [initialText] = useState(() => readComposerDraft(draftKey).text);
  const [text, setText] = useState(initialText);
  // TextInput holds its own text; a new key clears it after a send.
  const [inputKey, setInputKey] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = props.projection === null ? null : derivePendingThreadRequests(props.projection);
  const approval = pending?.approvals[0] ?? null;
  const question = pending?.userInputs[0] ?? null;
  // A fresh id per action, so a retried tap is a new command.
  const ids = () => ({ threadId: props.threadId, commandId: CommandId.make(randomUUID()) });

  const run = async (command: OrchestrationV2Command) => {
    setBusy(true);
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      peerLinkEnvironment.dispatchThreadCommand,
      { environmentId: props.via, input: { environmentId: props.environmentId, command } },
      { reportFailure: false },
    );
    setBusy(false);
    if (result._tag === "Success") return true;
    const failure = squashAtomCommandFailure(result);
    setError(
      failure instanceof Error ? failure.message : mNow(msg("The host could not forward this.")),
    );
    return false;
  };
  const send = async () => {
    const message = text.trim();
    if (!message) return;
    const sent = await run(
      linkedThreadCommands.send({ ...ids(), text: message, creationSource: "mobile" }),
    );
    if (!sent) return;
    setText("");
    setInputKey((key) => key + 1);
    clearComposerDraft(draftKey);
  };
  const card = { background: theme.groupedCard, cornerRadius: 18 };
  const cardLayout = {
    gap: 8,
    paddingLeft: 14,
    paddingRight: 14,
    paddingTop: 12,
    paddingBottom: 12,
  };

  return (
    <View layout={{ gap: 8 }}>
      {approval === null ? null : (
        <View layout={cardLayout} style={card}>
          <Text fontSize={14} fontWeight="bold" color={theme.foreground}>
            {m(msg("The agent is asking for approval"))}
          </Text>
          {approval.detail ? (
            <Text fontSize={12} color={theme.secondary} numberOfLines={6}>
              {approval.detail}
            </Text>
          ) : null}
          <View layout={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
            <Button
              label={m(msg({ context: "verb, refuses an agent's request" })`Decline`)}
              tone="secondary"
              disabled={busy}
              onPress={() =>
                void run(
                  linkedThreadCommands.answerApproval({
                    ...ids(),
                    requestId: approval.requestId,
                    decision: "decline",
                  }),
                )
              }
            />
            <Button
              label={m(msg({ context: "verb, allows an agent's request" })`Approve`)}
              tone="primary"
              disabled={busy}
              onPress={() =>
                void run(
                  linkedThreadCommands.answerApproval({
                    ...ids(),
                    requestId: approval.requestId,
                    decision: "accept",
                  }),
                )
              }
            />
          </View>
        </View>
      )}
      {question === null ? null : (
        <View layout={{ ...cardLayout, flexDirection: "row", alignItems: "center" }} style={card}>
          <Text fontSize={14} color={theme.foreground} numberOfLines={0} layout={{ flex: 1 }}>
            {m(msg("The agent asked a question. Reply below, or dismiss it."))}
          </Text>
          <Button
            label={m(msg({ context: "verb, closes the agent's question" })`Dismiss`)}
            tone="secondary"
            disabled={busy}
            onPress={() =>
              void run(
                linkedThreadCommands.dismissQuestion({ ...ids(), requestId: question.requestId }),
              )
            }
          />
        </View>
      )}
      {error === null ? null : (
        <Text fontSize={12} color={theme.danger} numberOfLines={0}>
          {error}
        </Text>
      )}
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingLeft: 14,
          paddingRight: 8,
          paddingTop: 6,
          paddingBottom: 6,
          borderWidth: 1,
        }}
        style={{ background: theme.glassFallback, borderColor: theme.border, cornerRadius: 22 }}
      >
        <View layout={{ flex: 1 }}>
          <TextInput
            key={inputKey}
            defaultValue={inputKey === 0 ? initialText : ""}
            placeholder={m(msg("Message the sandbox"))}
            multiline
            onTextChanged={(change) => setText(change.text)}
            layout={{ minHeight: 36 }}
          />
        </View>
        {props.working ? (
          <Button
            label={m(msg({ context: "verb, stops the agent's run" })`Stop`)}
            tone="secondary"
            disabled={busy}
            onPress={() => void run(linkedThreadCommands.stop(ids()))}
          />
        ) : null}
        <Button
          label={m(msg({ context: "verb, sends a message" })`Send`)}
          tone="primary"
          disabled={busy || !text.trim()}
          onPress={() => void send()}
        />
      </View>
    </View>
  );
}
