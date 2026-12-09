import type {
  SandboxDriverDefinition,
  SandboxProviderKind,
  SandboxRoute,
  SandboxRouteKind,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as BoatDriver from "./BoatDriver.ts";
import * as SshRoute from "./SshRoute.ts";

/** The sandbox providers this host can drive, one driver file per kind. */
export class SandboxDrivers extends Context.Service<
  SandboxDrivers,
  {
    readonly list: ReadonlyArray<SandboxDriverDefinition>;
    readonly get: (kind: SandboxProviderKind) => SandboxDriverDefinition | undefined;
  }
>()("t3/sandbox/SandboxDrivers") {}

/** Routes this host can open to a sandbox's server, by kind. */
export const SandboxRoutes = Context.Reference<ReadonlyMap<SandboxRouteKind, SandboxRoute>>(
  "t3/sandbox/SandboxDrivers/SandboxRoutes",
  { defaultValue: () => new Map() },
);

export const layer = Layer.effect(
  SandboxDrivers,
  Effect.gen(function* () {
    const definitions = [yield* BoatDriver.make];
    const byKind = new Map(
      definitions.map((definition) => [definition.descriptor.kind, definition]),
    );
    return SandboxDrivers.of({ list: definitions, get: (kind) => byKind.get(kind) });
  }),
);

export const layerRoutes = Layer.effect(
  SandboxRoutes,
  SshRoute.make.pipe(Effect.map((ssh) => new Map([[ssh.kind, ssh]]))),
);
