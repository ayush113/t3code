import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import {
  EnvironmentId,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

/**
 * A sandbox is a cloud VM T3 makes for one thread, reaches over a private route, links as a
 * linked environment and moves the thread to. The host server owns every sandbox: provider keys,
 * route secrets and the sandbox table stay there, and clients see only the records below.
 */

const slug = TrimmedNonEmptyString.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9_-]*$/),
);

/** Which driver makes the machine, such as `"boat"`. One driver file per kind. */
export const SandboxProviderKind = slug.pipe(Schema.brand("SandboxProviderKind"));
export type SandboxProviderKind = typeof SandboxProviderKind.Type;

/** A provider set up in Settings. The first one of a kind uses the kind as its id. */
export const SandboxProviderId = slug.pipe(Schema.brand("SandboxProviderId"));
export type SandboxProviderId = typeof SandboxProviderId.Type;

/**
 * How the host and clients reach `t3 serve` on a sandbox: `ssh` tunnels through the host,
 * `tailscale` joins the user's tailnet, `public` serves a URL that still needs pairing.
 * A slug rather than literals, so a later route does not break older clients' records.
 */
export const SandboxRouteKind = slug.pipe(Schema.brand("SandboxRouteKind"));
export type SandboxRouteKind = typeof SandboxRouteKind.Type;
export const SANDBOX_ROUTE_SSH = SandboxRouteKind.make("ssh");
export const SANDBOX_ROUTE_TAILSCALE = SandboxRouteKind.make("tailscale");
export const SANDBOX_ROUTE_PUBLIC = SandboxRouteKind.make("public");

/** T3's id for a sandbox record, stable across stop, resume and provider retries. */
export const SandboxId = TrimmedNonEmptyString.pipe(Schema.brand("SandboxId"));
export type SandboxId = typeof SandboxId.Type;

/** Label every T3 sandbox carries at its provider, so a restart can find and reconcile them. */
export const SANDBOX_PROVIDER_LABEL = { t3code: "1" } as const;

/** A value for one of a driver's declared options, such as a size or region. */
export const SandboxOptionChoice = Schema.Struct({
  value: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  description: Schema.optionalKey(Schema.String),
});
export type SandboxOptionChoice = typeof SandboxOptionChoice.Type;

/**
 * An option a driver declares as data, so the New sandbox sheet and Settings render it without
 * code per provider. A `select` with `choicesFromProvider` lists choices only the provider
 * account knows (for boat, its environments); the server fills `choices` when it lists providers.
 */
export const SandboxDriverOption = Schema.Struct({
  id: slug,
  label: TrimmedNonEmptyString,
  description: Schema.optionalKey(Schema.String),
  control: Schema.Literals(["select", "text"]),
  choices: Schema.optionalKey(Schema.Array(SandboxOptionChoice)),
  choicesFromProvider: Schema.optionalKey(Schema.Boolean),
  default: Schema.optionalKey(TrimmedNonEmptyString),
  required: Schema.optionalKey(Schema.Boolean),
});
export type SandboxDriverOption = typeof SandboxDriverOption.Type;

/** What a driver can do and asks for, as static data. */
export const SandboxDriverDescriptor = Schema.Struct({
  kind: SandboxProviderKind,
  /** The provider's name, such as "boat.dev". */
  label: TrimmedNonEmptyString,
  /** Options asked for each new sandbox. */
  options: Schema.Array(SandboxDriverOption),
  /** Fields of the provider's own settings beyond its API key, such as an API base URL. */
  settings: Schema.Array(SandboxDriverOption),
  /** Without it an idle sandbox keeps running until its thread is settled or deleted. */
  supportsStopResume: Schema.Boolean,
  /** Routes this driver can carry, most preferred first. */
  routes: Schema.Array(SandboxRouteKind),
});
export type SandboxDriverDescriptor = typeof SandboxDriverDescriptor.Type;

