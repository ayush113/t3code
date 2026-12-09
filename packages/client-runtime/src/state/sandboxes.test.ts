import { ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resolveSandboxOptions, sandboxVmStatus } from "./sandboxes.ts";

const running = { state: "running" as const, threadActivity: null };

function thread(
  overrides: Partial<{
    hasPendingApprovals: boolean;
    hasPendingUserInput: boolean;
    connectionPhase: "connected" | "reconnecting";
    runtimeStatus: "running" | "failed" | null;
  }> = {},
) {
  const runtimeStatus = overrides.runtimeStatus === undefined ? null : overrides.runtimeStatus;
  return {
    hasPendingApprovals: overrides.hasPendingApprovals ?? false,
    hasPendingUserInput: overrides.hasPendingUserInput ?? false,
    pendingSubagentRequest: null,
    connectionPhase: overrides.connectionPhase ?? "connected",
    runtime:
      runtimeStatus === null
        ? null
        : {
            status: runtimeStatus,
            activeRunId: null,
            providerInstanceId: ProviderInstanceId.make("codex"),
            providerName: "Codex",
            lastError: null,
            updatedAt: "2026-12-01T00:00:00.000Z",
          },
  };
}

describe("sandboxVmStatus", () => {
  it("lets the sandbox's own state win until it runs", () => {
    const busy = thread({ runtimeStatus: "running", hasPendingApprovals: true });
    expect(sandboxVmStatus({ state: "provisioning", threadActivity: "working" }, busy)).toBe(
      "starting",
    );
    expect(sandboxVmStatus({ state: "resuming", threadActivity: "working" }, busy)).toBe(
      "starting",
    );
    expect(sandboxVmStatus({ state: "stopped", threadActivity: "working" }, busy)).toBe("stopped");
    expect(sandboxVmStatus({ state: "failed", threadActivity: "working" }, busy)).toBe("failed");
  });

  it("reads a running sandbox's status from its thread", () => {
    // A pending approval outranks the run that asked for it.
    expect(
      sandboxVmStatus(running, thread({ runtimeStatus: "running", hasPendingApprovals: true })),
    ).toBe("needs-you");
    expect(sandboxVmStatus(running, thread({ hasPendingUserInput: true }))).toBe("needs-you");
    expect(sandboxVmStatus(running, thread({ runtimeStatus: "running" }))).toBe("working");
    expect(
      sandboxVmStatus(
        running,
        thread({ runtimeStatus: "running", connectionPhase: "reconnecting" }),
      ),
    ).toBe("connection-lost");
    // A disconnect with nothing running is not a lost run.
    expect(sandboxVmStatus(running, thread({ connectionPhase: "reconnecting" }))).toBe("idle");
    // The agent's failure is the thread's, not the sandbox's.
    expect(sandboxVmStatus(running, thread({ runtimeStatus: "failed" }))).toBe("idle");
    expect(sandboxVmStatus(running, null)).toBe("idle");
  });

  it("falls back to the host's read of a thread this client cannot reach", () => {
    expect(sandboxVmStatus({ state: "running", threadActivity: "needs_you" }, null)).toBe(
      "needs-you",
    );
    expect(sandboxVmStatus({ state: "running", threadActivity: "working" }, null)).toBe("working");
    // The thread itself, when this client sees it, outranks the host's last sweep.
    expect(sandboxVmStatus({ state: "running", threadActivity: "working" }, thread())).toBe("idle");
  });
});

describe("resolveSandboxOptions", () => {
  const options = [
    { id: "size", label: "Size", control: "select" as const, default: "small" },
    { id: "environment", label: "Environment", control: "select" as const, required: true },
    { id: "note", label: "Note", control: "text" as const },
  ];

  it("fills defaults, keeps choices, and names the first missing required option", () => {
    expect(resolveSandboxOptions(options, { note: "  " })).toEqual({
      values: { size: "small" },
      missing: options[1],
    });
    expect(resolveSandboxOptions(options, { size: "large", environment: "web" })).toEqual({
      values: { size: "large", environment: "web" },
      missing: null,
    });
  });
});
