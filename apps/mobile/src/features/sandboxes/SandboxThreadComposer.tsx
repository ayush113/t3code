import { linkedThreadCommands } from "@t3tools/client-runtime/state/peerLinks";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { derivePendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import {
  CommandId,
  type EnvironmentId,
  type OrchestrationV2Command,
  type OrchestrationV2ThreadProjection,
  type ThreadId,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { uuidv4 } from "../../lib/uuid";
import { peerLinkEnvironment } from "../../state/peerLinks";
import { getComposerDraftSnapshot, setComposerDraftText } from "../../state/use-composer-drafts";
import { useAtomCommand } from "../../state/use-atom-command";

/**
 * Stands in for the read-only bar on a sandbox thread this app reads through its host: the host
 * forwards text sends, Stop, and answers to approvals. Attachments do not forward yet.
 */
export function SandboxThreadComposer(props: {
  readonly via: EnvironmentId;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projection: OrchestrationV2ThreadProjection | null;
  readonly working: boolean;
}) {
  const gt = useGT();
  const dispatch = useAtomCommand(peerLinkEnvironment.dispatchThreadCommand, {
    reportFailure: false,
  });
  // A draft promoted to this thread before it moved left its text under the host's key.
  const draftKey = scopedThreadKey(props.via, props.threadId);
  const [text, setText] = useState(() => getComposerDraftSnapshot(draftKey).text);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = props.projection === null ? null : derivePendingThreadRequests(props.projection);
  const approval = pending?.approvals[0] ?? null;
  const question = pending?.userInputs[0] ?? null;
  // A fresh id per action, so a retried tap is a new command.
  const ids = () => ({ threadId: props.threadId, commandId: CommandId.make(uuidv4()) });

  const run = async (command: OrchestrationV2Command) => {
    setBusy(true);
    setError(null);
    const result = await dispatch({
      environmentId: props.via,
      input: { environmentId: props.environmentId, command },
    });
    setBusy(false);
    if (result._tag === "Success") return true;
    const failure = squashAtomCommandFailure(result);
    setError(failure instanceof Error ? failure.message : gt`The host could not forward this.`);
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
    setComposerDraftText(draftKey, "");
  };

  return (
    <View className="gap-2">
      {approval === null ? null : (
        <View className="gap-2 rounded-2xl border border-border bg-card px-3.5 py-3">
          <Text className="font-t3-medium text-sm text-foreground">
            <T>The agent is asking for approval</T>
          </Text>
          {approval.detail ? (
            <Text numberOfLines={6} className="font-mono text-xs text-foreground-secondary">
              {approval.detail}
            </Text>
          ) : null}
          <View className="flex-row justify-end gap-2">
            <Button
              label={gt({ context: "verb, refuses an agent's request" })`Decline`}
              tone="secondary"
              size="compact"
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
              label={gt({ context: "verb, allows an agent's request" })`Approve`}
              tone="primary"
              size="compact"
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
        <View className="flex-row items-center gap-2 rounded-2xl border border-border bg-card px-3.5 py-3">
          <Text className="min-w-0 flex-1 text-sm text-foreground">
            <T>The agent asked a question. Reply below, or dismiss it.</T>
          </Text>
          <Button
            label={gt({ context: "verb, closes the agent's question" })`Dismiss`}
            tone="secondary"
            size="compact"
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
        <Text accessibilityRole="alert" className="px-2 text-xs text-danger-foreground">
          {error}
        </Text>
      )}
      <View className="flex-row items-end gap-2 rounded-3xl border border-border bg-card px-3 py-2">
        <AppTextInput
          accessibilityLabel={gt`Message the sandbox thread`}
          placeholder={gt`Message the sandbox`}
          multiline
          editable={!busy}
          value={text}
          onChangeText={setText}
          className="max-h-32 min-h-9 min-w-0 flex-1 py-2 text-base"
        />
        {props.working ? (
          <Button
            label={gt({ context: "verb, stops the agent's run" })`Stop`}
            tone="secondary"
            size="compact"
            disabled={busy}
            onPress={() => void run(linkedThreadCommands.stop(ids()))}
          />
        ) : null}
        <Button
          label={gt({ context: "verb, sends a message" })`Send`}
          tone="primary"
          size="compact"
          loading={busy}
          disabled={!text.trim()}
          onPress={() => void send()}
        />
      </View>
    </View>
  );
}