/** A provider set up on this host, as clients see it: never its key. */
export const SandboxProviderSummary = Schema.Struct({
  id: SandboxProviderId,
  label: Schema.String,
  driver: SandboxDriverDescriptor,
  enabled: Schema.Boolean,
  /** Whether its API key is saved. Creating fails until it is. */
  configured: Schema.Boolean,
  /** Why the provider cannot be used now, such as a key it refused, in words. */
  problem: Schema.NullOr(Schema.String),
});
export type SandboxProviderSummary = typeof SandboxProviderSummary.Type;

/**
 * Where a sandbox is in its life. `deleted` records stay briefly so clients see the end, then
 * leave the list.
 */
export const SandboxState = Schema.Literals([
  "provisioning",
  "running",
  "stopping",
  "stopped",
  "resuming",
  "deleting",
  "deleted",
  "failed",
]);
export type SandboxState = typeof SandboxState.Type;

/** The provisioning step a `provisioning` sandbox is on, in the order the host runs them. */
export const SandboxProvisioningStep = Schema.Literals([
  "creating",
  "installing",
  "opening_route",
  "linking",
  "moving_thread",
]);
export type SandboxProvisioningStep = typeof SandboxProvisioningStep.Type;

/**
 * Who can reach the sandbox's server over its route: `host` means only the host, so clients drive
 * its threads through the host; `direct` means clients may connect to `urls` themselves.
 */
export const SandboxReach = Schema.Literals(["host", "direct"]);
export type SandboxReach = typeof SandboxReach.Type;

/** Why a sandbox stopped, so a row can say it. */
export const SandboxStopReason = Schema.Literals(["idle", "settled", "archived", "user"]);
export type SandboxStopReason = typeof SandboxStopReason.Type;

/**
 * What the sandbox's thread is doing, as the host reads it there, for clients that cannot read
 * the thread themselves. `needs_you` means an approval or question is waiting.
 */
export const SandboxThreadActivity = Schema.Literals(["idle", "working", "needs_you"]);
export type SandboxThreadActivity = typeof SandboxThreadActivity.Type;

/** One sandbox the host owns, tied to one thread. */
export const SandboxRecord = Schema.Struct({
  id: SandboxId,
  providerId: SandboxProviderId,
  providerKind: SandboxProviderKind,
  /** The provider's own id, once it made the machine. */
  providerSandboxId: Schema.NullOr(TrimmedNonEmptyString),
  /** The thread the sandbox runs, by its id on the host. */
  threadId: ThreadId,
  /** The same thread's id on the sandbox once it moved there; the move gives it a new one. */
  remoteThreadId: Schema.NullOr(ThreadId),
  projectId: Schema.NullOr(ProjectId),
  /** The sandbox's environment once linked; its threads are read through this id. */
  environmentId: Schema.NullOr(EnvironmentId),
  label: Schema.String,
  route: SandboxRouteKind,
  reach: Schema.NullOr(SandboxReach),
  /** With `direct` reach, where clients connect. Empty otherwise. */
  urls: Schema.Array(TrimmedNonEmptyString),
  /** The driver options it was created with, such as its size. */
  options: Schema.Record(Schema.String, Schema.String),
  state: SandboxState,
  step: Schema.NullOr(SandboxProvisioningStep),
  stopReason: Schema.NullOr(SandboxStopReason),
  /** Null unless the sandbox is running and the host has read its thread. */
  threadActivity: Schema.NullOr(SandboxThreadActivity),
  createdAt: Schema.DateTimeUtc,
  /** When it last started or resumed, for how long it has run. Null while stopped. */
  runningSince: Schema.NullOr(Schema.DateTimeUtc),
  /** When the host will delete it unless its thread reopens, after a settle. */
  deleteAt: Schema.NullOr(Schema.DateTimeUtc),
  /** Why provisioning, a resume or a delete failed, in words. Provider bodies never appear here. */
  lastError: Schema.NullOr(Schema.String),
});
export type SandboxRecord = typeof SandboxRecord.Type;

