import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { derivePendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import {
  CommandId,
  type OrchestrationV2ThreadProjection,
  type PeerLinkThreadCommand,
  type ProviderApprovalDecision,
  type RuntimeRequestId,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { ArrowUpIcon, CircleAlertIcon, SquareIcon } from "lucide-react";
import { useState } from "react";

import type { LinkedThreadSurface } from "../../linkedThreadSurface";
import { newMessageId, randomUUID } from "../../lib/utils";
import { peerLinkEnvironment } from "../../state/peerLinks";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { ComposerBannerStack, type ComposerBannerStackItem } from "./ComposerBannerStack";
import { ComposerSurface } from "./ComposerSurface";

/**
 * A composer for a linked environment's thread that this client cannot reach itself, such as a
 * sandbox only its host reaches. Sends, approval answers, dismissals and stops go through the
 * host. Attachments stay out: the host does not forward them yet.
 */
export function LinkedThreadForwardComposer(props: {
  readonly surface: LinkedThreadSurface;
  readonly projection: OrchestrationV2ThreadProjection | null;
  readonly working: boolean;
  /** The environment that passes the commands on. */
  readonly via: string;
}) {
  const { surface, projection } = props;
  const gt = useGT();
  const dispatch = useAtomCommand(peerLinkEnvironment.dispatchThreadCommand, {
    reportFailure: false,
  });
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = projection === null ? null : derivePendingThreadRequests(projection);
  const approval = pending?.approvals[0] ?? null;
  const question = pending?.userInputs[0] ?? null;

  const run = async (command: PeerLinkThreadCommand, failureTitle: string) => {
    setBusy(true);
    const result = await dispatch({
      environmentId: surface.viaEnvironmentId,
      input: { environmentId: surface.environmentId, command },
    });
    setBusy(false);
    if (result._tag === "Success") return true;
    const error = squashAtomCommandFailure(result);
    toastManager.add({
      type: "error",
      title: failureTitle,
      ...(error instanceof Error ? { description: error.message } : {}),
    });
    return false;
  };
  const base = () => ({ commandId: CommandId.make(randomUUID()), threadId: surface.threadId });
  const send = async () => {
    const message = text.trim();
    if (message === "" || busy) return;
    const sent = await run(
      {
        ...base(),
        type: "message.dispatch",
        messageId: newMessageId(),
        text: message,
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        dispatchMode: { type: "queue_after_active" },
      },
      gt`Could not send the message`,
    );
    if (sent) setText("");
  };
  const answer = (requestId: RuntimeRequestId, decision: ProviderApprovalDecision) =>
    void run(
      { ...base(), type: "runtime-request.respond", requestId, decision },
      gt`Could not answer the request`,
    );

  const notice: ComposerBannerStackItem | null =
    approval !== null
      ? {
          id: `approval:${approval.requestId}`,
          variant: "warning",
          icon: <CircleAlertIcon />,
          title: gt`The agent asks for approval`,
          ...(approval.detail ? { description: approval.detail } : {}),
          actions: (
            <>
              <Button
                size="xs"
                variant="ghost"
                disabled={busy}
                onClick={() => answer(approval.requestId, "decline")}
              >
                <T>Decline</T>
              </Button>
              <Button
                size="xs"
                disabled={busy}
                onClick={() => answer(approval.requestId, "accept")}
              >
                <T>Approve</T>
              </Button>
            </>
          ),
        }
      : question !== null
        ? {
            id: `question:${question.requestId}`,
            variant: "info",
            icon: <CircleAlertIcon />,
            title: gt`The agent asks a question`,
            description: question.questions.map((entry) => entry.question).join(" "),
            ...(question.dismissible
              ? {
                  actions: (
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={busy}
                      onClick={() =>
                        void run(
                          {
                            ...base(),
                            type: "thread.user-input.dismiss",
                            requestId: question.requestId,
                          },
                          gt`Could not dismiss the question`,
                        )
                      }
                    >
                      <T>Dismiss</T>
                    </Button>
                  ),
                }
              : {}),
          }
        : null;

  return (
    <div className="chat-composer-lane flex shrink-0 flex-col gap-1 pt-1.5 pb-4 sm:pt-2 sm:pb-5">
      {notice ? <ComposerBannerStack items={[notice]} detached /> : null}
      <ComposerSurface.Shell>
        <ComposerSurface.Host>
          <form
            className="relative z-10 flex flex-col gap-1 p-2"
            onSubmit={(event) => {
              event.preventDefault();
              void send();
            }}
          >
            <textarea
              rows={2}
              className="field-sizing-content max-h-48 resize-none bg-transparent px-3 py-2 text-sm outline-none placeholder:text-muted-foreground"
              aria-label={gt`Message`}
              placeholder={gt`Message the thread on ${{ label: surface.label }}`}
              value={text}
              onChange={(event) => setText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  void send();
                }
              }}
            />
            <div className="flex items-center gap-2 ps-3">
              <span className="min-w-0 flex-1 truncate text-muted-foreground text-xs">
                {gt`On ${{ label: surface.label }} via ${{ via: props.via }}`}
              </span>
              {props.working ? (
                <Button
                  type="button"
                  size="icon-sm"
                  variant="outline"
                  aria-label={gt`Stop`}
                  disabled={busy}
                  onClick={() =>
                    void run({ ...base(), type: "thread.stop" }, gt`Could not stop the thread`)
                  }
                >
                  <SquareIcon />
                </Button>
              ) : null}
              <Button
                type="submit"
                size="icon-sm"
                aria-label={gt`Send message`}
                disabled={busy || text.trim() === ""}
              >
                <ArrowUpIcon />
              </Button>
            </div>
          </form>
        </ComposerSurface.Host>
      </ComposerSurface.Shell>
    </div>
  );
}
