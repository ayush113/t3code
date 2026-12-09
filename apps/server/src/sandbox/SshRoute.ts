import {
  SANDBOX_ROUTE_SSH,
  SandboxError,
  type SandboxRoute,
  type SandboxSshAccess,
} from "@t3tools/contracts";
import * as NetService from "@t3tools/shared/Net";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

/**
 * The default sandbox route: the host holds an SSH tunnel from one of its loopback ports to the
 * sandbox's loopback `t3 serve`, so nothing on the sandbox listens publicly. Each open makes a
 * key that lives only in the open's scope, registers it through the driver's `sshAccess`, and
 * pins the host key the provider returned. Clients reach the sandbox's threads through the host.
 */

const LOOPBACK = "127.0.0.1";
/** The pinned key is written under this name, so the provider's host field never matters. */
const HOST_KEY_ALIAS = "t3-sandbox";
const CONNECT_TIMEOUT = Duration.seconds(30);
const RECONNECT = Schedule.exponential(Duration.seconds(1)).pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(30))),
  ),
);
/** Enough of ssh's stderr to say why it failed, kept only in the error's cause. */
const STDERR_LIMIT = 4096;

const routeFailed = (message: string, cause?: unknown) =>
  new SandboxError({ reason: "route_failed", message, ...(cause === undefined ? {} : { cause }) });

/** The provider's host key as one `known_hosts` line for the alias, or null when it is not one. */
const pinnedHostLine = (hostKey: string): string | null => {
  const fields = hostKey.trim().split(/\s+/);
  const type = fields.findIndex((field) => /^(ssh-|ecdsa-|sk-)/.test(field));
  const key = type < 0 ? undefined : fields[type + 1];
  return key === undefined ? null : `${HOST_KEY_ALIAS} ${fields[type]} ${key}\n`;
};

const sshArgs = (input: {
  readonly access: SandboxSshAccess;
  readonly keyPath: string;
  readonly knownHostsPath: string;
  readonly localPort: number;
  readonly remotePort: number;
}) => [
  "-N",
  // The user's own ssh config must not redirect or weaken the tunnel.
  "-F",
  "/dev/null",
  "-i",
  input.keyPath,
  "-o",
  "IdentitiesOnly=yes",
  "-o",
  "BatchMode=yes",
  "-o",
  `UserKnownHostsFile="${input.knownHostsPath}"`,
  "-o",
  "GlobalKnownHostsFile=/dev/null",
  "-o",
  "StrictHostKeyChecking=yes",
  "-o",
  `HostKeyAlias=${HOST_KEY_ALIAS}`,
  "-o",
  "UpdateHostKeys=no",
  "-o",
  "ExitOnForwardFailure=yes",
  "-o",
  "ConnectTimeout=15",
  "-o",
  "ServerAliveInterval=15",
  "-o",
  "ServerAliveCountMax=3",
  "-L",
  `${LOOPBACK}:${input.localPort}:${LOOPBACK}:${input.remotePort}`,
  "-p",
  String(input.access.port),
  "-l",
  input.access.user,
  "--",
  input.access.host,
];