export const SandboxListResult = Schema.Struct({ sandboxes: Schema.Array(SandboxRecord) });
export type SandboxListResult = typeof SandboxListResult.Type;

export const SandboxProvidersResult = Schema.Struct({
  providers: Schema.Array(SandboxProviderSummary),
  /** The route new sandboxes use. */
  route: SandboxRouteKind,
});
export type SandboxProvidersResult = typeof SandboxProvidersResult.Type;

export const SandboxCreateInput = Schema.Struct({
  /** The thread to move to the new sandbox, with its draft and uncommitted work. */
  threadId: ThreadId,
  providerId: SandboxProviderId,
  /** Values for the driver's declared options; unset ones take their default. */
  options: Schema.Record(Schema.String, Schema.String),
  /** Copy the host's agent sign-ins to the sandbox. */
  forwardAgentSignIns: Schema.Boolean,
});
export type SandboxCreateInput = typeof SandboxCreateInput.Type;

export const SandboxTargetInput = Schema.Struct({ sandboxId: SandboxId });
export type SandboxTargetInput = typeof SandboxTargetInput.Type;

export const SandboxDeleteInput = Schema.Struct({
  sandboxId: SandboxId,
  /** Move the thread back to the host first, so the conversation survives. Defaults to true. */
  moveThreadHome: Schema.optionalKey(Schema.Boolean),
});
export type SandboxDeleteInput = typeof SandboxDeleteInput.Type;

/**
 * Why a sandbox action failed, in words a user can act on. Command output and provider error
 * bodies stay in `cause`, which never reaches clients or logs.
 */
