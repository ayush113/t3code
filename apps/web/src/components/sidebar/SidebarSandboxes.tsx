import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { sandboxDeletesOn } from "@t3tools/client-runtime/state/sandboxes";
import type { EnvironmentId, SandboxProvisioningStep, SandboxRecord } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, useLocale, plural, part } from "gt-react";
import { ChevronDownIcon, EllipsisIcon, SailboatIcon } from "lucide-react";
import { memo } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useNowMinute } from "../../hooks/useNowMinute";
import { ensureLocalApi } from "../../localApi";
import { cn } from "../../lib/utils";
import { useThreadShell } from "../../state/entities";
import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import { useEnvironments } from "../../state/environments";
import {
  sandboxEnvironment,
  sandboxesOfferedAtom,
  sandboxRowStatus,
  type SandboxRowStatus,
} from "../../state/sandboxes";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const COLLAPSED_KEY = "t3code:sidebar:vms-collapsed";

type GT = ReturnType<typeof useGT>;
interface HostedSandbox {
  readonly hostId: EnvironmentId;
  readonly record: SandboxRecord;
}

// Reading whether each host offers sandboxes keeps its providers warm for the Run on menus.
const offeredAtoms = environmentAtomList("sandboxes:offered-list", sandboxesOfferedAtom);
const listAtoms = environmentAtomList("sandboxes:lists", (environmentId) =>
  sandboxEnvironment.list(environmentId),
);

/**
 * The VMs section: one row per sandbox thread on every connected host. A host without sandbox
 * support fails its subscription and adds nothing.
 */
export const SidebarSandboxes = memo(function SidebarSandboxes() {
  const gt = useGT();
  const { environments } = useEnvironments();
  const hostIds = environments
    .filter((environment) => environment.connection.phase === "connected")
    .map((environment) => environment.environmentId);
  const key = environmentIdsKey(hostIds);
  useAtomValue(offeredAtoms(key));
  const lists = useAtomValue(listAtoms(key));
  const [collapsed, setCollapsed] = useLocalStorage(COLLAPSED_KEY, false, Schema.Boolean);
  const seen = new Set<string>();
  const sandboxes = lists.flatMap((result, index): ReadonlyArray<HostedSandbox> => {
    if (!AsyncResult.isSuccess(result)) return [];
    return result.value.sandboxes.flatMap((record) => {
      if (record.state === "deleted" || seen.has(record.id)) return [];
      seen.add(record.id);
      return [{ hostId: hostIds[index]!, record }];
    });
  });
  if (sandboxes.length === 0) return null;
  const running = sandboxes.filter(
    ({ record }) => record.state === "running" || record.state === "provisioning",
  ).length;

  return (
    <section
      aria-label={gt`VMs`}
      className="mx-(--sidebar-row-content-inset) flex shrink-0 flex-col rounded-lg border border-border/60"
      data-sidebar-vms
    >
      <button
        type="button"
        className="flex h-7 items-center gap-1.5 px-2 text-muted-foreground text-xs hover:text-foreground"
        aria-expanded={!collapsed}
        onClick={() => setCollapsed(!collapsed)}
      >
        <SailboatIcon className="size-3.5 shrink-0" aria-hidden />
        <span className="min-w-0 flex-1 truncate text-left font-medium">
          {collapsed
            ? gt`${plural(
                { count: running },
                {
                  one: part`${{ count: running }} VM running`,
                  other: part`${{ count: running }} VMs running`,
                },
              )}`
            : gt`VMs`}
        </span>
        <ChevronDownIcon
          className={cn("size-3 shrink-0 transition-transform", collapsed && "-rotate-90")}
          aria-hidden
        />
      </button>
      {collapsed ? null : (
        <ul className="flex max-h-56 flex-col overflow-y-auto pb-1">
          {sandboxes.map(({ hostId, record }) => (
            <SandboxRow key={record.id} hostId={hostId} record={record} />
          ))}
        </ul>
      )}
    </section>
  );
});

const STATUS_DOT: Readonly<Record<SandboxRowStatus, string>> = {
  starting: "bg-info",
  "needs-you": "bg-warning",
  working: "bg-success",
  idle: "bg-muted-foreground/50",
  stopped: "bg-muted-foreground/30",
  "connection-lost": "bg-destructive",
  failed: "bg-destructive",
};

function statusLabel(gt: GT, status: SandboxRowStatus, step: SandboxProvisioningStep | null) {
  switch (status) {
    case "starting":
      return step === null ? gt`Starting VM…` : stepLabel(gt, step);
    case "needs-you":
      return gt`Needs you`;
    case "working":
      return gt({ context: "sandbox status" })`Working`;
    case "idle":
      return gt({ context: "sandbox status, running with nothing to do" })`Idle`;
    case "stopped":
      return gt({ context: "sandbox status" })`Stopped`;
    case "connection-lost":
      return gt`Connection lost`;
    case "failed":
      return gt({ context: "sandbox status" })`Failed`;
  }
}

