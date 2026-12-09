import { useAtomValue } from "@effect/atom-react";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import {
  createSandboxEnvironmentAtoms,
  createSandboxVmRowsAtom,
} from "@t3tools/client-runtime/state/sandboxes";
import type { EnvironmentId, SandboxProvidersResult } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { environmentCatalog } from "./environments.ts";
import { environmentServerConfigsAtom } from "./threadList.ts";
import { environmentThreadShells } from "./threads.ts";

export const sandboxEnvironment = createSandboxEnvironmentAtoms(connectionAtomRuntime);

// A sandbox is a linked environment, so only a host that offers links can own one.
const sandboxHostIdsAtom = Atom.make((get) => {
  const configs = get(environmentServerConfigsAtom);
  return Array.from(enabledEnvironmentIds(get(environmentCatalog.catalogValueAtom))).filter((id) =>
    offersLinkedEnvironments(configs.get(id)),
  );
}).pipe(Atom.withLabel("sandboxes:host-ids"));

export const sandboxVmRowsAtom = createSandboxVmRowsAtom({
  environmentIdsAtom: sandboxHostIdsAtom,
  list: sandboxEnvironment.list,
  threadShellAtom: environmentThreadShells.threadShellAtom,
});

const NO_PROVIDERS = Atom.make(AsyncResult.initial<SandboxProvidersResult, never>(false));

/**
 * Whether `environmentId` can start a sandbox for a thread from this app: it may move threads,
 * and it answers with at least one enabled provider. Older hosts fail the read and offer none.
 */
export function useOffersSandboxes(environmentId: EnvironmentId | null): boolean {
  const permitted = useAtomValue(sandboxEnvironment.create.permissionAtom(environmentId));
  const canLink = useAtomValue(environmentServerConfigsAtom, (configs) =>
    offersLinkedEnvironments(environmentId === null ? undefined : configs.get(environmentId)),
  );
  const offered = useAtomValue(
    environmentId === null || !permitted || !canLink
      ? NO_PROVIDERS
      : sandboxEnvironment.providers({ environmentId, input: {} }),
    (result) =>
      AsyncResult.getOrElse(result, () => null)?.providers.some((provider) => provider.enabled) ===
      true,
  );
  return permitted && canLink && offered;
}

/**
 * Whether the thread `environmentId` holds is a sandbox `viaEnvironmentId` owns and reaches only
 * itself, so this app sends to it through that host rather than reading it only.
 */
export function useIsHostForwardedSandboxThread(
  environmentId: EnvironmentId,
  viaEnvironmentId: EnvironmentId,
): boolean {
  return useAtomValue(sandboxVmRowsAtom, (rows) =>
    rows.some(
      (row) =>
        row.hostEnvironmentId === viaEnvironmentId &&
        row.record.environmentId === environmentId &&
        row.record.reach !== "direct",
    ),
  );
}
