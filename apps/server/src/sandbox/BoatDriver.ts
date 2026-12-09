import {
  SANDBOX_ROUTE_SSH,
  SANDBOX_ROUTE_TAILSCALE,
  type SandboxDriver,
  type SandboxDriverConfig,
  type SandboxDriverDefinition,
  SandboxError,
  type SandboxMachineState,
  SandboxProviderKind,
  type SandboxRef,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  type HttpClientResponse,
} from "effect/http";

/**
 * boat.dev: https://docs.boat.dev/api/v1. Every call carries the account's API key, so redirects
 * are refused and provider bodies stay in an error's cause.
 */
const API_BASE = "https://boat.dev/api/v1";
const LABEL = "boat.dev";
const MAX_ATTEMPTS = 8;
const MAX_RETRY_WAIT = Duration.seconds(30);
const REQUEST_TIMEOUT = Duration.seconds(60);
// A command right after a resume waits up to 60 s at boat before it starts.
const COMMAND_START_ALLOWANCE_SECONDS = 90;
const STATE_POLL_INTERVAL = Duration.seconds(2);
const STOP_TIMEOUT = Duration.minutes(6);
const READY_TIMEOUT = Duration.minutes(5);

const SIZES = [
  { value: "small", label: "Small", description: "2 vCPU, 4 GB, half the default rate" },
  { value: "default", label: "Default", description: "4 vCPU, 8 GB" },
  { value: "large", label: "Large", description: "Twice the default rate; needs a paid plan" },
  { value: "xlarge", label: "Extra large", description: "Needs the $250/month plan" },
] as const;
const ENVIRONMENT_OPTION = "environment";

const descriptor = {
  kind: SandboxProviderKind.make("boat"),
  label: LABEL,
  options: [
    {
      id: "size",
      label: "Size",
      control: "select",
      choices: SIZES,
      default: "default",
    },
    {
      id: ENVIRONMENT_OPTION,
      label: "Boat environment",
      description:
        "The boat environment whose repositories and secrets the sandbox gets. Leave it empty to pass none of them.",
      control: "select",
      choicesFromProvider: true,
    },
  ],
  settings: [],
  supportsStopResume: true,
  routes: [SANDBOX_ROUTE_SSH, SANDBOX_ROUTE_TAILSCALE],
} satisfies SandboxDriverDefinition["descriptor"];

const ErrorEnvelope = Schema.Struct({
  code: Schema.optional(Schema.NullOr(Schema.String)),
  error: Schema.optional(Schema.Struct({ code: Schema.optional(Schema.String) })),
});
const decodeErrorEnvelope = Schema.decodeUnknownOption(ErrorEnvelope);

const BoatSandbox = Schema.Struct({
  id: Schema.String,
  state: Schema.String,
  dataExpiredAt: Schema.optional(Schema.NullOr(Schema.String)),
  stop: Schema.optional(
    Schema.NullOr(Schema.Struct({ status: Schema.optional(Schema.NullOr(Schema.String)) })),
  ),
});
type BoatSandbox = typeof BoatSandbox.Type;
const SandboxResponse = Schema.Struct({ sandbox: BoatSandbox });
const SandboxListResponse = Schema.Struct({
  sandboxes: Schema.Array(BoatSandbox),
  pageInfo: Schema.optional(
    Schema.Struct({ nextCursor: Schema.optional(Schema.NullOr(Schema.String)) }),
  ),
});
const CommandResponse = Schema.Struct({
  exitCode: Schema.NullOr(Schema.Number),
  stdout: Schema.String,
  stderr: Schema.String,
  timedOut: Schema.optional(Schema.Boolean),
});
const Ignored = Schema.Unknown;
const SshKeyResponse = Schema.Struct({
  machineIp: Schema.optional(Schema.NullOr(Schema.String)),
  sshUser: Schema.optional(Schema.String),
  sshEndpoint: Schema.optional(Schema.NullOr(Schema.String)),
  hostKey: Schema.String,
});
const EnvironmentList = Schema.Struct({
  environments: Schema.Array(Schema.Struct({ name: Schema.String, isDefault: Schema.Boolean })),
});

/** Codes boat answers while a machine is busy starting or stopping: try again shortly. */
const TRANSIENT_CODES = new Set([
  "boat_starting",
  "sandbox_starting",
  "sandbox_restoring",
  "sandbox_stopping",
  "idempotency_in_progress",
]);