function stepLabel(gt: GT, step: SandboxProvisioningStep) {
  switch (step) {
    case "creating":
      return gt`Creating VM…`;
    case "installing":
      return gt`Installing T3 Code…`;
    case "opening_route":
      return gt`Opening a private route…`;
    case "linking":
      return gt`Linking the VM…`;
    case "moving_thread":
      return gt`Moving the thread…`;
  }
}

function runningFor(gt: GT, since: SandboxRecord["runningSince"], nowMs: number) {
  if (since === null) return null;
  const minutes = Math.max(0, Math.floor((nowMs - DateTime.toEpochMillis(since)) / 60_000));
  if (minutes < 60) return gt`${{ minutes }}m`;
  return gt`${{ hours: Math.floor(minutes / 60) }}h ${{ minutes: minutes % 60 }}m`;
}

function SandboxRow({ hostId, record }: { hostId: EnvironmentId; record: SandboxRecord }) {
  const gt = useGT();
  const locale = useLocale();
  const navigate = useNavigate();
  // The thread lives on the sandbox once moved; until then, on the host.
  const threadRef =
    record.environmentId !== null && record.remoteThreadId !== null
      ? scopeThreadRef(record.environmentId, record.remoteThreadId)
      : scopeThreadRef(hostId, record.threadId);
  const thread = useThreadShell(threadRef);
  const hostThread = useThreadShell(scopeThreadRef(hostId, record.threadId));
  const nowMs = Date.parse(`${useNowMinute()}:00Z`);
  const stop = useAtomCommand(sandboxEnvironment.stop);
  const resume = useAtomCommand(sandboxEnvironment.resume);
  const remove = useAtomCommand(sandboxEnvironment.delete);
  const status = sandboxRowStatus(record, thread);
  if (status === null) return null;
  const title = thread?.title ?? hostThread?.title ?? record.label;
  const deletesOn = sandboxDeletesOn(record, locale);
  const label =
    deletesOn === null
      ? statusLabel(gt, status, record.step)
      : gt`Deletes ${{ date: deletesOn }}; work on it will be lost`;
  const elapsed = runningFor(gt, record.runningSince, nowMs);
  const target = { environmentId: hostId, input: { sandboxId: record.id } };
  const canStop = record.state === "running" && record.stopReason === null;
  const canResume = record.state === "stopped" || record.state === "failed";
  const open = () => {
    // A sandbox this client cannot reach opens through its host, where the thread takes messages.
    if (thread === null && record.environmentId !== null) {
      void navigate({
        to: "/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
        params: {
          viaEnvironmentId: hostId,
          linkedEnvironmentId: record.environmentId,
          linkedThreadId: record.remoteThreadId ?? record.threadId,
        },
      });
      return;
    }
    const ref = thread !== null ? threadRef : scopeThreadRef(hostId, record.threadId);
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
  };

  return (
    <li className="group/vm relative flex items-center" data-sandbox-status={status}>
      <SharedTooltipTrigger
        render={
          <button
            type="button"
            className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1 text-left text-xs hover:bg-accent"
            onClick={open}
          />
        }
        label={record.lastError ?? `${title} · ${label}`}
        align="start"
      >
        <span className={cn("size-1.5 shrink-0 rounded-full", STATUS_DOT[status])} aria-hidden />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-foreground">{title}</span>
          <span
            className={cn(
              "truncate text-muted-foreground",
              (status === "failed" || status === "connection-lost") && "text-destructive",
              status === "needs-you" && "text-warning-foreground",
            )}
          >
            {label}
          </span>
        </span>
        {elapsed ? (
          <span className="mr-5 shrink-0 text-muted-foreground tabular-nums">{elapsed}</span>
        ) : null}
      </SharedTooltipTrigger>
      <Menu>
        <span className="absolute right-1 flex items-center opacity-0 transition-opacity focus-within:opacity-100 group-hover/vm:opacity-100 has-data-popup-open:opacity-100 pointer-coarse:opacity-100">
          <MenuTrigger
            render={
              <Button
                variant="ghost"
                size="icon-tiny"
                aria-label={gt`VM actions for ${{ title }}`}
              />
            }
          >
            <EllipsisIcon className="size-3" />
          </MenuTrigger>
        </span>
        <MenuPopup align="end">
          <MenuItem onClick={open}>
            <T>Open thread</T>
          </MenuItem>
          {canStop ? (
            <MenuItem onClick={() => void stop(target)}>
              <T>Stop VM</T>
            </MenuItem>
          ) : null}
          {canResume ? (
            <MenuItem onClick={() => void resume(target)}>
              <T>Start VM</T>
            </MenuItem>
          ) : null}
          <MenuSeparator />
          <MenuItem
            variant="destructive"
            disabled={record.state === "deleting"}
            onClick={async () => {
              const confirmed = await ensureLocalApi().dialogs.confirm(
                [gt`Delete VM for "${{ title }}"?`, gt`Work done on this VM will be lost.`].join(
                  "\n",
                ),
                { variant: "destructive" },
              );
              if (!confirmed) return;
              void remove({
                environmentId: hostId,
                input: { sandboxId: record.id, moveThreadHome: false },
              });
            }}
          >
            <T>Delete VM</T>
          </MenuItem>
        </MenuPopup>
      </Menu>
    </li>
  );
}
