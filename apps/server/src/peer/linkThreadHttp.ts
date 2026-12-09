import {
  isPeerLinkThreadCommand,
  OrchestrationV2Command,
  OrchestrationV2GetTurnItemResult,
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ThreadStreamItem,
  PEER_LINK_THREAD_COMMAND_ROUTE,
  PEER_LINK_THREAD_HISTORY_ROUTE,
  PEER_LINK_THREAD_ITEM_ROUTE,
  PEER_LINK_THREAD_STREAM_ROUTE,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import { eventStreamResponse } from "../eventStreamResponse.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { isProviderSignOutPrompt } from "../orchestration-v2/CommandPolicy.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadMessageIntake from "../orchestration-v2/ThreadMessageIntake.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as ServerSettings from "../serverSettings.ts";
import { subscribeOrchestrationV2Thread } from "../ws.ts";

/** How soon an open stream ends after its link is revoked here or the beta is turned off. */
const ACCESS_RECHECK_INTERVAL = Duration.seconds(30);
const NO_STORE = { "cache-control": "no-store" };

// The owner's thread types hold DateTime values; the JSON codec writes them as strings.
const encodeStreamItem = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ThreadStreamItem)),
);
const encodeHistoryPage = Schema.encodeEffect(Schema.toCodecJson(OrchestrationV2ThreadHistoryPage));
const encodeItem = Schema.encodeEffect(Schema.toCodecJson(OrchestrationV2GetTurnItemResult));
const decodeCommand = Schema.decodeUnknownEffect(Schema.toCodecJson(OrchestrationV2Command));

const refusal = (status: number, error: string) =>
  HttpServerResponse.jsonUnsafe({ error }, { status, headers: NO_STORE });

/**
 * Admits a peer link's session, as `/mcp` does: no browser origin, the link's own bearer, and the
 * Linked environments beta on here. Every access level may read, as each reads through `/mcp`.
 */
const admitLink = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (request.headers.origin !== undefined) return refusal(403, "origin_not_allowed");
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const settings = yield* ServerSettings.ServerSettingsService;
  const linksEnabled = settings.getSettings.pipe(
    Effect.map((current) => current.linkedEnvironmentsEnabled),
    Effect.orElseSucceed(() => false),
  );
  // Verifying renews the link's session, as each `/mcp` call does.
  const verify = auth.authenticateMcpClient(request).pipe(Effect.option);
  const client = yield* verify;
  if (client._tag === "None") return refusal(401, "unauthorized");
  if (!client.value.peerLink) return refusal(403, "not_a_link_session");
  if (!(yield* linksEnabled)) return refusal(403, "linked_environments_off");
  const params = new URLSearchParams(request.url.split("?", 2)[1] ?? "");
  const threadId = params.get("thread");
  if (!threadId) return refusal(400, "invalid_request");
  const threads = yield* ThreadManagement.ThreadManagementService;
  const shell = yield* threads.getThreadShell(ThreadId.make(threadId)).pipe(Effect.option);
  if (shell._tag === "None") return refusal(500, "thread_read_failed");
  if (shell.value === null || shell.value.deletedAt !== null) {
    return refusal(404, "thread_not_found");
  }
  return {
    threadId: shell.value.id,
    shell: shell.value,
    client: client.value,
    params,
    linkExpiresAt: client.value.linkExpiresAt,
    /** Completes once the link's session or the beta no longer admits it. */
    revoked: Effect.all([verify, linksEnabled]).pipe(
      Effect.repeat({
        schedule: Schedule.spaced(ACCESS_RECHECK_INTERVAL),
        until: ([current, enabled]) => current._tag === "None" || !enabled,
      }),
    ),
  };
});

const withLinkExpiry = (
  response: HttpServerResponse.HttpServerResponse,
  linkExpiresAt: DateTime.Utc | undefined,
) =>
  linkExpiresAt === undefined
    ? response
    : HttpServerResponse.setHeader(
        response,
        McpInvocationContext.LINK_EXPIRES_AT_HEADER,
        DateTime.formatIso(linkExpiresAt),
      );

// The owner's thread subscription with a bounded snapshot: the same items, in the same order.
const streamRoute = HttpRouter.add(
  "GET",
  PEER_LINK_THREAD_STREAM_ROUTE,
  Effect.gen(function* () {
    const admitted = yield* admitLink;
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    const items = yield* subscribeOrchestrationV2Thread({
      threadId: admitted.threadId,
      acceptBoundedSnapshot: true,
      ...(admitted.params.get("compactTurnItems") === "1" ? { acceptCompactTurnItems: true } : {}),
      ...(admitted.params.get("dedupeBodies") === "1" ? { acceptDedupedBodies: true } : {}),
      ...(admitted.params.get("compactIds") === "1" ? { acceptCompactIds: true } : {}),
    }).pipe(Effect.option);
    if (items._tag === "None") return refusal(500, "thread_read_failed");
    return withLinkExpiry(
      eventStreamResponse(
        items.value.pipe(
          // A failed read closes the response; the linking environment reports it and reconnects.
          Stream.catchCause(() => Stream.empty),
          Stream.interruptWhen(admitted.revoked),
        ),
        encodeStreamItem,
      ),
      admitted.linkExpiresAt,
    );
  }),
);