/** What boat's machine states mean to T3. `archiving` is on its way to stopped. */
const machineState = (sandbox: BoatSandbox): SandboxMachineState => {
  switch (sandbox.state) {
    case "init":
    case "provisioning":
    case "provisioned":
    case "cloning":
      return "starting";
    case "ready":
    case "idle":
    case "running":
      return "ready";
    case "archiving":
      return "stopped";
    case "archived":
      // Boat drops a snapshot 14 days after the stop; nothing is left to resume.
      return sandbox.dataExpiredAt ? "gone" : "stopped";
    case "cancelled":
      return "gone";
    default:
      return "error";
  }
};

/** A command for `sh -c`: boat's login shell turns `exit n` into exit 1. */
const shellWrapped = (command: string) => `sh -c '${command.replaceAll("'", `'"'"'`)}'`;

interface BoatCall {
  readonly method: "GET" | "POST" | "DELETE";
  readonly path: string;
  readonly body?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
  readonly timeout?: Duration.Duration;
  /** Retries the transient answers. Off for commands, which boat may have started already. */
  readonly retry?: boolean;
  /** Answers with this status succeed as `undefined` instead of failing, such as a 404 delete. */
  readonly acceptStatus?: number;
}

const isSandboxError = Schema.is(SandboxError);

const failure = (reason: SandboxError["reason"], message: string, cause?: unknown) =>
  new SandboxError({ reason, message, ...(cause === undefined ? {} : { cause }) });

/** What a refused call means for the user. The body and boat's message stay in the cause. */
const statusFailure = (status: number, code: string | undefined, body: unknown) => {
  const named = code === undefined ? "" : ` (${code})`;
  if (status === 401) return failure("rejected", `${LABEL} refused the API key.`, body);
  if (status === 402) {
    return failure(
      "quota",
      `${LABEL} cannot run sandboxes on this account right now. Check its billing.`,
      body,
    );
  }
  if (status === 429) {
    return failure("quota", `${LABEL} limits how many sandboxes can start now${named}.`, body);
  }
  if (status === 403) return failure("rejected", `${LABEL} refused this request${named}.`, body);
  if (status === 404) return failure("unreachable", `${LABEL} no longer has this sandbox.`, body);
  if (code === "machine_not_running" || code === "sandbox_not_ready") {
    return failure("unreachable", "The sandbox is stopped.", body);
  }
  if (status >= 500) return failure("unreachable", `${LABEL} is not answering${named}.`, body);
  return failure("rejected", `${LABEL} refused this request${named}.`, body);
};

const retryWait = (response: HttpClientResponse.HttpClientResponse, attempt: number) => {
  const header = Number(response.headers["retry-after"]);
  const wait = Number.isFinite(header) && header > 0 ? Duration.seconds(header) : undefined;
  return Duration.min(wait ?? Duration.seconds(Math.min(2 ** attempt, 15)), MAX_RETRY_WAIT);
};

