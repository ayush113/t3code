import { useAtomValue } from "@effect/atom-react";
import type { MenuAction } from "@react-native-menu/menu";
import {
  sandboxDeletesOn,
  sandboxRunningMinutes,
  sandboxVmIsRunning,
  type SandboxVmRow,
  type SandboxVmStatus,
} from "@t3tools/client-runtime/state/sandboxes";
import { msg, part, plural, useGT, useLocale, useMessages, type Msg } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import * as Dialog from "../../components/ui/Dialog";
import { ListSection } from "../../components/ui/ListSection";
import { Menu } from "../../components/ui/Menu";
import { cn } from "../../lib/cn";
import { useNowMinuteMs } from "../../lib/clock";
import { sandboxEnvironment, sandboxVmRowsAtom } from "../../state/sandboxes";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOpenLinkedThreadRead } from "../threads/useOpenLinkedThread";
import { useOpenThreadLink } from "../threads/useOpenThreadLink";

const STATUS_LABELS: Record<SandboxVmStatus, string | Msg> = {
  starting: msg({ context: "sandbox status: the machine is being made or resumed" })`Starting`,
  "needs-you": msg({ context: "sandbox status: the thread waits on the user" })`Needs you`,
  working: msg({ context: "sandbox status: the agent is running" })`Working`,
  idle: msg({ context: "sandbox status: running with nothing to do" })`Idle`,
  stopped: msg({ context: "sandbox status: the machine is stopped" })`Stopped`,
  "connection-lost": msg({ context: "sandbox status" })`Connection lost`,
  failed: msg({ context: "sandbox status: provisioning or resume failed" })`Failed`,
};

const STATUS_TONES: Record<SandboxVmStatus, string> = {
  starting: "text-foreground-muted",
  "needs-you": "text-warning-foreground",
  working: "text-primary",
  idle: "text-foreground-muted",
  stopped: "text-foreground-muted",
  "connection-lost": "text-danger-foreground",
  failed: "text-danger-foreground",
};

/**
 * The VMs section under the thread list: one row per sandbox thread with its status and how long
 * it has run. Collapsed, it shrinks to a "N VMs running" pill. Renders nothing without sandboxes.
 */