export class SandboxError extends Schema.TaggedError<SandboxError>()("SandboxError", {
  reason: Schema.Literals([
    /** This server has no sandbox support, or it is off. */
    "unavailable",
    "unknown_provider",
    /** The provider has no API key saved, or is off. */
    "not_configured",
    "unknown_sandbox",
    "thread_not_found",
    /** The thread already runs on a sandbox, or is mid-move. */
    "busy",
    /** The driver cannot do this, such as stop without stop support. */
    "unsupported",
    /** The provider refused the key or the request. */
    "rejected",
    /** The provider's limit or the account's quota. */
    "quota",
    /** The provider or the sandbox could not be reached. */
    "unreachable",
    /** A command on the sandbox failed, such as installing T3. */
    "command_failed",
    "route_failed",
    "handoff_failed",
    "storage",
  ]),
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

// Driver and route interfaces: implemented on the host server, never sent over the wire.

/** A machine at a provider, as its driver names it. */
export interface SandboxRef {
  readonly providerSandboxId: string;
}

/** What the driver reports about a machine. `gone` means the provider no longer has it. */
export type SandboxMachineState = "starting" | "ready" | "stopped" | "error" | "gone";

export interface SandboxExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface SandboxCreateRequest {
  readonly name: string;
  readonly labels: Readonly<Record<string, string>>;
  /** Derived from the thread, so a retried create returns the same machine. */
  readonly idempotencyKey: string;
  /** The provider's own backstop: it deletes the machine after this even if T3 never does. */
  readonly ttlSeconds: number;
  /** Values for the driver's declared options. */
  readonly options: Readonly<Record<string, string>>;
}

/** Where to SSH to a sandbox, with the host key to pin. */
export interface SandboxSshAccess {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  /** In `known_hosts` form; the route refuses any other key. */
  readonly hostKey: string;
}

/**
 * One provider. `create`, `exec` and `destroy` are required; `stop`, `resume` and `sshAccess`
 * are optional and match `supportsStopResume` and the routes the descriptor declares.
 */
export interface SandboxDriver {
  readonly kind: SandboxProviderKind;
  create(request: SandboxCreateRequest): Effect.Effect<SandboxRef, SandboxError>;
  get(ref: SandboxRef): Effect.Effect<SandboxMachineState, SandboxError>;
  /** Machines carrying every label, for reconciling after a restart. */
  list(
    labels: Readonly<Record<string, string>>,
  ): Effect.Effect<ReadonlyArray<SandboxRef>, SandboxError>;
  /** Runs `command` through `sh -c` and waits for it. A non-zero exit is a result, not an error. */
  exec(
    ref: SandboxRef,
    command: string,
    options: { readonly timeoutSeconds: number; readonly env?: Readonly<Record<string, string>> },
  ): Effect.Effect<SandboxExecResult, SandboxError>;
  /** Starts `command` in the background and returns once it started. */
  execDetached(
    ref: SandboxRef,
    command: string,
    options: { readonly env?: Readonly<Record<string, string>> },
  ): Effect.Effect<void, SandboxError>;
  stop?(ref: SandboxRef): Effect.Effect<void, SandboxError>;
  resume?(ref: SandboxRef): Effect.Effect<void, SandboxError>;
  /** Registers `publicKey` and says where to connect, for the SSH route. */
  sshAccess?(ref: SandboxRef, publicKey: string): Effect.Effect<SandboxSshAccess, SandboxError>;
  /** Deletes the machine. One already gone counts as deleted. */
  destroy(ref: SandboxRef): Effect.Effect<void, SandboxError>;
}

/** A provider's saved settings with its secrets read, as a driver receives them. */
export interface SandboxDriverConfig {
  readonly apiKey: string;
  /** Values for the descriptor's `settings`. */
  readonly settings: Readonly<Record<string, string>>;
}

/** One driver file exports one of these; the host registers it by `descriptor.kind`. */
export interface SandboxDriverDefinition {
  readonly descriptor: SandboxDriverDescriptor;
  make(config: SandboxDriverConfig): Effect.Effect<SandboxDriver, SandboxError>;
  /** Choices for options marked `choicesFromProvider`, such as boat environments. */
  optionChoices?(
    config: SandboxDriverConfig,
    optionId: string,
  ): Effect.Effect<ReadonlyArray<SandboxOptionChoice>, SandboxError>;
}

/** A route that is open: where the host reaches the sandbox's server, and who else can. */
export interface SandboxRouteConnection {
  /** Addresses the host links the sandbox at, tried in order. */
  readonly urls: ReadonlyArray<string>;
  readonly reach: SandboxReach;
  /** With `direct` reach, where clients connect. */
  readonly clientUrls: ReadonlyArray<string>;
}

/**
 * How the host and clients reach `t3 serve` on a sandbox. Its setup runs through the driver's
 * `exec`, so any route works with any provider that has what the route needs.
 */
export interface SandboxRoute {
  readonly kind: SandboxRouteKind;
  /** Whether this route can carry `driver`, such as SSH needing `sshAccess`. */
  supports(driver: SandboxDriver): boolean;
  /** Prepares the sandbox before `t3 serve` starts, such as joining a tailnet. */
  prepare(driver: SandboxDriver, ref: SandboxRef): Effect.Effect<void, SandboxError>;
  /**
   * Opens the route to the server listening on the sandbox's loopback `port`. It stays open
   * until the scope closes, such as an SSH tunnel the host holds.
   */
  open(
    driver: SandboxDriver,
    ref: SandboxRef,
    port: number,
  ): Effect.Effect<SandboxRouteConnection, SandboxError, Scope.Scope>;
  /** Cleans up what the route left outside the sandbox before it is deleted, such as a tailnet device. */
  release?(driver: SandboxDriver, ref: SandboxRef): Effect.Effect<void, SandboxError>;
}

/** Defaults for the lifecycle settings. */
export const DEFAULT_SANDBOX_IDLE_STOP_MINUTES = 15;
export const DEFAULT_SANDBOX_SETTLED_DELETE_DAYS = 7;
export const SandboxIdleStopMinutes = NonNegativeInt.check(Schema.isLessThanOrEqualTo(24 * 60));
export const SandboxSettledDeleteDays = NonNegativeInt.check(Schema.isLessThanOrEqualTo(365));