export const make = Effect.gen(function* () {
  const http = yield* HttpClient.HttpClient;

  const makeCaller = (apiKey: string) =>
    Effect.fn("BoatDriver.call")(function* <S extends Schema.Top>(call: BoatCall, schema: S) {
      let request = HttpClientRequest.make(call.method)(`${API_BASE}${call.path}`).pipe(
        HttpClientRequest.bearerToken(apiKey),
        HttpClientRequest.setHeaders(call.headers ?? {}),
      );
      if (call.body !== undefined) request = HttpClientRequest.bodyJsonUnsafe(request, call.body);
      for (let attempt = 1; ; attempt++) {
        const response = yield* http.execute(request).pipe(
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
          Effect.provideService(HttpClient.TracerPropagationEnabled, false),
          Effect.timeoutOrElse({
            duration: call.timeout ?? REQUEST_TIMEOUT,
            orElse: () => Effect.fail(failure("unreachable", `${LABEL} did not answer in time.`)),
          }),
          Effect.mapError((cause) =>
            isSandboxError(cause)
              ? cause
              : failure("unreachable", `Couldn't reach ${LABEL}.`, cause),
          ),
        );
        const body = yield* response.json.pipe(Effect.orElseSucceed((): unknown => undefined));
        if (response.status >= 200 && response.status < 300) {
          return yield* Schema.decodeUnknownEffect(schema)(body).pipe(
            Effect.mapError((cause) =>
              failure("unreachable", `${LABEL} answered in a way T3 Code couldn't read.`, cause),
            ),
          );
        }
        if (response.status === call.acceptStatus) return undefined;
        const envelope = decodeErrorEnvelope(body);
        const code =
          envelope._tag === "Some"
            ? (envelope.value.error?.code ?? envelope.value.code ?? undefined)
            : undefined;
        const transient =
          response.status === 429 ||
          response.status === 503 ||
          (code !== undefined && TRANSIENT_CODES.has(code));
        if (call.retry !== false && transient && attempt < MAX_ATTEMPTS) {
          yield* Effect.sleep(retryWait(response, attempt));
          continue;
        }
        return yield* statusFailure(response.status, code, body);
      }
    });

  const definition: SandboxDriverDefinition = {
    descriptor,
    make: Effect.fn("BoatDriver.make")(function* (config: SandboxDriverConfig) {
      if (config.apiKey.trim() === "") {
        return yield* failure("not_configured", `Add a ${LABEL} API key in Settings first.`);
      }
      const call = makeCaller(config.apiKey);
      const path = (ref: SandboxRef) => `/sandboxes/${encodeURIComponent(ref.providerSandboxId)}`;

      const read = (ref: SandboxRef) =>
        call({ method: "GET", path: path(ref), acceptStatus: 404 }, SandboxResponse).pipe(
          Effect.map((response) => response?.sandbox),
        );

      /** Polls until `done` holds for the machine, or fails with `message` after `timeout`. */
      const awaitMachine = Effect.fn("BoatDriver.awaitMachine")(
        function* (
          ref: SandboxRef,
          done: (sandbox: BoatSandbox | undefined) => boolean,
          _timeout: Duration.Duration,
          _message: string,
        ) {
          while (true) {
            const sandbox = yield* read(ref);
            if (done(sandbox)) return sandbox;
            if (sandbox?.stop?.status === "failed") {
              return yield* failure(
                "rejected",
                `${LABEL} could not save the sandbox's disk, so it keeps running.`,
              );
            }
            if (sandbox !== undefined && machineState(sandbox) === "error") {
              return yield* failure("unreachable", `${LABEL} reports the sandbox failed.`);
            }
            yield* Effect.sleep(STATE_POLL_INTERVAL);
          }
        },
        (effect, _ref, _done, timeout, message) =>
          effect.pipe(
            Effect.timeoutOrElse({
              duration: timeout,
              orElse: () => Effect.fail(failure("unreachable", message)),
            }),
          ),
      );

      const awaitReady = (ref: SandboxRef) =>
        awaitMachine(
          ref,
          (sandbox) => sandbox === undefined || machineState(sandbox) === "ready",
          READY_TIMEOUT,
          `${LABEL} did not start the sandbox in time.`,
        ).pipe(
          Effect.flatMap((sandbox) =>
            sandbox === undefined
              ? Effect.fail(failure("unreachable", `${LABEL} no longer has this sandbox.`))
              : Effect.void,
          ),
        );

      const driver: SandboxDriver = {
        kind: descriptor.kind,
        create: Effect.fn("BoatDriver.create")(function* (request) {
          const environment = request.options[ENVIRONMENT_OPTION];
          const size = request.options.size ?? "default";
          const created = yield* call(
            {
              method: "POST",
              path: "/sandboxes",
              headers: { "Idempotency-Key": request.idempotencyKey },
              body: {
                name: request.name.slice(0, 120),
                labels: request.labels,
                ttlSeconds: request.ttlSeconds,
                type: size,
                // Without a chosen environment, the sandbox gets none of the account's secrets.
                ...(environment ? { environment } : { noEnv: true }),
              },
            },
            SandboxResponse,
          );
          if (created === undefined) {
            return yield* failure("unreachable", `${LABEL} did not create the sandbox.`);
          }
          const ref = { providerSandboxId: created.sandbox.id };
          yield* awaitReady(ref);
          return ref;
        }),
        get: (ref) =>
          read(ref).pipe(
            Effect.map((sandbox) => (sandbox === undefined ? "gone" : machineState(sandbox))),
          ),
        list: Effect.fn("BoatDriver.list")(function* (labels) {
          const refs: Array<SandboxRef> = [];
          let cursor: string | null | undefined;
          do {
            const query = new URLSearchParams(
              Object.entries(labels).map(([key, value]): [string, string] => [
                "label",
                `${key}=${value}`,
              ]),
            );
            if (cursor) query.set("cursor", cursor);
            const page = yield* call(
              { method: "GET", path: `/sandboxes?${query.toString()}` },
              SandboxListResponse,
            );
            if (page === undefined) break;
            for (const sandbox of page.sandboxes) {
              if (machineState(sandbox) !== "gone") refs.push({ providerSandboxId: sandbox.id });
            }
            cursor = page.pageInfo?.nextCursor;
          } while (cursor);
          return refs;
        }),
        exec: (ref, command, options) =>
          call(
            {
              method: "POST",
              path: `${path(ref)}/commands`,
              body: {
                command: shellWrapped(command),
                timeoutSeconds: Math.max(1, Math.min(600, Math.round(options.timeoutSeconds))),
                ...(options.env === undefined ? {} : { env: options.env }),
              },
              timeout: Duration.seconds(options.timeoutSeconds + COMMAND_START_ALLOWANCE_SECONDS),
              retry: false,
            },
            CommandResponse,
          ).pipe(
            Effect.flatMap((result) =>
              result === undefined
                ? Effect.fail(failure("unreachable", `${LABEL} did not run the command.`))
                : result.timedOut === true
                  ? Effect.fail(
                      failure("command_failed", "A command on the sandbox took too long.", {
                        stderr: result.stderr,
                      }),
                    )
                  : Effect.succeed({
                      exitCode: result.exitCode ?? -1,
                      stdout: result.stdout,
                      stderr: result.stderr,
                    }),
            ),
          ),
        execDetached: (ref, command, options) =>
          call(
            {
              method: "POST",
              path: `${path(ref)}/commands`,
              body: {
                command: shellWrapped(command),
                detached: true,
                ...(options.env === undefined ? {} : { env: options.env }),
              },
              timeout: Duration.seconds(COMMAND_START_ALLOWANCE_SECONDS),
              retry: false,
            },
            Ignored,
          ).pipe(Effect.asVoid),
        stop: (ref) =>
          call({ method: "POST", path: `${path(ref)}/stop`, body: {} }, Ignored).pipe(
            Effect.andThen(
              awaitMachine(
                ref,
                (sandbox) => sandbox === undefined || sandbox.state === "archived",
                STOP_TIMEOUT,
                `${LABEL} did not finish stopping the sandbox in time.`,
              ),
            ),
            Effect.asVoid,
          ),
        resume: (ref) =>
          call({ method: "POST", path: `${path(ref)}/resume`, body: {} }, Ignored).pipe(
            Effect.andThen(awaitReady(ref)),
          ),
        sshAccess: Effect.fn("BoatDriver.sshAccess")(function* (ref, publicKey) {
          const access = yield* call(
            { method: "POST", path: `${path(ref)}/sshkey`, body: { key: publicKey } },
            SshKeyResponse,
          );
          // An IPv4 `host:port` forward when the machine has no IPv4 of its own; else port 22.
          const endpoint = access?.sshEndpoint ? /^(.+):(\d+)$/.exec(access.sshEndpoint) : null;
          const host = endpoint?.[1] ?? access?.machineIp;
          if (access === undefined || !host) {
            return yield* failure("unreachable", `${LABEL} gave no SSH address for the sandbox.`);
          }
          return {
            host,
            port: endpoint === null ? 22 : Number(endpoint[2]),
            user: access.sshUser ?? "user",
            hostKey: access.hostKey,
          };
        }),
        destroy: (ref) =>
          call(
            {
              method: "DELETE",
              path: path(ref),
              headers: { "X-Ascii-Confirm-Delete": ref.providerSandboxId },
              acceptStatus: 404,
            },
            Ignored,
          ).pipe(Effect.asVoid),
      };
      return driver;
    }),
    optionChoices: (config, optionId) =>
      optionId !== ENVIRONMENT_OPTION || config.apiKey.trim() === ""
        ? Effect.succeed([])
        : makeCaller(config.apiKey)({ method: "GET", path: "/environments" }, EnvironmentList).pipe(
            Effect.map((list) =>
              (list?.environments ?? []).map((environment) => ({
                value: environment.name,
                label: environment.isDefault ? `${environment.name} (default)` : environment.name,
              })),
            ),
          ),
  };
  return definition;
});