export function SandboxVmsSection() {
  const gt = useGT();
  const rows = useAtomValue(sandboxVmRowsAtom);
  const [collapsed, setCollapsed] = useState(false);
  const nowMs = useNowMinuteMs(!collapsed && rows.some((row) => row.record.runningSince !== null));
  if (rows.length === 0) return null;
  const running = rows.filter((row) => sandboxVmIsRunning(row.status)).length;
  const runningLabel = gt`${plural(
    { count: running },
    { one: part`${{ count: running }} VM running`, other: part`${{ count: running }} VMs running` },
  )}`;
  if (collapsed) {
    return (
      <View className="items-start px-3 pt-4 pb-2">
        <ControlPill
          icon="sailboat"
          label={runningLabel}
          accessibilityLabel={gt`Show VMs, ${{ summary: runningLabel }}`}
          onPress={() => setCollapsed(false)}
        />
      </View>
    );
  }
  return (
    <View className="px-3 pt-6 pb-2">
      <ListSection
        title={gt({ context: "sidebar section of sandbox virtual machines" })`VMs`}
        titleIcon={
          <SymbolView name="sailboat" size={13} tintColorClassName="accent-foreground-muted" />
        }
        trailing={
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Hide VMs`}
            className="px-2 py-1 active:opacity-70"
            onPress={() => setCollapsed(true)}
          >
            <Text textRole="footnote" className="text-foreground-muted">
              {runningLabel}
            </Text>
          </Pressable>
        }
      >
        {rows.map((row, index) => (
          <SandboxVmRowView key={row.record.id} row={row} nowMs={nowMs} separated={index > 0} />
        ))}
      </ListSection>
    </View>
  );
}

function SandboxVmRowView(props: {
  readonly row: SandboxVmRow;
  readonly nowMs: number;
  readonly separated: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { row } = props;
  const { record } = row;
  const openThread = useOpenThreadLink(row.hostEnvironmentId);
  const openLinkedRead = useOpenLinkedThreadRead();
  const stop = useAtomCommand(sandboxEnvironment.stop, "stop sandbox");
  const resume = useAtomCommand(sandboxEnvironment.resume, "resume sandbox");
  const remove = useAtomCommand(sandboxEnvironment.delete, "delete sandbox");
  const canOperate = useAtomValue(sandboxEnvironment.stop.permissionAtom(row.hostEnvironmentId));
  const target = { environmentId: row.hostEnvironmentId, input: { sandboxId: record.id } };
  const minutes = sandboxRunningMinutes(record, props.nowMs);
  const deletesOn = sandboxDeletesOn(record, useLocale());
  const status = m(STATUS_LABELS[row.status]);
  const detail =
    row.status === "failed" && record.lastError !== null
      ? record.lastError
      : deletesOn !== null
        ? gt`Deletes ${{ date: deletesOn }}; work on it will be lost`
        : minutes === null
          ? status
          : gt`${{ status }} · ${{ duration: formatRunning(minutes, gt) }}`;
  const busy = record.state === "stopping" || record.state === "deleting";
  const actions: MenuAction[] = [
    ...(record.state === "running"
      ? [{ id: "stop", title: gt`Stop`, image: "stop.circle" }]
      : record.state === "stopped" || record.state === "failed"
        ? [{ id: "resume", title: gt`Resume`, image: "play.circle" }]
        : []),
    {
      id: "delete",
      title: gt`Delete sandbox`,
      image: "trash",
      attributes: { destructive: true },
    },
  ];
  const content = (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt`${{ title: row.title }}, ${{ detail }}`}
      onPress={() =>
        // A moved thread this app cannot reach directly is read, and driven, through its host.
        record.environmentId !== null && row.thread.environmentId !== record.environmentId
          ? openLinkedRead(
              {
                environmentId: record.environmentId,
                threadId: record.remoteThreadId ?? record.threadId,
              },
              { viaEnvironmentId: row.hostEnvironmentId, label: record.label },
              row.title,
            )
          : openThread(row.thread, row.title)
      }
      className={cn(
        "flex-row items-center gap-3 px-4 py-3 active:opacity-70",
        props.separated && "border-t border-border-subtle",
      )}
    >
      <SymbolView
        name={row.status === "stopped" ? "sailboat" : "sailboat.fill"}
        size={16}
        tintColorClassName={row.status === "stopped" ? "accent-foreground-muted" : "accent-icon"}
      />
      <View className="min-w-0 flex-1 gap-0.5">
        <Text numberOfLines={1} className="text-base text-foreground">
          {row.title}
        </Text>
        <Text numberOfLines={2} className={cn("text-xs", STATUS_TONES[row.status])}>
          {detail}
        </Text>
      </View>
    </Pressable>
  );
  if (!canOperate || busy) return content;
  return (
    <Menu
      shouldOpenOnLongPress
      title={row.title}
      actions={actions}
      onPressAction={({ nativeEvent }) => {
        if (nativeEvent.event === "stop") void stop(target);
        if (nativeEvent.event === "resume") void resume(target);
        if (nativeEvent.event === "delete") {
          Dialog.confirm({
            title: gt`Delete VM for "${{ title: row.title }}"?`,
            message: gt`Work done on this VM will be lost.`,
            confirmText: gt`Delete`,
            destructive: true,
            onConfirm: () =>
              void remove({ ...target, input: { ...target.input, moveThreadHome: false } }),
          });
        }
      }}
    >
      {content}
    </Menu>
  );
}

function formatRunning(minutes: number, gt: ReturnType<typeof useGT>): string {
  if (minutes < 60) {
    return gt({ context: "how long a sandbox has run, in minutes" })`${{ minutes }}m`;
  }
  const hours = Math.floor(minutes / 60);
  return gt({ context: "how long a sandbox has run, in hours and minutes" })`${{ hours }}h ${{
    minutes: minutes % 60,
  }}m`;
}
