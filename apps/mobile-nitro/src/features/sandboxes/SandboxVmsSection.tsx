import { useAtomValue } from "@effect/atom-react";
import {
  sandboxDeletesOn,
  sandboxRunningMinutes,
  sandboxVmIsRunning,
  type SandboxVmRow,
  type SandboxVmStatus,
} from "@t3tools/client-runtime/state/sandboxes";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { msg, type Msg } from "gt-i18n";
import { useState } from "react";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { useSecondClock } from "../../lib/useSecondClock.ts";
import { selectSplitDetail, useSplitRole } from "../../navigation/splitView.ts";
import type { DetailRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { sandboxEnvironment, sandboxVmRowsAtom } from "../../state/sandboxes.ts";
import { ContextMenu, type MenuEntry } from "../../ui/ContextMenu.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { confirmAlert } from "../../ui/uikit.ts";

const STATUS_LABELS: Record<SandboxVmStatus, string | Msg> = {
  starting: msg({ context: "sandbox status: the machine is being made or resumed" })`Starting`,
  "needs-you": msg({ context: "sandbox status: the thread waits on the user" })`Needs you`,
  working: msg({ context: "sandbox status: the agent is running" })`Working`,
  idle: msg({ context: "sandbox status: running with nothing to do" })`Idle`,
  stopped: msg({ context: "sandbox status: the machine is stopped" })`Stopped`,
  "connection-lost": msg({ context: "sandbox status" })`Connection lost`,
  failed: msg({ context: "sandbox status: provisioning or resume failed" })`Failed`,
};

const minuteOf = (nowMs: number) => Math.floor(nowMs / 60_000) * 60_000;

/**
 * apps/mobile's SandboxVmsSection: one row per sandbox thread, its status and how long it has
 * run. Collapsed, it shrinks to a "N VMs running" pill.
 */
export function SandboxVmsSection(props: { readonly sidebarPane: boolean }) {
  const theme = useTheme();
  const m = useMessages();
  const rows = useAtomValue(sandboxVmRowsAtom);
  const [collapsed, setCollapsed] = useState(false);
  const nowMs = useSecondClock(
    !collapsed && rows.some((row) => row.record.runningSince !== null),
    minuteOf,
  );
  if (rows.length === 0) return null;
  const running = rows.filter((row) => sandboxVmIsRunning(row.status)).length;
  const runningLabel =
    running === 1
      ? m(msg`${{ count: running }} VM running`)
      : m(msg`${{ count: running }} VMs running`);
  const inset = props.sidebarPane ? 8 : 16;
  if (collapsed) {
    return (
      <View
        layout={{
          paddingLeft: inset + 4,
          paddingTop: 16,
          paddingBottom: 8,
          alignItems: "flex-start",
        }}
      >
        <Pressable onPress={() => setCollapsed(false)}>
          <View
            layout={{
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              paddingLeft: 12,
              paddingRight: 12,
              paddingTop: 6,
              paddingBottom: 6,
            }}
            style={{ background: theme.groupedCard, cornerRadius: 16 }}
          >
            <Icon name="sailboat" size={14} color={theme.secondary} />
            <Text fontSize={14} color={theme.foreground}>
              {runningLabel}
            </Text>
          </View>
        </Pressable>
      </View>
    );
  }
  return (
    <View
      layout={{ paddingLeft: inset, paddingRight: inset, paddingTop: 24, paddingBottom: 8, gap: 4 }}
    >
      <Pressable onPress={() => setCollapsed(true)}>
        <View layout={{ flexDirection: "row", justifyContent: "flex-end", paddingRight: 8 }}>
          <Text fontSize={13} color={theme.secondary}>
            {runningLabel}
          </Text>
        </View>
      </Pressable>
      <GroupedSection
        title={m(msg({ context: "sidebar section of sandbox virtual machines" })`VMs`)}
      >
        {rows.map((row) => (
          <SandboxVmRowView key={row.record.id} row={row} nowMs={nowMs} />
        ))}
      </GroupedSection>
    </View>
  );
}

function SandboxVmRowView(props: { readonly row: SandboxVmRow; readonly nowMs: number }) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const splitRole = useSplitRole();
  const { row } = props;
  const { record } = row;
  const canOperate = useAtomValue(sandboxEnvironment.stop.permissionAtom(row.hostEnvironmentId));
  const minutes = sandboxRunningMinutes(record, props.nowMs);
  const deletesOn = sandboxDeletesOn(record, useFormattingLocale());
  const status = m(STATUS_LABELS[row.status]);
  const detail =
    row.status === "failed" && record.lastError !== null
      ? record.lastError
      : deletesOn !== null
        ? m(msg`Deletes ${{ date: deletesOn }}; work on it will be lost`)
        : minutes === null
          ? status
          : `${status} · ${formatRunning(minutes)}`;
  const tone =
    row.status === "failed" || row.status === "connection-lost"
      ? theme.danger
      : row.status === "working"
        ? theme.primary
        : theme.secondary;
  const target = { environmentId: row.hostEnvironmentId, input: { sandboxId: record.id } };
  const busy = record.state === "stopping" || record.state === "deleting";
  const items: MenuEntry[] = [
    ...(record.state === "running"
      ? [{ id: "stop", title: m(msg("Stop")), systemImage: "stop.circle" }]
      : record.state === "stopped" || record.state === "failed"
        ? [{ id: "resume", title: m(msg("Resume")), systemImage: "play.circle" }]
        : []),
    {
      id: "delete",
      title: m(msg("Delete sandbox")),
      systemImage: "trash",
      destructive: true,
    },
  ];
  const onSelect = (id: string) => {
    if (id === "stop") void runAtomCommand(appAtomRegistry, sandboxEnvironment.stop, target);
    if (id === "resume") void runAtomCommand(appAtomRegistry, sandboxEnvironment.resume, target);
    if (id === "delete") {
      void confirmAlert({
        title: m(msg`Delete VM for "${{ title: row.title }}"?`),
        message: m(msg("Work done on this VM will be lost.")),
        confirmTitle: m(msg("Delete")),
        destructive: true,
      }).then((confirmed) => {
        if (!confirmed) return;
        void runAtomCommand(appAtomRegistry, sandboxEnvironment.delete, {
          ...target,
          input: { ...target.input, moveThreadHome: false },
        });
      });
    }
  };
  const content = (
    <Pressable
      onPress={() =>
        // A moved thread this app cannot reach directly is read, and driven, through its host.
        record.environmentId !== null && row.thread.environmentId !== record.environmentId
          ? navigation.push("LinkedThread", {
              viaEnvironmentId: row.hostEnvironmentId,
              environmentId: record.environmentId,
              threadId: record.remoteThreadId ?? record.threadId,
              label: record.label,
              title: row.title,
            })
          : selectSplitDetail<DetailRoutes, "Thread">(navigation, splitRole, "Thread", {
              ...row.thread,
              title: row.title,
              subtitle: "",
            })
      }
    >
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 14,
          minHeight: 56,
          paddingLeft: 18,
          paddingRight: 18,
          paddingTop: 10,
          paddingBottom: 10,
        }}
      >
        <Icon
          name={row.status === "stopped" ? "sailboat" : "sailboat.fill"}
          size={18}
          color={row.status === "stopped" ? theme.tertiary : theme.foreground}
        />
        <View layout={{ flex: 1, gap: 2 }}>
          <Text fontSize={17} color={theme.foreground} numberOfLines={1}>
            {row.title}
          </Text>
          <Text fontSize={13} color={tone} numberOfLines={2}>
            {detail}
          </Text>
        </View>
      </View>
    </Pressable>
  );
  if (!canOperate || busy) return content;
  return (
    <ContextMenu items={items} title={row.title} onSelect={onSelect}>
      {content}
    </ContextMenu>
  );
}

function formatRunning(minutes: number): string {
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}
