import { resolveThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  type SandboxDriverDescriptor,
  type SandboxListResult,
  type SandboxProviderSummary,
  type SandboxRecord,
  type ScopedThreadRef,
  WS_METHODS,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import type { DraftId } from "../composerDraftStore";
import { appAtomRegistry } from "../rpc/atomRegistry";

const providersQuery = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:sandboxes:providers",
  tag: WS_METHODS.sandboxesProviders,
  staleTimeMs: 30_000,
});

const listSubscription = createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
  label: "environment-data:sandboxes:list",
  tag: WS_METHODS.sandboxesSubscribe,
});

/**
 * Sandboxes as one host server owns them. Every call goes to that host; clients never reach a
 * provider.
 */
export const sandboxEnvironment = {
  /** Providers set up on the host, with what each driver declares. Settings changes refresh it. */
  providers: (environmentId: EnvironmentId) => providersQuery({ environmentId, input: {} }),
  /** Every sandbox the host owns, kept current by the host's subscription. */
  list: (
    environmentId: EnvironmentId,
  ): Atom.Atom<AsyncResult.AsyncResult<SandboxListResult, unknown>> =>
    listSubscription({ environmentId, input: {} }),
  create: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:sandboxes:create",
    tag: WS_METHODS.sandboxesCreate,
    concurrency: {
      mode: "singleFlight",
      key: ({ environmentId, input }) => JSON.stringify([environmentId, input.threadId]),
    },
  }),
  stop: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:sandboxes:stop",
    tag: WS_METHODS.sandboxesStop,
  }),
  resume: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:sandboxes:resume",
    tag: WS_METHODS.sandboxesResume,
  }),
  delete: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:sandboxes:delete",
    tag: WS_METHODS.sandboxesDelete,
  }),
};

/** Providers a new sandbox can use now: turned on and with a saved key. */
export function usableSandboxProviders(
  providers: ReadonlyArray<SandboxProviderSummary>,
): ReadonlyArray<SandboxProviderSummary> {
  return providers.filter((provider) => provider.enabled && provider.configured);
}

/**
 * Whether `environmentId` can make a sandbox now, for menus that read it outside React. A
 * server without sandbox support fails the providers query and so offers none.
 */
export const sandboxesOfferedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const result = get(sandboxEnvironment.providers(environmentId));
    return (
      AsyncResult.isSuccess(result) &&
      usableSandboxProviders(result.value.providers).length > 0 &&
      get(sandboxEnvironment.create.permissionAtom(environmentId))
    );
  }).pipe(Atom.withLabel(`sandboxes:offered:${environmentId}`)),
);

/**
 * Whether `environmentId` is a sandbox that only its host `viaEnvironmentId` reaches. Clients drive
 * its threads through that host, so a linked view of them sends instead of only reading.
 */
export const sandboxReachedThroughHostAtom = Atom.family((key: string) =>
  Atom.make((get) => {
    const [viaEnvironmentId, environmentId] = key.split("\n") as [EnvironmentId, EnvironmentId];
    const result = get(sandboxEnvironment.list(viaEnvironmentId));
    return (
      AsyncResult.isSuccess(result) &&
      result.value.sandboxes.some(
        (record) =>
          record.environmentId === environmentId &&
          record.reach !== "direct" &&
          record.state !== "deleted",
      )
    );
  }).pipe(Atom.withLabel(`sandboxes:reached-through-host:${key}`)),
);

/** The thread the New sandbox sheet is for; a draft carries its id, as its thread is not made yet. */
export interface NewSandboxTarget {
  readonly threadRef: ScopedThreadRef;
  readonly draftId?: DraftId;
}

/** Which thread has the New sandbox sheet open; the root renders it once. */
export const newSandboxThreadAtom = Atom.make<NewSandboxTarget | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("sandboxes:new-sheet-thread"),
);

export function openNewSandboxDialog(threadRef: ScopedThreadRef, draftId?: DraftId): void {
  appAtomRegistry.set(
    newSandboxThreadAtom,
    draftId === undefined ? { threadRef } : { threadRef, draftId },
  );
}

export function readSandboxesOffered(environmentId: EnvironmentId): boolean {
  return appAtomRegistry.get(sandboxesOfferedAtom(environmentId));
}

/** Each declared option's value for a new sandbox: what the user picked, else the default. */
export function sandboxOptionValues(
  descriptor: SandboxDriverDescriptor,
  picked: Readonly<Record<string, string>>,
  fields: "options" | "settings" = "options",
): Record<string, string> {
  const values: Record<string, string> = {};
  for (const option of descriptor[fields]) {
    const value = picked[option.id]?.trim() || option.default || option.choices?.[0]?.value;
    if (value) values[option.id] = value;
  }
  return values;
}

/** Whether every required option has a value. */
export function sandboxOptionsComplete(
  descriptor: SandboxDriverDescriptor,
  values: Readonly<Record<string, string>>,
  fields: "options" | "settings" = "options",
): boolean {
  return descriptor[fields].every((option) => !option.required || Boolean(values[option.id]));
}

export type SandboxRowStatus =
  | "starting"
  | "needs-you"
  | "working"
  | "idle"
  | "stopped"
  | "connection-lost"
  | "failed";

type SandboxRowThread = Pick<
  EnvironmentThreadShell,
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingSubagentRequest"
  | "pendingGuestMessageCount"
  | "runtime"
  | "blockedOnThreadWait"
  | "connectionPhase"
  | "remoteWorking"
>;

const ACTIVE_RUNTIME = new Set(["queued", "starting", "preparing", "running", "waiting"]);

/**
 * A VMs row's status. The record says where the machine is in its life; while it runs, the
 * thread says whether it needs you, works, or lost its connection mid-run. `idle` is a running
 * sandbox whose thread has nothing to do, until the idle stop.
 */
export function sandboxRowStatus(
  record: Pick<SandboxRecord, "state" | "threadActivity">,
  thread: SandboxRowThread | null,
): SandboxRowStatus | null {
  switch (record.state) {
    case "deleted":
      return null;
    case "provisioning":
    case "resuming":
      return "starting";
    case "failed":
      return "failed";
    case "stopping":
    case "stopped":
    case "deleting":
      return "stopped";
    case "running":
      break;
  }
  // A sandbox only the host reaches: the host reads its thread on each sweep.
  if (thread === null) {
    return record.threadActivity === "needs_you"
      ? "needs-you"
      : record.threadActivity === "working"
        ? "working"
        : "idle";
  }
  const status = resolveThreadListStatus(thread);
  if (status === "approval" || status === "input" || status === "request") return "needs-you";
  if (status === "offline" || status === "reconnecting" || status === "connecting") {
    const wasRunning =
      thread.remoteWorking === true ||
      (thread.runtime !== null && ACTIVE_RUNTIME.has(thread.runtime.status));
    return wasRunning ? "connection-lost" : "idle";
  }
  if (status === "working" || status === "preparing" || status === "waiting") {
    // `waiting` with an idle runtime is a finished turn, not work.
    return thread.runtime?.status === "idle" ? "idle" : "working";
  }
  return "idle";
}
