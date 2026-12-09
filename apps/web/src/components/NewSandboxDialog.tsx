import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { deriveThreadTitleSeed } from "@t3tools/client-runtime/operations";
import type { SandboxDriverOption, SandboxProviderId, ScopedThreadRef } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { useId, useState } from "react";

import {
  type DraftId,
  markPromotedDraftThreadByRef,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { seedDraftModelSelection } from "~/lib/seedDraftModelSelection";
import { resolveProjectDefaultProviderModelSelection } from "~/providerInstances";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readEnvironment, readEnvironmentProviders } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import {
  newSandboxThreadAtom,
  sandboxEnvironment,
  sandboxOptionsComplete,
  sandboxOptionValues,
  usableSandboxProviders,
} from "~/state/sandboxes";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "./ui/select";
import { Spinner } from "./ui/spinner";
import { stackedThreadToast, toastManager } from "./ui/toast";

export function NewSandboxDialogHost() {
  const target = useAtomValue(newSandboxThreadAtom);
  if (target === null) return null;
  const { threadRef, draftId } = target;
  return (
    <NewSandboxDialog
      key={`${threadRef.environmentId}:${threadRef.threadId}`}
      threadRef={threadRef}
      draftId={draftId}
      onClose={() => appAtomRegistry.set(newSandboxThreadAtom, null)}
    />
  );
}