export const make = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const net = yield* NetService.NetService;

  const run = (command: string, args: ReadonlyArray<string>, message: string) =>
    spawner
      .exitCode(
        ChildProcess.make(command, args, { stdin: "ignore", stdout: "ignore", stderr: "ignore" }),
      )
      .pipe(
        Effect.mapError((cause) => routeFailed(message, cause)),
        Effect.flatMap((code) =>
          code === 0 ? Effect.void : Effect.fail(routeFailed(message, `exit ${code}`)),
        ),
      );

  /** One ssh process: fails when it exits, and completes `ready` once its forward listens. */
  const runTunnel = (
    args: ReadonlyArray<string>,
    localPort: number,
    ready: Deferred.Deferred<void, SandboxError>,
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* Effect.acquireRelease(
          spawner
            .spawn(
              ChildProcess.make("ssh", args, {
                stdin: "ignore",
                stdout: "ignore",
                stderr: "pipe",
                killSignal: "SIGTERM",
                forceKillAfter: Duration.seconds(2),
              }),
            )
            .pipe(Effect.mapError((cause) => routeFailed("This server could not run ssh.", cause))),
          (child) => child.kill().pipe(Effect.ignore),
        );
        // Read as it arrives: the pipe need not end when ssh exits.
        const stderr = yield* Ref.make("");
        yield* handle.stderr.pipe(
          Stream.runForEach((chunk) =>
            Ref.update(stderr, (text) =>
              (text + new TextDecoder().decode(chunk)).slice(-STDERR_LIMIT),
            ),
          ),
          Effect.ignore,
          Effect.forkScoped,
        );
        const exited = handle.exitCode.pipe(
          Effect.orElseSucceed(() => -1),
          Effect.flatMap((exitCode) =>
            Ref.get(stderr).pipe(
              Effect.flatMap((output) =>
                Effect.fail(
                  routeFailed("The SSH tunnel to the sandbox closed.", {
                    exitCode,
                    stderr: output,
                  }),
                ),
              ),
            ),
          ),
        );
        // ssh opens its forward only after it authenticated and checked the pinned key.
        const listening = net
          .hasListenerOnHost(localPort, LOOPBACK)
          .pipe(
            Effect.repeat({ schedule: Schedule.spaced(Duration.millis(200)), until: (up) => up }),
            Effect.andThen(Deferred.succeed(ready, undefined)),
            Effect.andThen(Effect.never),
          );
        return yield* Effect.raceFirst(exited, listening);
      }),
    );

  const route: SandboxRoute = {
    kind: SANDBOX_ROUTE_SSH,
    supports: (driver) => driver.sshAccess !== undefined,
    prepare: () => Effect.void,
    open: Effect.fn("SshRoute.open")(function* (driver, ref, port) {
      if (driver.sshAccess === undefined) {
        return yield* new SandboxError({
          reason: "unsupported",
          message: "This sandbox provider does not offer SSH access.",
        });
      }
      const directory = yield* fs
        .makeTempDirectoryScoped({ prefix: "t3-sandbox-ssh-" })
        .pipe(
          Effect.mapError((cause) => routeFailed("This server could not make an SSH key.", cause)),
        );
      yield* fs.chmod(directory, 0o700).pipe(Effect.ignore);
      const keyPath = path.join(directory, "id_ed25519");
      const knownHostsPath = path.join(directory, "known_hosts");
      yield* run(
        "ssh-keygen",
        ["-q", "-t", "ed25519", "-N", "", "-C", "t3code-sandbox", "-f", keyPath],
        "This server could not make an SSH key.",
      );
      const publicKey = yield* fs
        .readFileString(`${keyPath}.pub`)
        .pipe(
          Effect.mapError((cause) => routeFailed("This server could not read its SSH key.", cause)),
        );
      const access = yield* driver.sshAccess(ref, publicKey.trim());
      const pinned = pinnedHostLine(access.hostKey);
      if (
        pinned === null ||
        !Number.isInteger(access.port) ||
        access.port < 1 ||
        access.port > 65535
      ) {
        return yield* routeFailed(
          "The sandbox provider gave an SSH address or host key T3 cannot use.",
        );
      }
      yield* fs
        .writeFileString(knownHostsPath, pinned)
        .pipe(
          Effect.mapError((cause) =>
            routeFailed("This server could not pin the sandbox's host key.", cause),
          ),
        );
      // One port for the route's life, so the link's address survives a reconnect.
      const localPort = yield* net
        .reserveLoopbackPort(LOOPBACK)
        .pipe(
          Effect.mapError((cause) =>
            routeFailed("This server has no free port for the tunnel.", cause),
          ),
        );
      const args = sshArgs({ access, keyPath, knownHostsPath, localPort, remotePort: port });
      const ready = yield* Deferred.make<void, SandboxError>();
      yield* runTunnel(args, localPort, ready).pipe(
        Effect.tapError((error) => Deferred.fail(ready, error)),
        // A dropped connection reconnects until the route closes; a stopped sandbox just waits.
        Effect.retry(RECONNECT),
        Effect.forkScoped,
      );
      yield* Deferred.await(ready).pipe(
        Effect.timeout(CONNECT_TIMEOUT),
        Effect.mapError((error) =>
          error._tag === "SandboxError"
            ? error
            : routeFailed("The sandbox did not answer over SSH in time."),
        ),
      );
      return { urls: [`http://${LOOPBACK}:${localPort}`], reach: "host" as const, clientUrls: [] };
    }),
  };
  return route;
});
