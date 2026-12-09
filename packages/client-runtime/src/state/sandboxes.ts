import {
  type EnvironmentId,
  type SandboxDriverOption,
  type SandboxId,
  type SandboxListResult,
  type SandboxRecord,
  type ScopedThreadRef,
  WS_METHODS,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";
import { resolveThreadListStatus } from "./threadStatus.ts";

/** Sandboxes one host server owns, and the providers it can make them with. */
export function createSandboxEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const sameSandbox = {
    mode: "singleFlight" as const,
    key: (target: {
      readonly environmentId: EnvironmentId;
      readonly input: { readonly sandboxId: SandboxId };
    }) => JSON.stringify([target.environmentId, target.input.sandboxId]),
  };
  return {
    providers: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:sandboxes:providers",
      tag: WS_METHODS.sandboxesProviders,
      // Choices such as boat environments come from the provider account on each read.
      staleTimeMs: 30_000,
    }),
    list: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:sandboxes:list",
      tag: WS_METHODS.sandboxesSubscribe,
    }),
    create: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:sandboxes:create",
      tag: WS_METHODS.sandboxesCreate,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.threadId]),
      },
    }),
    stop: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:sandboxes:stop",
      tag: WS_METHODS.sandboxesStop,
      concurrency: sameSandbox,
    }),
    resume: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:sandboxes:resume",
      tag: WS_METHODS.sandboxesResume,
      concurrency: sameSandbox,
    }),
    delete: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:sandboxes:delete",
      tag: WS_METHODS.sandboxesDelete,
      concurrency: sameSandbox,
    }),
  };
}

/** What a VMs row says about its sandbox. */
export type SandboxVmStatus =
  | "starting"
  | "needs-you"
  | "working"
  | "idle"
  | "stopped"
  | "connection-lost"
  | "failed";

/**
 * A sandbox's own state decides the row until it runs; then its thread does. `thread` is the
 * thread's shell on the sandbox, or null when this client cannot reach it; then the host's last
 * read of that thread decides.
 */
export function sandboxVmStatus(
  record: Pick<SandboxRecord, "state" | "threadActivity">,
  thread: Parameters<typeof resolveThreadListStatus>[0] | null,
): SandboxVmStatus {
  switch (record.state) {
    case "failed":
      return "failed";
    case "provisioning":
    case "resuming":
      return "starting";
    case "stopping":
    case "stopped":
    case "deleting":
    case "deleted":
      return "stopped";
    case "running":
      break;
  }
  if (thread === null) {
    return record.threadActivity === "needs_you"
      ? "needs-you"
      : record.threadActivity === "working"
        ? "working"
        : "idle";
  }
  switch (resolveThreadListStatus(thread)) {
    case "approval":
    case "input":
    case "request":
      return "needs-you";
    case "connecting":
    case "reconnecting":
    case "offline":
      return "connection-lost";
    case "preparing":
    case "working":
    case "waiting":
      return "working";
    default:
      return "idle";
  }
}

export interface SandboxVmRow {
  /** The host server that owns the sandbox; actions on it go there. */
  readonly hostEnvironmentId: EnvironmentId;
  readonly record: SandboxRecord;
  readonly status: SandboxVmStatus;
  readonly title: string;
  /** Where this client opens the thread: the sandbox when it reaches it, else the host. */
  readonly thread: ScopedThreadRef;
}

/** Every sandbox the given hosts own, newest first, with its row status. Deleted ones drop out. */
export function createSandboxVmRowsAtom(input: {
  readonly environmentIdsAtom: Atom.Atom<ReadonlyArray<EnvironmentId>>;
  readonly list: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: Record<string, never>;
  }) => Atom.Atom<AsyncResult.AsyncResult<SandboxListResult, unknown>>;
  readonly threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadShell | null>;
}) {
  return Atom.make((get): ReadonlyArray<SandboxVmRow> => {
    const rows: SandboxVmRow[] = [];
    for (const hostEnvironmentId of get(input.environmentIdsAtom)) {
      const result = get(input.list({ environmentId: hostEnvironmentId, input: {} }));
      // A host without sandboxes, or an older one, fails the subscription; it has no rows.
      if (!AsyncResult.isSuccess(result)) continue;
      for (const record of result.value.sandboxes) {
        if (record.state === "deleted") continue;
        const onSandbox =
          record.environmentId === null || record.remoteThreadId === null
            ? null
            : get(
                input.threadShellAtom({
                  environmentId: record.environmentId,
                  threadId: record.remoteThreadId,
                }),
              );
        const title =
          onSandbox?.title ??
          get(
            input.threadShellAtom({ environmentId: hostEnvironmentId, threadId: record.threadId }),
          )?.title ??
          record.label;
        rows.push({
          hostEnvironmentId,
          record,
          status: sandboxVmStatus(record, onSandbox),
          title,
          thread:
            onSandbox === null
              ? { environmentId: hostEnvironmentId, threadId: record.threadId }
              : { environmentId: record.environmentId!, threadId: record.remoteThreadId! },
        });
      }
    }
    return rows.sort((left, right) =>
      DateTime.Order(right.record.createdAt, left.record.createdAt),
    );
  }).pipe(Atom.withLabel("sandboxes:vm-rows"));
}

/** Whether a row counts toward "N VMs running". */
export const sandboxVmIsRunning = (status: SandboxVmStatus): boolean =>
  status === "starting" ||
  status === "needs-you" ||
  status === "working" ||
  status === "idle" ||
  status === "connection-lost";

/**
 * The values a create request sends: each declared option's chosen value, else its default.
 * `missing` is the first required option still without a value.
 */
export function resolveSandboxOptions(
  options: ReadonlyArray<SandboxDriverOption>,
  chosen: Readonly<Record<string, string>>,
): { readonly values: Record<string, string>; readonly missing: SandboxDriverOption | null } {
  const values: Record<string, string> = {};
  let missing: SandboxDriverOption | null = null;
  for (const option of options) {
    const value = chosen[option.id]?.trim() || option.default;
    if (value) values[option.id] = value;
    else if (option.required === true && missing === null) missing = option;
  }
  return { values, missing };
}

/** Minutes since the sandbox last started, or null while it is not running. */
export function sandboxRunningMinutes(record: SandboxRecord, nowMs: number): number | null {
  if (record.runningSince === null) return null;
  return Math.max(0, Math.floor((nowMs - DateTime.toEpochMillis(record.runningSince)) / 60_000));
}

/** The day a settled thread's sandbox is due to be deleted, or null when none is pending. */
export function sandboxDeletesOn(record: SandboxRecord, locale?: string): string | null {
  if (record.deleteAt === null || record.state === "deleting" || record.state === "deleted") {
    return null;
  }
  return new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" }).format(
    DateTime.toEpochMillis(record.deleteAt),
  );
}