function NewSandboxDialog({
  threadRef,
  draftId,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly draftId: DraftId | undefined;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const formId = useId();
  const query = useEnvironmentQuery(sandboxEnvironment.providers(threadRef.environmentId));
  const create = useAtomCommand(sandboxEnvironment.create, { reportFailure: false });
  const createThread = useAtomCommand(threadEnvironment.create, { reportFailure: false });
  const providers = usableSandboxProviders(query.data?.providers ?? []);
  const [pickedProvider, setPickedProvider] = useState<SandboxProviderId | null>(null);
  const provider =
    providers.find((candidate) => candidate.id === pickedProvider) ?? providers[0] ?? null;
  const [picked, setPicked] = useState<Record<string, string>>({});
  const values = provider ? sandboxOptionValues(provider.driver, picked) : {};
  const complete = provider !== null && sandboxOptionsComplete(provider.driver, values);

  // Provisioning outlasts the sheet: the VMs section shows each step.
  const start = async () => {
    if (provider === null) return null;
    // An unsent draft has no thread on the host yet; make it first so there is one to move.
    const thread = draftId === undefined ? null : draftThreadInput(draftId);
    if (draftId !== undefined && thread === null) return "no-model" as const;
    if (thread !== null) {
      const created = await createThread({ environmentId: threadRef.environmentId, input: thread });
      if (created._tag === "Failure") return created;
      markPromotedDraftThreadByRef(threadRef);
    }
    return create({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        providerId: provider.id,
        options: values,
        // The server cannot copy agent sign-ins to a sandbox yet.
        forwardAgentSignIns: false,
      },
    });
  };
  const submit = () => {
    if (provider === null || !complete) return;
    onClose();
    void start().then((result) => {
      if (result === "no-model") {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not start a sandbox on ${{ provider: provider.label }}`,
            description: gt`Set up an agent and pick a model for this thread first.`,
          }),
        );
        return;
      }
      if (result === null || result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not start a sandbox on ${{ provider: provider.label }}`,
          ...(error instanceof Error ? { description: error.message } : {}),
        }),
      );
    });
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
            <T>New sandbox</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              T3 Code makes a cloud machine for this thread and moves the thread there with its
              draft and uncommitted work. The sandbox stops when the thread goes idle.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {query.data === null && query.error === null ? (
            <p className="flex items-center gap-2 text-muted-foreground text-sm">
              <Spinner size="sm" />
              <T>Loading providers…</T>
            </p>
          ) : query.data === null ? (
            <p role="alert" className="text-destructive text-sm">
              {query.error}
            </p>
          ) : provider === null ? (
            <p className="text-muted-foreground text-sm">
              {gt`No sandbox provider is set up on this machine.`}{" "}
              <Link to="/settings/connections" className="underline" onClick={onClose}>
                {gt`Set one up in Settings`}
              </Link>
            </p>
          ) : (
            <form
              id={formId}
              className="grid gap-4"
              onSubmit={(event) => {
                event.preventDefault();
                submit();
              }}
            >
              {providers.length > 1 ? (
                <div className="grid gap-1.5">
                  <Label>
                    <T>Provider</T>
                  </Label>
                  <Select
                    value={provider.id}
                    onValueChange={(value) => {
                      if (!value) return;
                      setPickedProvider(value);
                      setPicked({});
                    }}
                    items={providers.map((candidate) => ({
                      value: candidate.id,
                      label: candidate.label,
                    }))}
                  >
                    <SelectTrigger size="sm" aria-label={gt`Provider`}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup alignItemWithTrigger={false}>
                      {providers.map((candidate) => (
                        <SelectItem key={candidate.id} value={candidate.id}>
                          {candidate.label}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
              ) : (
                <p className="text-sm">
                  <T>
                    Runs on <Var>{provider.label}</Var>
                  </T>
                </p>
              )}
              {provider.driver.options.map((option) => (
                <SandboxOptionField
                  key={`${provider.id}:${option.id}`}
                  option={option}
                  value={values[option.id] ?? ""}
                  onChange={(value) => setPicked((current) => ({ ...current, [option.id]: value }))}
                />
              ))}
            </form>
          )}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button size="sm" type="submit" form={formId} disabled={!complete}>
            <T>Start sandbox</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/** One driver-declared option or setting, drawn from its data alone. */
export function SandboxOptionField({
  option,
  value,
  onChange,
  disabled,
}: {
  readonly option: SandboxDriverOption;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly disabled?: boolean;
}) {
  const id = useId();
  const choices = option.choices ?? [];
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={id}>{option.label}</Label>
      {option.control === "select" && choices.length > 0 ? (
        <Select
          value={value || null}
          disabled={disabled}
          onValueChange={(next) => {
            if (next) onChange(next);
          }}
          items={choices.map((choice) => ({ value: choice.value, label: choice.label }))}
        >
          <SelectTrigger id={id} size="sm" aria-label={option.label}>
            <SelectValue />
          </SelectTrigger>
          <SelectPopup alignItemWithTrigger={false}>
            {choices.map((choice) => (
              <SelectItem key={choice.value} value={choice.value}>
                <span className="flex min-w-0 items-baseline gap-2">
                  <span className="truncate">{choice.label}</span>
                  {choice.description ? (
                    <span className="truncate text-muted-foreground text-xs">
                      {choice.description}
                    </span>
                  ) : null}
                </span>
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      ) : (
        <Input
          id={id}
          size="sm"
          value={value}
          disabled={disabled}
          placeholder={option.default}
          spellCheck={false}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
      {option.description ? (
        <p className="text-muted-foreground text-xs">{option.description}</p>
      ) : null}
    </div>
  );
}

/**
 * What creating a draft's thread takes, from the draft as the composer holds it, or null when the
 * draft is gone or no model resolves. The prompt stays in the composer for the moved thread.
 */
function draftThreadInput(draftId: DraftId) {
  const store = useComposerDraftStore.getState();
  const session = store.getDraftSession(draftId);
  if (session === null) return null;
  seedDraftModelSelection(draftId, {
    environmentId: session.environmentId,
    projectId: session.projectId,
  });
  const composer = useComposerDraftStore.getState().getComposerDraft(draftId);
  const provider = composer?.activeProvider ?? null;
  const settings = readEnvironment(session.environmentId)?.serverConfig?.settings;
  // A draft nobody picked a model for sends the project default the composer shows.
  const modelSelection =
    (provider === null ? undefined : composer?.modelSelectionByProvider[provider]) ??
    (settings === undefined
      ? null
      : resolveProjectDefaultProviderModelSelection(
          readEnvironmentProviders(session.environmentId) ?? [],
          settings,
          session.projectId,
        ));
  if (modelSelection === null || modelSelection === undefined) return null;
  return {
    threadId: session.threadId,
    projectId: session.projectId,
    title: deriveThreadTitleSeed({ text: composer?.prompt ?? "", attachments: [] }),
    modelSelection,
    runtimeMode: composer?.runtimeMode ?? session.runtimeMode,
    interactionMode: composer?.interactionMode ?? session.interactionMode,
    branch: session.branch,
    worktreePath: session.worktreePath,
  };
}
