import {
  EnvironmentId,
  isSecretReference,
  ProjectId,
  SANDBOX_PROVIDER_LABEL,
  type SandboxCreateInput,
  type SandboxDeleteInput,
  type SandboxDriver,
  type SandboxDriverDefinition,
  type SandboxDriverDescriptor,
  SandboxError,
  SandboxId,
  type SandboxListResult,
  type SandboxProviderId,
  type SandboxProvidersResult,
  type SandboxProviderSummary,
  SandboxProviderId as SandboxProviderIdSchema,
  SandboxProviderKind,
  type SandboxProvisioningStep,
  type SandboxReach,
  type SandboxRecord,
  type SandboxRef,
  SandboxRouteKind,
  type SandboxRouteConnection,
  type SandboxState,
  type SandboxStopReason,
  type SandboxThreadActivity,
  type SandboxTargetInput,
  type ServerSettings as ServerSettingsValue,
  ThreadId,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadHandoff from "../peer/handoff/ThreadHandoff.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SandboxDrivers from "./SandboxDrivers.ts";

/** Where `t3 serve` listens on every sandbox: its loopback only, reached over the route. */
const SANDBOX_SERVER_PORT = 3773;
/** Where the project is cloned on the sandbox, under the sandbox user's home. */
const SANDBOX_WORK_DIR = "t3-projects";
const SWEEP_INTERVAL = Duration.minutes(1);
/**
 * The provider's own backstop. Boat stops (does not delete) the machine after this, counted from
 * create or the last resume, so it only matters when this host stops sweeping.
 */
const PROVIDER_TTL_SECONDS = 24 * 60 * 60;
/** How long a `deleted` record stays listed, so clients see the end. */
const DELETED_RECORD_RETENTION = Duration.minutes(1);
const INSTALL_TIMEOUT_SECONDS = 600;
const SERVER_START_TIMEOUT = Duration.seconds(90);
const HANDOFF_TIMEOUT = Duration.minutes(15);
const POLL_INTERVAL = Duration.seconds(2);

/**
 * The host's sandboxes: makes a VM for a thread with a provider driver, opens a route to the
 * `t3 serve` it starts there, links it as a linked environment and moves the thread to it. Its
 * life then follows the thread's: it stops when the thread idles, settles or is archived, resumes
 * when the thread needs it, and is deleted with the thread or some days after it settled.
 */
export class SandboxEnvironments extends Context.Service<
  SandboxEnvironments,
  {
    readonly providers: Effect.Effect<SandboxProvidersResult, SandboxError>;
    /** Every sandbox, whole on subscribe and again on each change. */
    readonly subscribe: Stream.Stream<SandboxListResult, SandboxError>;
    /** Returns once the record exists; provisioning goes on in the background. */
    readonly create: (input: SandboxCreateInput) => Effect.Effect<SandboxRecord, SandboxError>;
    readonly stop: (input: SandboxTargetInput) => Effect.Effect<SandboxRecord, SandboxError>;
    readonly resume: (input: SandboxTargetInput) => Effect.Effect<SandboxRecord, SandboxError>;
    readonly delete: (input: SandboxDeleteInput) => Effect.Effect<SandboxRecord, SandboxError>;
    /**
     * Resumes the sandbox that runs `threadId` (the thread here, or its id on the sandbox) when
     * it is stopped, so a message forwarded to it lands. Nothing when no sandbox runs it.
     */
    readonly ensureRunning: (
      threadId: ThreadId,
    ) => Effect.Effect<SandboxRecord | undefined, SandboxError>;
    /** Reconciles with the providers, then follows thread events and sweeps every minute. */
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/sandbox/SandboxEnvironments") {}

interface SandboxRow {
  readonly id: string;
  readonly provider_id: string;
  readonly provider_kind: string;
  readonly provider_sandbox_id: string | null;
  readonly thread_id: string;
  readonly remote_thread_id: string | null;
  readonly project_id: string | null;
  readonly environment_id: string | null;
  readonly label: string;
  readonly route: string;
  readonly reach: string | null;
  readonly urls_json: string;
  readonly options_json: string;
  readonly state: string;
  readonly step: string | null;
  readonly stop_reason: string | null;
  readonly thread_activity: string | null;
  readonly created_at: string;
  readonly running_since: string | null;
  readonly idle_since: string | null;
  readonly delete_at: string | null;
  readonly ended_at: string | null;
  readonly last_error: string | null;
}

/** A record with what only the host keeps: the thread's id on the sandbox and its idle clock. */
interface Sandbox {
  readonly record: SandboxRecord;
  readonly remoteThreadId: ThreadId | null;
  readonly idleSince: DateTime.Utc | null;
  readonly endedAt: DateTime.Utc | null;
}

const utc = (iso: string | null) => (iso === null ? null : DateTime.makeUnsafe(iso));

const fromRow = (row: SandboxRow): Sandbox => ({
  record: {
    id: SandboxId.make(row.id),
    providerId: SandboxProviderIdSchema.make(row.provider_id),
    providerKind: SandboxProviderKind.make(row.provider_kind),
    providerSandboxId: row.provider_sandbox_id,
    threadId: ThreadId.make(row.thread_id),
    projectId: row.project_id === null ? null : ProjectId.make(row.project_id),
    environmentId: row.environment_id === null ? null : EnvironmentId.make(row.environment_id),
    label: row.label,
    route: SandboxRouteKind.make(row.route),
    reach: row.reach as SandboxReach | null,
    urls: decodeUrls(row.urls_json),
    options: decodeOptions(row.options_json),
    state: row.state as SandboxState,
    step: row.step as SandboxProvisioningStep | null,
    stopReason: row.stop_reason as SandboxStopReason | null,
    // Only a running sandbox's last read means anything.
    threadActivity:
      row.state === "running" ? (row.thread_activity as SandboxThreadActivity | null) : null,
    createdAt: DateTime.makeUnsafe(row.created_at),
    runningSince: utc(row.running_since),
    deleteAt: utc(row.delete_at),
    lastError: row.last_error,
    remoteThreadId: row.remote_thread_id === null ? null : ThreadId.make(row.remote_thread_id),
  },
  remoteThreadId: row.remote_thread_id === null ? null : ThreadId.make(row.remote_thread_id),
  idleSince: utc(row.idle_since),
  endedAt: utc(row.ended_at),
});

const UrlsJson = Schema.fromJsonString(Schema.Array(Schema.String));
const encodeUrls = Schema.encodeSync(UrlsJson);
const decodeUrls = Schema.decodeSync(UrlsJson);
const OptionsJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
const encodeOptions = Schema.encodeSync(OptionsJson);
const decodeOptions = Schema.decodeSync(OptionsJson);

const failure = (reason: SandboxError["reason"], message: string, cause?: unknown) =>
  new SandboxError({ reason, message, ...(cause === undefined ? {} : { cause }) });

const failStorage = (cause: unknown) =>
  Effect.logWarning("Sandbox storage failed", cause).pipe(
    Effect.andThen(
      Effect.fail(
        failure(
          "storage",
          "Sandboxes could not be read or saved here. The server log has details.",
          cause,
        ),
      ),
    ),
  );

/** A word for the shell, quoted for `sh -c`. */
const shellWord = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;

/** An https URL the sandbox can clone without this machine's SSH keys. */
const cloneUrl = (remoteUrl: string) => {
  const scpLike = /^(?:[^@/]+@)?([^:/]+):(?!\/)(.+)$/.exec(remoteUrl);
  if (scpLike !== null) return `https://${scpLike[1]}/${scpLike[2]}`;
  const parsed = URL.parse(remoteUrl);
  if (parsed === null) return undefined;
  if (parsed.protocol === "ssh:" || parsed.protocol === "git+ssh:") {
    return `https://${parsed.hostname}${parsed.pathname}`;
  }
  return parsed.protocol === "https:" || parsed.protocol === "http:" ? remoteUrl : undefined;
};

/** Whether a thread on the sandbox has nothing going on: no run, request or background work. */
const ACTIVE_RUN_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);

const STATES_WITH_MACHINE: ReadonlySet<SandboxState> = new Set([
  "provisioning",
  "running",
  "stopping",
  "stopped",
  "resuming",
  "deleting",
]);

type RowPatch = Partial<Omit<SandboxRow, "id">>;

const providerConfig = (settings: ServerSettingsValue, providerId: SandboxProviderId) =>
  Object.hasOwn(settings.sandboxProviders, providerId)
    ? settings.sandboxProviders[providerId]
    : undefined;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const secrets = yield* SecretResolver.SecretResolver;
  const drivers = yield* SandboxDrivers.SandboxDrivers;
  const routes = yield* SandboxDrivers.SandboxRoutes;
  const links = yield* PeerLinks.PeerLinks;
  const handoff = yield* ThreadHandoff.ThreadHandoff;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projects = yield* ProjectService.ProjectService;
  const repositoryIdentities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const random = yield* SecureRandom.SecureRandom;
  const hostId = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );
  /** Provisioning and transitions run here, one per sandbox, outliving the call that began them. */
  const work = yield* FiberMap.make<SandboxId>();
  const locks = new Map<SandboxId, Semaphore.Semaphore>();
  const openRoutes = new Map<SandboxId, Scope.Closeable>();

  const readAll = sql<SandboxRow>`SELECT * FROM sandboxes ORDER BY created_at`.pipe(
    Effect.map((rows) => rows.map(fromRow)),
    Effect.catch(failStorage),
  );
  const listed = yield* SubscriptionRef.make<ReadonlyArray<Sandbox>>(
    yield* readAll.pipe(Effect.orElseSucceed(() => [])),
  );
  const publish = readAll.pipe(
    Effect.flatMap((all) => SubscriptionRef.set(listed, all)),
    Effect.ignore,
  );

  const find = (id: SandboxId) =>
    sql<SandboxRow>`SELECT * FROM sandboxes WHERE id = ${id}`.pipe(
      Effect.map((rows) => (rows[0] === undefined ? undefined : fromRow(rows[0]))),
      Effect.catch(failStorage),
    );
  const load = (id: SandboxId) =>
    find(id).pipe(
      Effect.filterOrFail(
        (sandbox): sandbox is Sandbox => sandbox !== undefined,
        () => failure("unknown_sandbox", "That sandbox is not on this server."),
      ),
    );
  const save = Effect.fn("SandboxEnvironments.save")(function* (id: SandboxId, patch: RowPatch) {
    yield* sql`UPDATE sandboxes SET ${sql.update(patch)} WHERE id = ${id}`.pipe(
      Effect.catch(failStorage),
    );
    yield* publish;
    return yield* load(id);
  });
  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const withLock = <A, E, R>(id: SandboxId, effect: Effect.Effect<A, E, R>) => {
    let lock = locks.get(id);
    if (lock === undefined) {
      lock = Semaphore.makeUnsafe(1);
      locks.set(id, lock);
    }
    return lock.withPermit(effect);
  };

  const readSettings = serverSettings.getSettings.pipe(
    Effect.mapError((cause) =>
      failure("storage", "This server's settings could not be read.", cause),
    ),
  );

  const resolveConfig = Effect.fn("SandboxEnvironments.resolveConfig")(function* (
    providerId: SandboxProviderId,
  ) {
    const config = providerConfig(yield* readSettings, providerId);
    if (config === undefined) {
      return yield* failure("unknown_provider", "That sandbox provider is not set up here.");
    }
    const definition = drivers.get(config.driver);
    if (definition === undefined) {
      return yield* failure(
        "unknown_provider",
        `This version of T3 Code has no driver for ${config.driver} sandboxes.`,
      );
    }
    const label = config.label ?? definition.descriptor.label;
    if (!config.enabled) {
      return yield* failure("not_configured", `${label} is off. Turn it on in Settings.`);
    }
    const apiKey = yield* requireSettingsSecret(secrets, config.apiKey).pipe(
      Effect.mapError((cause) => failure("not_configured", cause.message, cause)),
    );
    if (apiKey.trim() === "") {
      return yield* failure("not_configured", `Add a ${label} API key in Settings first.`);
    }
    return { definition, label, config: { apiKey, settings: config.settings } };
  });

  const driverFor = Effect.fn("SandboxEnvironments.driverFor")(function* (
    providerId: SandboxProviderId,
  ) {
    const { definition, config, label } = yield* resolveConfig(providerId);
    return { driver: yield* definition.make(config), label };
  });

  const refOf = (sandbox: Sandbox): SandboxRef | undefined =>
    sandbox.record.providerSandboxId === null
      ? undefined
      : { providerSandboxId: sandbox.record.providerSandboxId };

  /** This host acting as an outside agent through the sandbox's link, never as a thread. */
  const agentScope = (id: SandboxId): McpInvocationContext.McpInvocationScope => ({
    environmentId: hostId,
    requestNamespace: `sandbox:${id}`,
    thread: undefined,
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 0,
  });

  // Steps run on the sandbox, through the driver.

  const runChecked = Effect.fn("SandboxEnvironments.runChecked")(function* (
    driver: SandboxDriver,
    ref: SandboxRef,
    command: string,
    timeoutSeconds: number,
    message: string,
  ) {
    const result = yield* driver.exec(ref, command, { timeoutSeconds });
    if (result.exitCode !== 0) {
      return yield* failure("command_failed", message, {
        exitCode: result.exitCode,
        stderr: result.stderr,
      });
    }
    return result.stdout;
  });

  const install = (driver: SandboxDriver, ref: SandboxRef) =>
    driver
      .exec(
        ref,
        [
          `command -v npm >/dev/null 2>&1 || exit 127`,
          `npm install -g --no-fund --no-audit --loglevel=error ${shellWord(`t3@${packageJson.version}`)} || exit 1`,
          `mkdir -p "$HOME/.t3/userdata"`,
          // Its threads arrive over a link, and the thread goes home over one.
          `[ -f "$HOME/.t3/userdata/settings.json" ] || printf '%s' '{"linkedEnvironmentsEnabled":true}' > "$HOME/.t3/userdata/settings.json"`,
        ].join("\n"),
        { timeoutSeconds: INSTALL_TIMEOUT_SECONDS },
      )
      .pipe(
        Effect.flatMap((result) =>
          result.exitCode === 0
            ? Effect.void
            : Effect.fail(
                failure(
                  "command_failed",
                  result.exitCode === 127
                    ? "The sandbox has no Node.js and npm to install T3 Code with."
                    : `Installing T3 Code ${packageJson.version} on the sandbox failed.`,
                  { exitCode: result.exitCode, stderr: result.stderr },
                ),
              ),
        ),
      );

  const serverAnswers = (driver: SandboxDriver, ref: SandboxRef) =>
    driver
      .exec(
        ref,
        `node -e 'fetch("http://127.0.0.1:${SANDBOX_SERVER_PORT}/.well-known/t3/environment").then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))'`,
        { timeoutSeconds: 20 },
      )
      .pipe(Effect.map((result) => result.exitCode === 0));

  /** Starts `t3 serve` on the sandbox's loopback unless it already answers, as after a resume. */
  const ensureServer = Effect.fn("SandboxEnvironments.ensureServer")(function* (
    driver: SandboxDriver,
    ref: SandboxRef,
  ) {
    if (yield* serverAnswers(driver, ref)) return;
    yield* driver.execDetached(
      ref,
      `exec t3 serve --host 127.0.0.1 --port ${SANDBOX_SERVER_PORT} >>"$HOME/.t3/serve.log" 2>&1`,
      {},
    );
    yield* Effect.gen(function* () {
      while (!(yield* serverAnswers(driver, ref))) yield* Effect.sleep(POLL_INTERVAL);
    }).pipe(
      Effect.timeoutOrElse({
        duration: SERVER_START_TIMEOUT,
        orElse: () =>
          Effect.fail(failure("command_failed", "T3 Code did not start on the sandbox.")),
      }),
    );
  });

  const closeRoute = (id: SandboxId) =>
    Effect.suspend(() => {
      const scope = openRoutes.get(id);
      openRoutes.delete(id);
      return scope === undefined ? Effect.void : Scope.close(scope, Exit.void);
    });

  /** Opens the route and keeps it open until the sandbox stops or this server does. */
  const openRoute = Effect.fn("SandboxEnvironments.openRoute")(function* (
    id: SandboxId,
    routeKind: SandboxRouteKind,
    driver: SandboxDriver,
    ref: SandboxRef,
  ) {
    const route = routes.get(routeKind);
    if (route === undefined || !route.supports(driver)) {
      return yield* failure(
        "route_failed",
        route === undefined
          ? `This server cannot reach sandboxes over ${routeKind} yet.`
          : `This provider cannot carry the ${routeKind} route.`,
      );
    }
    yield* closeRoute(id);
    const scope = yield* Scope.make();
    const connection = yield* route.open(driver, ref, SANDBOX_SERVER_PORT).pipe(
      Effect.provideService(Scope.Scope, scope),
      Effect.tapError(() => Scope.close(scope, Exit.void)),
    );
    if (connection.urls.length === 0) {
      yield* Scope.close(scope, Exit.void);
      return yield* failure("route_failed", "The route to the sandbox gave no address.");
    }
    openRoutes.set(id, scope);
    return connection;
  });

  const pairingCode = Effect.fn("SandboxEnvironments.pairingCode")(function* (
    driver: SandboxDriver,
    ref: SandboxRef,
  ) {
    const stdout = yield* runChecked(
      driver,
      ref,
      "t3 pair --ttl 10m",
      60,
      "The sandbox's T3 Code did not give a pairing code.",
    );
    const code = /^Token:\s*(\S+)/m.exec(stdout)?.[1];
    if (code === undefined) {
      return yield* failure("command_failed", "The sandbox's T3 Code did not give a pairing code.");
    }
    return code;
  });

  /** Links the sandbox at the route's addresses, unless its link already uses exactly them. */
  const linkSandbox = Effect.fn("SandboxEnvironments.linkSandbox")(function* (
    sandbox: Sandbox,
    connection: SandboxRouteConnection,
    driver: SandboxDriver,
    ref: SandboxRef,
  ) {
    const current =
      sandbox.record.environmentId === null
        ? undefined
        : yield* links.get(sandbox.record.environmentId).pipe(
            Effect.map(Option.getOrUndefined),
            Effect.orElseSucceed(() => undefined),
          );
    if (
      current !== undefined &&
      current.urls.length === connection.urls.length &&
      current.urls.every((url, index) => url === connection.urls[index])
    ) {
      return current.environmentId;
    }
    // A reopened route can listen on a new port, and a link refuses a second address.
    if (current !== undefined) yield* links.unlink(current.environmentId).pipe(Effect.ignore);
    const code = yield* pairingCode(driver, ref);
    const [url, ...alternateUrls] = connection.urls;
    const link = yield* links
      .link({
        url: url!,
        alternateUrls,
        pairingCode: code,
        access: "full-access",
        // No expected environment id: with one, a loopback tunnel address reads as this machine.
        expectedLabel: sandbox.record.label,
      })
      .pipe(
        Effect.mapError((cause) =>
          failure("route_failed", `The sandbox could not be linked. ${cause.message}`, cause),
        ),
      );
    return link.environmentId;
  });

  /** Clones the thread's repository on the sandbox and adds it as a project there. */
  const prepareProject = Effect.fn("SandboxEnvironments.prepareProject")(function* (
    driver: SandboxDriver,
    ref: SandboxRef,
    projectId: ProjectId,
  ) {
    const project = yield* projects.getById(projectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    const identity =
      project === undefined ? null : yield* repositoryIdentities.resolve(project.workspaceRoot);
    const url = identity === null ? undefined : cloneUrl(identity.locator.remoteUrl);
    if (identity === null || url === undefined) {
      return yield* failure(
        "command_failed",
        "This thread's project has no git remote the sandbox can clone. Push it to a remote first.",
      );
    }
    const name =
      (identity.name ?? identity.canonicalKey.split("/").at(-1) ?? "project").replace(
        /[^A-Za-z0-9._-]+/g,
        "-",
      ) || "project";
    const dir = `"$HOME"/${SANDBOX_WORK_DIR}/${shellWord(name)}`;
    yield* runChecked(
      driver,
      ref,
      `[ -d ${dir}/.git ] || { mkdir -p "$HOME/${SANDBOX_WORK_DIR}" && GIT_TERMINAL_PROMPT=0 git clone --quiet ${shellWord(url)} ${dir}; }`,
      INSTALL_TIMEOUT_SECONDS,
      "The sandbox could not clone this project. For a private repository, pick a boat environment that can read it.",
    );
    // Adding a folder that is already a project fails; the move then finds that project.
    yield* driver.exec(ref, `t3 project add ${dir} >/dev/null 2>&1 || true`, {
      timeoutSeconds: 60,
    });
  });

  /** Moves the thread to the sandbox and returns its id there. */
  const moveThread = Effect.fn("SandboxEnvironments.moveThread")(function* (
    threadId: ThreadId,
    environmentId: EnvironmentId,
  ) {
    yield* handoff
      .start({ threadId, environmentId })
      .pipe(Effect.mapError((cause) => failure("handoff_failed", cause.message, cause)));
    return yield* Effect.gen(function* () {
      while (true) {
        const thread = yield* projections
          .getThread(threadId)
          .pipe(
            Effect.mapError((cause) =>
              failure("thread_not_found", "The thread is no longer here.", cause),
            ),
          );
        const moved = thread.handoff;
        if (moved?.state === "departed") return moved.threadId;
        if (moved === undefined || moved.state === "failed") {
          return yield* failure(
            "handoff_failed",
            moved?.state === "failed"
              ? `The thread could not move to the sandbox. ${moved.lastError}`
              : "The move to the sandbox was cancelled.",
          );
        }
        yield* Effect.sleep(POLL_INTERVAL);
      }
    }).pipe(
      Effect.timeoutOrElse({
        duration: HANDOFF_TIMEOUT,
        orElse: () =>
          Effect.fail(
            failure("handoff_failed", "The thread took too long to move to the sandbox."),
          ),
      }),
    );
  });

  // Background work: each runs in `work` under the sandbox's id and records how it ended.

  /** Undoes a provisioning that failed: nothing it made keeps billing or stays linked. */
  const cleanUp = Effect.fn("SandboxEnvironments.cleanUp")(function* (sandbox: Sandbox) {
    yield* closeRoute(sandbox.record.id);
    if (sandbox.record.environmentId !== null) {
      yield* links.unlink(sandbox.record.environmentId).pipe(Effect.ignore({ log: true }));
    }
    const ref = refOf(sandbox);
    if (ref !== undefined) {
      yield* driverFor(sandbox.record.providerId).pipe(
        Effect.flatMap(({ driver }) => driver.destroy(ref)),
        Effect.ignore({ log: true }),
      );
    }
  });

  const failProvisioning = Effect.fn("SandboxEnvironments.failProvisioning")(function* (
    id: SandboxId,
    error: SandboxError,
  ) {
    const sandbox = yield* load(id);
    yield* cleanUp(sandbox);
    yield* save(id, {
      state: "failed",
      step: null,
      running_since: null,
      environment_id: null,
      ended_at: yield* nowIso,
      last_error: error.message,
    });
  });

  /** Untyped failures still end the sandbox cleanly; their details stay in the log. */
  const settleFailure = (
    id: SandboxId,
    effect: Effect.Effect<unknown, SandboxError>,
    onFailure: (error: SandboxError) => Effect.Effect<unknown, SandboxError>,
  ) =>
    effect.pipe(
      Effect.catchDefect((defect) =>
        Effect.logError("Sandbox work failed", defect).pipe(
          Effect.andThen(
            Effect.fail(
              failure("unreachable", "Something went wrong. The server log has details."),
            ),
          ),
        ),
      ),
      Effect.catch((error) => onFailure(error)),
      Effect.catch((error) => Effect.logWarning("Sandbox state could not be saved", { id, error })),
      Effect.asVoid,
    );

  const provision = (id: SandboxId) =>
    settleFailure(
      id,
      Effect.gen(function* () {
        const sandbox = yield* load(id);
        const { driver } = yield* driverFor(sandbox.record.providerId);
        const thread = yield* projections
          .getThread(sandbox.record.threadId)
          .pipe(
            Effect.mapError((cause) => failure("thread_not_found", "The thread is gone.", cause)),
          );
        const route = routes.get(sandbox.record.route);
        if (route === undefined || !route.supports(driver)) {
          return yield* failure(
            "route_failed",
            `This server cannot reach sandboxes over ${sandbox.record.route} yet.`,
          );
        }
        const ref = yield* driver.create({
          name: `T3 · ${sandbox.record.label}`,
          labels: { ...SANDBOX_PROVIDER_LABEL, t3host: hostId, t3sandbox: id },
          idempotencyKey: `t3code-${id}`,
          ttlSeconds: PROVIDER_TTL_SECONDS,
          options: sandbox.record.options,
        });
        yield* save(id, { provider_sandbox_id: ref.providerSandboxId, step: "installing" });
        yield* install(driver, ref);
        yield* route.prepare(driver, ref);
        yield* ensureServer(driver, ref);
        const routed = yield* save(id, { step: "opening_route" });
        const connection = yield* openRoute(id, routed.record.route, driver, ref);
        const linking = yield* save(id, {
          step: "linking",
          reach: connection.reach,
          urls_json: encodeUrls(connection.reach === "direct" ? connection.clientUrls : []),
        });
        const environmentId = yield* linkSandbox(linking, connection, driver, ref);
        yield* save(id, { environment_id: environmentId, step: "moving_thread" });
        yield* prepareProject(driver, ref, thread.projectId);
        const remoteThreadId = yield* moveThread(thread.id, environmentId);
        const now = yield* nowIso;
        yield* save(id, {
          state: "running",
          step: null,
          remote_thread_id: remoteThreadId,
          running_since: now,
          idle_since: null,
          last_error: null,
        });
      }).pipe(Effect.withSpan("SandboxEnvironments.provision")),
      (error) => failProvisioning(id, error),
    );

  const runStop = (id: SandboxId, reason: SandboxStopReason) =>
    settleFailure(
      id,
      Effect.gen(function* () {
        const sandbox = yield* load(id);
        const { driver } = yield* driverFor(sandbox.record.providerId);
        const ref = refOf(sandbox);
        yield* closeRoute(id);
        if (ref !== undefined && driver.stop !== undefined) yield* driver.stop(ref);
        yield* save(id, {
          state: "stopped",
          running_since: null,
          idle_since: null,
          stop_reason: reason,
          last_error: null,
        });
      }).pipe(Effect.withSpan("SandboxEnvironments.runStop")),
      // The machine still runs; the sweep opens its route again.
      (error) => save(id, { state: "running", last_error: error.message }),
    );

  /** Starts the stopped machine and its server, opens the route and links it there again. */
  const bringUp = Effect.fn("SandboxEnvironments.bringUp")(function* (
    sandbox: Sandbox,
    resumeMachine: boolean,
  ) {
    const { driver } = yield* driverFor(sandbox.record.providerId);
    const ref = refOf(sandbox);
    if (ref === undefined) return yield* failure("unreachable", "The sandbox has no machine.");
    if (resumeMachine) {
      if (driver.resume === undefined) {
        return yield* failure("unsupported", "This provider cannot resume sandboxes.");
      }
      yield* driver.resume(ref);
    }
    yield* ensureServer(driver, ref);
    const connection = yield* openRoute(sandbox.record.id, sandbox.record.route, driver, ref);
    const environmentId = yield* linkSandbox(sandbox, connection, driver, ref);
    return { connection, environmentId };
  });

  const runResume = (id: SandboxId) =>
    settleFailure(
      id,
      Effect.gen(function* () {
        const sandbox = yield* load(id);
        const { connection, environmentId } = yield* bringUp(sandbox, true);
        yield* save(id, {
          state: "running",
          environment_id: environmentId,
          reach: connection.reach,
          urls_json: encodeUrls(connection.reach === "direct" ? connection.clientUrls : []),
          running_since: yield* nowIso,
          idle_since: null,
          stop_reason: null,
          last_error: null,
        });
      }).pipe(Effect.withSpan("SandboxEnvironments.runResume")),
      (error) =>
        closeRoute(id).pipe(
          Effect.andThen(save(id, { state: "stopped", last_error: error.message })),
        ),
    );

  const runDelete = (id: SandboxId) =>
    settleFailure(
      id,
      Effect.gen(function* () {
        const sandbox = yield* load(id);
        yield* closeRoute(id);
        if (sandbox.record.environmentId !== null) {
          yield* links.unlink(sandbox.record.environmentId).pipe(Effect.ignore({ log: true }));
        }
        const ref = refOf(sandbox);
        if (ref !== undefined) {
          const { driver } = yield* driverFor(sandbox.record.providerId);
          const route = routes.get(sandbox.record.route);
          if (route?.release !== undefined) {
            yield* route.release(driver, ref).pipe(Effect.ignore({ log: true }));
          }
          yield* driver.destroy(ref);
        }
        yield* save(id, {
          state: "deleted",
          step: null,
          running_since: null,
          idle_since: null,
          ended_at: yield* nowIso,
          last_error: null,
        });
      }).pipe(Effect.withSpan("SandboxEnvironments.runDelete")),
      // Stays `deleting`; the sweep tries again.
      (error) => save(id, { last_error: error.message }),
    );

  const fork = (id: SandboxId, effect: Effect.Effect<void>) => FiberMap.run(work, id, effect);

  // Transitions: each checks and records the new state under the sandbox's lock, then forks its
  // work. The `*Locked` forms are for callers that already hold the lock.

  const stopLocked = Effect.fn("SandboxEnvironments.stopLocked")(function* (
    sandbox: Sandbox,
    reason: SandboxStopReason,
  ) {
    const { state } = sandbox.record;
    if (state === "stopped" || state === "stopping") return sandbox;
    if (state !== "running") {
      return yield* failure("busy", `The sandbox is ${state}, so it cannot stop now.`);
    }
    const { driver, label } = yield* driverFor(sandbox.record.providerId);
    if (driver.stop === undefined) {
      return yield* failure(
        "unsupported",
        `${label} cannot stop sandboxes. This one runs until its thread is settled or deleted.`,
      );
    }
    const stopping = yield* save(sandbox.record.id, { state: "stopping", stop_reason: reason });
    yield* fork(sandbox.record.id, runStop(sandbox.record.id, reason));
    return stopping;
  });

  const resumeLocked = Effect.fn("SandboxEnvironments.resumeLocked")(function* (sandbox: Sandbox) {
    const { state } = sandbox.record;
    if (state === "running" || state === "resuming") return sandbox;
    if (state !== "stopped") {
      return yield* failure("busy", `The sandbox is ${state}, so it cannot resume now.`);
    }
    const resuming = yield* save(sandbox.record.id, { state: "resuming", last_error: null });
    yield* fork(sandbox.record.id, runResume(sandbox.record.id));
    return resuming;
  });

  const deleteLocked = Effect.fn("SandboxEnvironments.deleteLocked")(function* (sandbox: Sandbox) {
    const { id, state } = sandbox.record;
    if (state === "deleted" || state === "deleting") return sandbox;
    if (state === "failed") {
      return yield* save(id, { state: "deleted", ended_at: yield* nowIso });
    }
    if (sandbox.remoteThreadId !== null) {
      // Moving home needs a path from the sandbox back to this host, which no route gives yet.
      // Clients warn before a delete and while a settled sandbox counts down to one.
      yield* Effect.logWarning(
        "Deleting a sandbox without moving its thread home; work done there is lost",
        { id, threadId: sandbox.record.threadId },
      );
    }
    // A provisioning in flight stops where it is; deleting cleans up what it made.
    yield* FiberMap.remove(work, id);
    const deleting = yield* save(id, { state: "deleting", step: null });
    yield* fork(id, runDelete(id));
    return deleting;
  });

  const locked = <A>(
    id: SandboxId,
    transition: (sandbox: Sandbox) => Effect.Effect<A, SandboxError>,
  ) => withLock(id, load(id).pipe(Effect.flatMap(transition)));

  // The sweep: what events cannot tell this host, read from the provider and the sandbox.

  const markGone = (sandbox: Sandbox) =>
    closeRoute(sandbox.record.id).pipe(
      Effect.andThen(nowIso),
      Effect.flatMap((now) =>
        save(sandbox.record.id, {
          state: "deleted",
          step: null,
          running_since: null,
          ended_at: now,
          last_error: "The provider no longer has this sandbox.",
        }),
      ),
    );

  /** The thread as it is on the sandbox, or `deleted` when the sandbox no longer has it. */
  const readRemoteThread = (sandbox: Sandbox) =>
    sandbox.record.environmentId === null || sandbox.remoteThreadId === null
      ? Effect.undefined
      : forwarding
          .readThread(agentScope(sandbox.record.id), sandbox.record.environmentId, {
            threadId: sandbox.remoteThreadId,
            limit: 1,
            runLimit: 1,
          })
          .pipe(
            Effect.map((read) => read.thread),
            Effect.catch((error) =>
              error.code === "thread_not_found"
                ? Effect.succeed("deleted" as const)
                : Effect.logDebug("Sandbox thread unreadable", { code: error.code }).pipe(
                    Effect.as(undefined),
                  ),
            ),
          );

  const sweepRunning = Effect.fn("SandboxEnvironments.sweepRunning")(function* (
    sandbox: Sandbox,
    settings: ServerSettingsValue,
  ) {
    const id = sandbox.record.id;
    const ref = refOf(sandbox);
    const { driver } = yield* driverFor(sandbox.record.providerId);
    const machine = ref === undefined ? "gone" : yield* driver.get(ref);
    if (machine === "gone") return yield* markGone(sandbox);
    if (machine === "stopped") {
      yield* closeRoute(id);
      return yield* save(id, { state: "stopped", running_since: null, idle_since: null });
    }
    if (!openRoutes.has(id)) {
      // After a restart, or a stop that failed: the route closed while the machine ran on.
      const up = yield* bringUp(sandbox, false).pipe(Effect.result);
      if (up._tag === "Failure") return yield* save(id, { last_error: up.failure.message });
      yield* save(id, { environment_id: up.success.environmentId, last_error: null });
    }
    const thread = yield* readRemoteThread(sandbox);
    if (thread === "deleted") return yield* deleteLocked(sandbox);
    if (thread === undefined) return sandbox;
    const now = yield* DateTime.now;
    if (thread.settled) {
      const settledAt = thread.settledAt === null ? now : DateTime.makeUnsafe(thread.settledAt);
      const deleteAt = DateTime.add(settledAt, { days: settings.sandboxes.settledDeleteDays });
      // Already counting down: someone resumed it after the settle, so leave it running.
      if (sandbox.record.deleteAt !== null) return sandbox;
      const marked = yield* save(id, { delete_at: DateTime.formatIso(deleteAt) });
      return yield* stopOrKeep(marked, "settled");
    }
    if (sandbox.record.deleteAt !== null) yield* save(id, { delete_at: null });
    if (thread.archived) return yield* stopOrKeep(sandbox, "archived");
    const busy =
      ACTIVE_RUN_STATUSES.has(thread.status) ||
      thread.pendingRequestCount > 0 ||
      (thread.pendingBackgroundTasks?.length ?? 0) > 0 ||
      thread.blockedOnThreadWait === true;
    const activity: SandboxThreadActivity =
      thread.pendingRequestCount > 0 ? "needs_you" : busy ? "working" : "idle";
    if (activity !== sandbox.record.threadActivity) {
      sandbox = yield* save(id, { thread_activity: activity });
    }
    if (busy) {
      return sandbox.idleSince === null ? sandbox : yield* save(id, { idle_since: null });
    }
    if (sandbox.idleSince === null) return yield* save(id, { idle_since: DateTime.formatIso(now) });
    const idleMinutes = settings.sandboxes.idleStopMinutes;
    const idleFor = DateTime.toEpochMillis(now) - DateTime.toEpochMillis(sandbox.idleSince);
    if (idleMinutes > 0 && idleFor >= Duration.toMillis(Duration.minutes(idleMinutes))) {
      return yield* stopOrKeep(sandbox, "idle");
    }
    return sandbox;
  });

  /** Stops for the lifecycle, where a provider without stop just keeps the sandbox running. */
  const stopOrKeep = (sandbox: Sandbox, reason: SandboxStopReason) =>
    stopLocked(sandbox, reason).pipe(
      Effect.catchIf(
        (error) => error.reason === "unsupported",
        () => Effect.succeed(sandbox),
      ),
    );

  const sweepStopped = Effect.fn("SandboxEnvironments.sweepStopped")(function* (sandbox: Sandbox) {
    const ref = refOf(sandbox);
    const { driver } = yield* driverFor(sandbox.record.providerId);
    if (ref === undefined || (yield* driver.get(ref)) === "gone") return yield* markGone(sandbox);
    const { deleteAt } = sandbox.record;
    if (deleteAt === null || DateTime.isGreaterThan(deleteAt, yield* DateTime.now)) return sandbox;
    return yield* deleteLocked(sandbox);
  });

  const sweepOne = Effect.fn("SandboxEnvironments.sweepOne")(
    function* (sandbox: Sandbox, settings: ServerSettingsValue) {
      const id = sandbox.record.id;
      if (yield* FiberMap.has(work, id)) return;
      // Re-read under the lock: an RPC may have moved it on since the listing.
      const current = yield* find(id);
      if (current === undefined) return;
      switch (current.record.state) {
        case "provisioning":
          return yield* failProvisioning(
            id,
            failure("unreachable", "T3 Code restarted while this sandbox was being set up."),
          );
        case "stopping":
          return yield* fork(id, runStop(id, current.record.stopReason ?? "user"));
        case "resuming":
          return yield* fork(id, runResume(id));
        case "deleting":
          return yield* fork(id, runDelete(id));
        case "running":
          return yield* sweepRunning(current, settings);
        case "stopped":
          return yield* sweepStopped(current);
        case "deleted": {
          const ended = current.endedAt ?? current.record.createdAt;
          const expires = DateTime.addDuration(ended, DELETED_RECORD_RETENTION);
          if (DateTime.isLessThan(expires, yield* DateTime.now)) {
            yield* sql`DELETE FROM sandboxes WHERE id = ${id}`.pipe(Effect.catch(failStorage));
            locks.delete(id);
            yield* publish;
          }
          return;
        }
        case "failed":
          return;
      }
    },
    (effect, sandbox) =>
      withLock(sandbox.record.id, effect).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Sandbox sweep skipped a sandbox", {
            id: sandbox.record.id,
            reason: error.reason,
          }),
        ),
      ),
  );

  const sweep = Effect.gen(function* () {
    const settings = yield* readSettings;
    const all = yield* readAll;
    yield* Effect.forEach(all, (sandbox) => sweepOne(sandbox, settings), {
      concurrency: 4,
      discard: true,
    });
  }).pipe(
    Effect.withSpan("SandboxEnvironments.sweep"),
    Effect.catch((error) => Effect.logWarning("Sandbox sweep failed", { reason: error.reason })),
  );

  /** Deletes machines this host made that no record owns, such as a create a restart cut short. */
  const reconcile = Effect.gen(function* () {
    const settings = yield* readSettings;
    const owned = new Set(
      (yield* readAll).flatMap((sandbox) =>
        STATES_WITH_MACHINE.has(sandbox.record.state) && sandbox.record.providerSandboxId !== null
          ? [sandbox.record.providerSandboxId]
          : [],
      ),
    );
    for (const providerId of Object.keys(settings.sandboxProviders)) {
      yield* driverFor(SandboxProviderIdSchema.make(providerId)).pipe(
        Effect.flatMap(({ driver }) =>
          driver.list({ ...SANDBOX_PROVIDER_LABEL, t3host: hostId }).pipe(
            Effect.flatMap((refs) =>
              Effect.forEach(
                refs.filter((ref) => !owned.has(ref.providerSandboxId)),
                (ref) =>
                  Effect.logInfo("Deleting a sandbox no record owns", {
                    providerId,
                    providerSandboxId: ref.providerSandboxId,
                  }).pipe(Effect.andThen(driver.destroy(ref))),
                { discard: true },
              ),
            ),
          ),
        ),
        Effect.catch((error) =>
          Effect.logWarning("Sandbox reconcile skipped a provider", {
            providerId,
            reason: error.reason,
          }),
        ),
      );
    }
  }).pipe(
    Effect.withSpan("SandboxEnvironments.reconcile"),
    Effect.catch((error) =>
      Effect.logWarning("Sandbox reconcile failed", { reason: error.reason }),
    ),
  );

  // The service's methods.

  const summarize = Effect.fn("SandboxEnvironments.summarize")(function* (
    providerId: SandboxProviderId,
    config: ServerSettingsValue["sandboxProviders"][SandboxProviderId],
  ) {
    const definition = drivers.get(config.driver);
    const configured = isSecretReference(config.apiKey) || config.apiKey.trim() !== "";
    if (definition === undefined) {
      return {
        id: providerId,
        label: config.label ?? config.driver,
        driver: {
          kind: config.driver,
          label: config.driver,
          options: [],
          settings: [],
          supportsStopResume: false,
          routes: [],
        } satisfies SandboxDriverDescriptor,
        enabled: config.enabled,
        configured,
        problem: `This version of T3 Code has no driver for ${config.driver} sandboxes.`,
      } satisfies SandboxProviderSummary;
    }
    let problem: string | null = null;
    const options = yield* Effect.forEach(definition.descriptor.options, (option) =>
      option.choicesFromProvider !== true || !configured || !config.enabled
        ? Effect.succeed(option)
        : resolveConfig(providerId).pipe(
            Effect.flatMap(({ config: resolved }) =>
              definition.optionChoices === undefined
                ? Effect.succeed([])
                : definition.optionChoices(resolved, option.id),
            ),
            Effect.map((choices) => ({ ...option, choices })),
            Effect.catch((error) => {
              problem = error.message;
              return Effect.succeed(option);
            }),
          ),
    );
    return {
      id: providerId,
      label: config.label ?? definition.descriptor.label,
      driver: { ...definition.descriptor, options },
      enabled: config.enabled,
      configured,
      problem,
    } satisfies SandboxProviderSummary;
  });

  const providers = Effect.gen(function* () {
    const settings = yield* readSettings;
    const saved = Object.entries(settings.sandboxProviders);
    // A driver nobody set up yet is offered under its own kind, so Settings can add it.
    const unset = drivers.list.flatMap(({ descriptor }) =>
      saved.some(([id, config]) => config.driver === descriptor.kind || id === descriptor.kind)
        ? []
        : [
            [
              descriptor.kind as string,
              { driver: descriptor.kind, apiKey: "", settings: {}, enabled: true },
            ] as const,
          ],
    );
    const summaries = yield* Effect.forEach(
      [...saved, ...unset],
      ([id, config]) => summarize(SandboxProviderIdSchema.make(id), config),
      { concurrency: 4 },
    );
    return { providers: summaries, route: settings.sandboxes.route };
  }).pipe(Effect.withSpan("SandboxEnvironments.providers"));

  /** Values for every declared option: the caller's, else the option's default. */
  const optionValues = Effect.fn("SandboxEnvironments.optionValues")(function* (
    definition: SandboxDriverDefinition,
    given: Readonly<Record<string, string>>,
  ) {
    const values: Record<string, string> = {};
    for (const option of definition.descriptor.options) {
      const value = Object.hasOwn(given, option.id) ? given[option.id]?.trim() : undefined;
      if (value) {
        if (
          option.control === "select" &&
          option.choices !== undefined &&
          option.choicesFromProvider !== true &&
          !option.choices.some((choice) => choice.value === value)
        ) {
          return yield* failure("rejected", `${option.label} has no choice "${value}".`);
        }
        values[option.id] = value;
      } else if (option.default !== undefined) {
        values[option.id] = option.default;
      } else if (option.required === true) {
        return yield* failure("rejected", `Choose a ${option.label.toLowerCase()} first.`);
      }
    }
    return values;
  });

  const create = Effect.fn("SandboxEnvironments.create")(function* (input: SandboxCreateInput) {
    yield* Effect.annotateCurrentSpan({ "sandbox.thread_id": input.threadId });
    if (input.forwardAgentSignIns) {
      return yield* failure(
        "unsupported",
        "Passing this machine's agent sign-ins to a sandbox is not available yet.",
      );
    }
    const settings = yield* readSettings;
    const { definition } = yield* resolveConfig(input.providerId);
    if (!(yield* links.enabled)) {
      return yield* failure(
        "unavailable",
        "Sandboxes run as linked environments. Turn on Linked environments in Settings → Labs.",
      );
    }
    if (!routes.has(settings.sandboxes.route)) {
      return yield* failure(
        "route_failed",
        `This server cannot reach sandboxes over ${settings.sandboxes.route} yet.`,
      );
    }
    const thread = yield* projections
      .findThread(input.threadId)
      .pipe(Effect.mapError((cause) => failure("storage", "The thread could not be read.", cause)));
    if (thread === null || thread.deletedAt !== null) {
      return yield* failure("thread_not_found", "That thread is not on this server.");
    }
    if (thread.archivedAt !== null) {
      return yield* failure("busy", "Unarchive the thread to move it to a sandbox.");
    }
    const moving = thread.handoff?.state;
    if (moving === "pending" || moving === "departing" || moving === "departed") {
      return yield* failure("busy", "This thread is moving, or has moved, to another machine.");
    }
    const options = yield* optionValues(definition, input.options);
    const id = SandboxId.make(`sandbox-${yield* random.uuidV4()}`);
    const inserted = yield* withLock(
      id,
      Effect.gen(function* () {
        const live = yield* sql<{ readonly id: string }>`
          SELECT id FROM sandboxes
          WHERE thread_id = ${input.threadId} AND state NOT IN ('deleted', 'failed')
        `.pipe(Effect.catch(failStorage));
        if (live.length > 0) {
          return yield* failure("busy", "This thread already runs on a sandbox.");
        }
        yield* sql`
          INSERT INTO sandboxes (
            id, provider_id, provider_kind, thread_id, project_id, label, route, urls_json,
            options_json, state, step, created_at
          ) VALUES (
            ${id}, ${input.providerId}, ${definition.descriptor.kind}, ${input.threadId},
            ${thread.projectId}, ${thread.title}, ${settings.sandboxes.route}, '[]',
            ${encodeOptions(options)}, 'provisioning', 'creating', ${yield* nowIso}
          )
        `.pipe(Effect.catch(failStorage));
        yield* publish;
        return yield* load(id);
      }),
    );
    yield* fork(id, provision(id));
    return inserted.record;
  });

  /** The live sandbox that runs `threadId`, here or on the sandbox. */
  const findForThread = (threadId: ThreadId) =>
    readAll.pipe(
      Effect.map((all) =>
        all.find(
          (sandbox) =>
            (sandbox.record.threadId === threadId || sandbox.remoteThreadId === threadId) &&
            sandbox.record.state !== "deleted" &&
            sandbox.record.state !== "failed",
        ),
      ),
    );

  const ensureRunning = Effect.fn("SandboxEnvironments.ensureRunning")(function* (
    threadId: ThreadId,
  ) {
    const sandbox = yield* findForThread(threadId);
    if (sandbox === undefined) return undefined;
    const id = sandbox.record.id;
    if (sandbox.record.state === "stopped") yield* locked(id, resumeLocked);
    // Waits on the listing for the resume this or another caller began.
    const settled = yield* SubscriptionRef.changes(listed).pipe(
      Stream.map((all) => all.find((candidate) => candidate.record.id === id)),
      Stream.filter(
        (candidate) =>
          candidate === undefined ||
          (candidate.record.state !== "resuming" && candidate.record.state !== "stopping"),
      ),
      Stream.runHead,
      Effect.map(Option.getOrUndefined),
    );
    if (settled?.record.state !== "running") {
      return yield* failure(
        "unreachable",
        settled?.record.lastError ?? "The thread's sandbox is not running.",
      );
    }
    return settled.record;
  });

  const start = Effect.fn("SandboxEnvironments.start")(function* () {
    yield* forkParked(
      reconcile.pipe(
        Effect.andThen(sweep.pipe(Effect.repeat(Schedule.spaced(SWEEP_INTERVAL)))),
        Effect.asVoid,
      ),
    );
    // A thread deleted here takes its sandbox with it, at once rather than at the next sweep.
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
        event.type !== "thread.deleted"
          ? Effect.void
          : findForThread(event.threadId).pipe(
              Effect.flatMap((sandbox) =>
                sandbox === undefined
                  ? Effect.void
                  : locked(sandbox.record.id, (current) => deleteLocked(current)),
              ),
              Effect.catch((error) =>
                Effect.logWarning("Sandbox not deleted with its thread", { reason: error.reason }),
              ),
            ),
      ),
    );
    // Routes are held by this server; close them all when it stops.
    yield* Effect.addFinalizer(() =>
      Effect.forEach([...openRoutes.keys()], closeRoute, { discard: true }),
    );
  });

  return SandboxEnvironments.of({
    providers,
    subscribe: SubscriptionRef.changes(listed).pipe(
      Stream.map((all) => ({ sandboxes: all.map((sandbox) => sandbox.record) })),
    ),
    create,
    stop: Effect.fn("SandboxEnvironments.stop")(function* ({ sandboxId }) {
      return (yield* locked(sandboxId, (sandbox) => stopLocked(sandbox, "user"))).record;
    }),
    resume: Effect.fn("SandboxEnvironments.resume")(function* ({ sandboxId }) {
      return (yield* locked(sandboxId, resumeLocked)).record;
    }),
    // `moveThreadHome` is not available yet: every delete discards the sandbox's copy.
    delete: Effect.fn("SandboxEnvironments.delete")(function* ({ sandboxId }) {
      return (yield* locked(sandboxId, deleteLocked)).record;
    }),
    ensureRunning,
    start,
  });
});

export const layer = Layer.effect(SandboxEnvironments, make);