const historyRoute = HttpRouter.add(
  "GET",
  PEER_LINK_THREAD_HISTORY_ROUTE,
  Effect.gen(function* () {
    const admitted = yield* admitLink;
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    const cursor = admitted.params.get("cursor");
    if (!cursor) return refusal(400, "invalid_request");
    const threads = yield* ThreadManagement.ThreadManagementService;
    const compactIds = admitted.params.get("compactIds") === "1";
    const body = yield* threads.getThreadHistoryPage(admitted.threadId, cursor).pipe(
      Effect.map((page) => (compactIds ? { ...page, idTable: true as const } : page)),
      Effect.flatMap(encodeHistoryPage),
      Effect.option,
    );
    if (body._tag === "None") return refusal(500, "thread_read_failed");
    return withLinkExpiry(
      HttpServerResponse.jsonUnsafe(body.value, { headers: NO_STORE }),
      admitted.linkExpiresAt,
    );
  }),
);

const itemRoute = HttpRouter.add(
  "GET",
  PEER_LINK_THREAD_ITEM_ROUTE,
  Effect.gen(function* () {
    const admitted = yield* admitLink;
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    const itemId = admitted.params.get("item");
    if (!itemId) return refusal(400, "invalid_request");
    const threads = yield* ThreadManagement.ThreadManagementService;
    const body = yield* threads
      .getTurnItem({ threadId: admitted.threadId, itemId: TurnItemId.make(itemId) })
      .pipe(Effect.flatMap(encodeItem), Effect.option);
    if (body._tag === "None") return refusal(500, "thread_read_failed");
    return withLinkExpiry(
      HttpServerResponse.jsonUnsafe(body.value, { headers: NO_STORE }),
      admitted.linkExpiresAt,
    );
  }),
);

/** The linked environment's refusal of a command it took, in words the client shows. */
const commandRefused = (message: string) =>
  HttpServerResponse.jsonUnsafe(
    { error: "command_refused", message },
    { status: 409, headers: NO_STORE },
  );

/**
 * A send, answer or stop from a client of the linking environment, held to the link's access as
 * its agents' calls are: none when read-only, and below full access only on threads it started.
 */
const commandRoute = HttpRouter.add(
  "POST",
  PEER_LINK_THREAD_COMMAND_ROUTE,
  Effect.gen(function* () {
    const admitted = yield* admitLink;
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const decoded = yield* request.json.pipe(Effect.flatMap(decodeCommand), Effect.option);
    if (decoded._tag === "None") return refusal(400, "invalid_request");
    const command = decoded.value;
    if (!isPeerLinkThreadCommand(command)) {
      return commandRefused(
        "This environment takes only messages without attachments, answers and stops over a link.",
      );
    }
    // The link was admitted for the thread in the query; the command must be for that one.
    if (command.threadId !== admitted.threadId) return refusal(400, "invalid_request");
    const { access, label } = admitted.client;
    if (access === "read-only") {
      return commandRefused(
        `The link from ${label} can only read here. Link it again with more access to send to its threads.`,
      );
    }
    if (
      access !== "full-access" &&
      admitted.shell.linkOrigin?.sessionId !== admitted.client.sessionId
    ) {
      return commandRefused(`The link from ${label} may change only threads it started here.`);
    }
    // A link never manages providers here, so it cannot sign this environment's agents out.
    if (command.type === "message.dispatch" && isProviderSignOutPrompt(command)) {
      return commandRefused("Sign agents out on this environment itself, not over a link.");
    }
    const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
    const intakeContext = yield* Effect.context<
      | ThreadManagement.ThreadManagementService
      | DocumentText.DocumentText
      | FileSystem.FileSystem
      | ServerConfig.ServerConfig
    >();
    const dispatched = yield* startup
      .enqueueCommand(
        ThreadMessageIntake.dispatchCommand(
          ThreadManagement.withCreationProvenance(command, {
            createdBy: "user",
            creationSource: "creationSource" in command ? command.creationSource : "server",
          }),
          { managesProviders: false },
        ).pipe(Effect.provide(intakeContext)),
      )
      .pipe(Effect.result);
    if (dispatched._tag === "Failure") {
      return commandRefused(
        userFacingDispatchErrorMessage(dispatched.failure) ??
          "This environment could not run the command.",
      );
    }
    return withLinkExpiry(
      HttpServerResponse.jsonUnsafe(
        { sequence: dispatched.success.sequence },
        { headers: NO_STORE },
      ),
      admitted.linkExpiresAt,
    );
  }),
);

/** What an environment serves of its threads to the environments linked to it. */
export const layer = Layer.mergeAll(streamRoute, historyRoute, itemRoute, commandRoute);
