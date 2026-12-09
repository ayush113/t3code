// @effect-diagnostics nodeBuiltinImport:off - Stands up a real sshd and HTTP server as the sandbox, and skips where sshd is missing.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";

import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  SandboxError,
  type SandboxDriver,
  SandboxProviderKind,
  type SandboxSshAccess,
} from "@t3tools/contracts";
import * as NetService from "@t3tools/shared/Net";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as SshRoute from "./SshRoute.ts";

const SSHD = "/usr/sbin/sshd";
const layer = Layer.mergeAll(NodeServices.layer, NetService.layer, FetchHttpClient.layer);

const keygen = (file: string) =>
  Effect.callback<void>((resume) => {
    NodeChildProcess.spawn("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", file], {
      stdio: "ignore",
    }).once("exit", () => resume(Effect.void));
  });

/** An sshd on loopback that lets in whatever keys `authorize` adds, as a provider's would. */
const serveSshd = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const net = yield* NetService.NetService;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sshd-" });
  const hostKey = path.join(directory, "host_key");
  const authorizedKeys = path.join(directory, "authorized_keys");
  yield* keygen(hostKey);
  yield* fs.writeFileString(authorizedKeys, "");
  const port = yield* net.reserveLoopbackPort();
  const config = path.join(directory, "sshd_config");
  yield* fs.writeFileString(
    config,
    [
      `Port ${port}`,
      "ListenAddress 127.0.0.1",
      `HostKey ${hostKey}`,
      `AuthorizedKeysFile ${authorizedKeys}`,
      "PasswordAuthentication no",
      "KbdInteractiveAuthentication no",
      "UsePAM no",
      "StrictModes no",
      "PidFile none",
      "AllowTcpForwarding local",
      "",
    ].join("\n"),
  );
  // sshd logs this line to stderr once it accepts connections.
  const listening = yield* Deferred.make<void>();
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      const child = NodeChildProcess.spawn(SSHD, ["-D", "-e", "-f", config], {
        stdio: ["ignore", "ignore", "pipe"],
      });
      let log = "";
      child.stderr.on("data", (chunk: Buffer) => {
        log += chunk.toString();
        if (log.includes("Server listening")) Deferred.doneUnsafe(listening, Effect.void);
      });
      return child;
    }),
    (child) => Effect.sync(() => child.kill()),
  );
  yield* Deferred.await(listening);
  return {
    authorize: (publicKey: string) =>
      fs.writeFileString(authorizedKeys, `${publicKey}\n`, { flag: "a" }),
    access: (hostKeyFile = `${hostKey}.pub`) =>
      fs.readFileString(hostKeyFile).pipe(
        Effect.map((key): SandboxSshAccess => ({
          host: "127.0.0.1",
          port,
          user: NodeOS.userInfo().username,
          hostKey: key,
        })),
      ),
    directory,
  };
});

/** Stands in for `t3 serve` on the sandbox's loopback. */
const serveSandboxServer = Effect.acquireRelease(
  Effect.callback<{ readonly port: number; readonly close: () => void }>((resume) => {
    const server = NodeHttp.createServer((_request, response) => response.end("sandbox server"));
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resume(
        Effect.succeed({
          port: typeof address === "object" && address !== null ? address.port : 0,
          close: () => server.close(),
        }),
      );
    });
  }),
  (server) => Effect.sync(server.close),
);

const driverFor = (sshAccess: SandboxDriver["sshAccess"]): SandboxDriver => ({
  kind: SandboxProviderKind.make("fake"),
  create: () => Effect.die("unused"),
  get: () => Effect.die("unused"),
  list: () => Effect.die("unused"),
  exec: () => Effect.die("unused"),
  execDetached: () => Effect.die("unused"),
  destroy: () => Effect.die("unused"),
  ...(sshAccess === undefined ? {} : { sshAccess }),
});
const ref = { providerSandboxId: "sandbox-1" };

it.live.skipIf(!NodeFS.existsSync(SSHD))(
  "tunnels to the sandbox's loopback server over SSH, and only with the pinned host key",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sshd = yield* serveSshd;
        const sandbox = yield* serveSandboxServer;
        const route = yield* SshRoute.make;
        const net = yield* NetService.NetService;
        const driver = driverFor((_ref, publicKey) =>
          sshd.authorize(publicKey).pipe(Effect.andThen(sshd.access()), Effect.orDie),
        );
        expect(route.supports(driver)).toBe(true);
        expect(route.supports(driverFor(undefined))).toBe(false);

        const local = yield* Effect.scoped(
          Effect.gen(function* () {
            const opened = yield* route.open(driver, ref, sandbox.port);
            expect(opened.reach).toBe("host");
            expect(opened.clientUrls).toEqual([]);
            const body = yield* HttpClient.get(opened.urls[0]!).pipe(
              Effect.flatMap((response) => response.text),
            );
            expect(body).toBe("sandbox server");
            return new URL(opened.urls[0]!).port;
          }),
        );
        // Closing the route's scope ends the tunnel.
        expect(yield* net.hasListenerOnHost(Number(local), "127.0.0.1")).toBe(false);

        // A server that answers with another host key is refused, even with the key authorized.
        const otherKey = `${sshd.directory}/other_key`;
        yield* keygen(otherKey);
        const impostor = driverFor((_ref, publicKey) =>
          sshd
            .authorize(publicKey)
            .pipe(Effect.andThen(sshd.access(`${otherKey}.pub`)), Effect.orDie),
        );
        const refused = yield* Effect.scoped(route.open(impostor, ref, sandbox.port)).pipe(
          Effect.flip,
        );
        expect(refused).toBeInstanceOf(SandboxError);
        expect(refused.reason).toBe("route_failed");
      }),
    ).pipe(Effect.provide(layer)),
);
