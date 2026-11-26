// @effect-diagnostics nodeBuiltinImport:off -- The publisher shares the connector's pinned HTTPS control transport.
import * as NodeCrypto from "node:crypto";
import type * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import type { EnvironmentId, ExternalNotificationEvent, ThreadId } from "@t3tools/contracts";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import { SELF_HOSTED_RELAY_PUBLISHER_FINGERPRINT_HEADER } from "@t3tools/contracts/selfHostedRelayForwarding";
import {
  SELF_HOSTED_RELAY_ACTIVITY_MAX_THREADS,
  SELF_HOSTED_RELAY_ACTIVITY_RENEW_MS,
  SelfHostedRelayActivityPublisherFrame,
  SelfHostedRelayActivityPublisherReply,
  SelfHostedRelayActivitySnapshotFrame,
} from "@t3tools/contracts/selfHostedRelayActivity";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import * as ServerActivation from "../serverActivation.ts";
import { controlTransport } from "./SelfHostedRelayConnector.ts";
import type { SelfHostedRelayConnectorConfig } from "./SelfHostedRelayForwardingConfig.ts";

export const SELF_HOSTED_ACTIVITY_PUBLISHER_PATH = "/api/self-hosted-relay/v1/activity/publisher";
const OCCURRENCE_BUFFER = 32;
const REPLY_MAX_BYTES = 1024;
const BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000] as const;
// The relay heartbeats every renew interval; a longer silence means the path is gone.
const REPLY_DEADLINE_MS = SELF_HOSTED_RELAY_ACTIVITY_RENEW_MS * 2.5;
// A broken startup catch-up must not keep the environment off the relay.
const CATCH_UP_WAIT_MS = 15_000;
// Matches relay-core's TERMINAL_AGENT_ACTIVITY_DISPLAY_TTL_MS; older terminal rows never render.
const TERMINAL_DISPLAY_MS = 15 * 60 * 1_000;

/** Local sink for resolved top-level thread states and newly committed live occurrences. */
export interface SelfHostedActivityFeedShape {
  readonly setThread: (
    threadId: ThreadId,
    state: RelayAgentActivityState | null,
  ) => Effect.Effect<void>;
  readonly offerOccurrence: (event: ExternalNotificationEvent) => Effect.Effect<void>;
  /** Startup catch-up has written its states; the first snapshot waits for this. */
  readonly markCaughtUp: Effect.Effect<void>;
}

/** Present only when the self-hosted relay connector is configured. */
export class SelfHostedActivityFeed extends Context.Reference<SelfHostedActivityFeedShape | null>(
  "t3/relay/SelfHostedActivityFeed",
  { defaultValue: () => null },
) {}

export class SelfHostedActivityPublisherError extends Schema.TaggedError<
  SelfHostedActivityPublisherError,
  { readonly brand: unique symbol }
>()("SelfHostedActivityPublisherError", {
  reason: Schema.Literals([
    "transport",
    "tls",
    "status",
    "protocol",
    "timeout",
    "closed",
    "rejected",
  ]),
  detail: Schema.optional(Schema.String),
}) {
  override get message(): string {
    return `Self-hosted relay activity publisher failed (${this.reason}${this.detail === undefined ? "" : `: ${this.detail}`}).`;
  }
}

const isPublisherError = Schema.is(SelfHostedActivityPublisherError);

type OutgoingFrame = SelfHostedRelayActivitySnapshotFrame | SelfHostedRelayActivityPublisherFrame;
type Reply = SelfHostedRelayActivityPublisherReply;
const encodeFrame = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Union([SelfHostedRelayActivitySnapshotFrame, SelfHostedRelayActivityPublisherFrame]),
  ),
);

export interface ActivityConnection {
  readonly send: (frame: OutgoingFrame) => Effect.Effect<void, SelfHostedActivityPublisherError>;
  /** The next relay reply; fails when the stream ends or breaks. */
  readonly next: Effect.Effect<Reply, SelfHostedActivityPublisherError>;
}

export type ActivityConnect = Effect.Effect<
  ActivityConnection,
  SelfHostedActivityPublisherError,
  Scope.Scope
>;

const isTerminal = (state: RelayAgentActivityState) =>
  state.phase === "completed" || state.phase === "failed";

export const makeFeed = Effect.gen(function* () {
  const states = new Map<ThreadId, RelayAgentActivityState>();
  const wake = yield* Queue.sliding<void>(1);
  const caughtUp = yield* Deferred.make<void>();
  // Null while no stream is accepted: occurrences are live-only and never wait for a reconnect.
  let occurrences: ExternalNotificationEvent[] | null = null;
  const signal = () => void Queue.offerUnsafe(wake, undefined);
  const prune = (nowMs: number) => {
    for (const [threadId, state] of states) {
      // NaN (unparseable) fails the comparison, so such terminal rows are dropped too.
      if (isTerminal(state) && !(nowMs - Date.parse(state.updatedAt) <= TERMINAL_DISPLAY_MS)) {
        states.delete(threadId);
      }
    }
  };
  return {
    setThread: (threadId: ThreadId, state: RelayAgentActivityState | null) =>
      Effect.map(Clock.currentTimeMillis, (nowMs) => {
        if (state === null ? states.delete(threadId) : (states.set(threadId, state), true)) {
          prune(nowMs);
          signal();
        }
      }),
    offerOccurrence: (event: ExternalNotificationEvent) =>
      Effect.sync(() => {
        if (occurrences === null || occurrences.length >= OCCURRENCE_BUFFER) return;
        occurrences.push(event);
        signal();
      }),
    markCaughtUp: Deferred.succeed(caughtUp, undefined).pipe(Effect.asVoid),
    awaitCaughtUp: Deferred.await(caughtUp),
    /** The rows the relay should hold now: expired terminal rows dropped, capped for the wire. */
    publishable: Effect.map(Clock.currentTimeMillis, (nowMs) => {
      prune(nowMs);
      return publishable(states);
    }),
    wake,
    openOccurrences: Effect.sync(() => {
      occurrences = [];
    }),
    closeOccurrences: Effect.sync(() => {
      occurrences = null;
    }),
    takeOccurrences: Effect.sync(() => occurrences?.splice(0) ?? []),
  } satisfies SelfHostedActivityFeedShape & Record<string, unknown>;
});
export type SelfHostedActivityFeedState = Effect.Success<typeof makeFeed>;

// The wire caps a stream at a fixed thread count; keep live threads, then the most recent.
function publishable(states: ReadonlyMap<ThreadId, RelayAgentActivityState>) {
  const values = [...states.values()];
  if (values.length > SELF_HOSTED_RELAY_ACTIVITY_MAX_THREADS) {
    values.sort(
      (left, right) =>
        Number(isTerminal(left)) - Number(isTerminal(right)) ||
        right.updatedAt.localeCompare(left.updatedAt),
    );
    values.length = SELF_HOSTED_RELAY_ACTIVITY_MAX_THREADS;
  }
  return new Map(values.map((state) => [state.threadId, state]));
}

function diff(
  sent: ReadonlyMap<ThreadId, RelayAgentActivityState>,
  next: ReadonlyMap<ThreadId, RelayAgentActivityState>,
) {
  const upserts = [...next.values()].filter((state) => {
    const previous = sent.get(state.threadId);
    return previous === undefined || JSON.stringify(previous) !== JSON.stringify(state);
  });
  const removes = [...sent.keys()].filter((threadId) => !next.has(threadId));
  return { upserts, removes };
}

const fail = (reason: SelfHostedActivityPublisherError["reason"], detail?: string) =>
  new SelfHostedActivityPublisherError(detail === undefined ? { reason } : { reason, detail });

export interface PublisherOptions {
  readonly environmentId: EnvironmentId;
  readonly environmentName: Effect.Effect<string>;
  readonly feed: SelfHostedActivityFeedState;
  readonly connect: ActivityConnect;
}

const session = Effect.fn("SelfHostedActivityPublisher.session")(function* (
  options: PublisherOptions,
  onAccepted: Effect.Effect<void>,
) {
  const { feed } = options;
  const random = yield* SecureRandom.SecureRandom;
  const environmentName = yield* options.environmentName;
  const connection = yield* options.connect;
  const epoch = yield* random.uuidV4();
  let sequence = 0;
  let lastSentAt = 0;
  const send = Effect.fnUntraced(function* (frame: OutgoingFrame) {
    yield* connection.send(frame).pipe(
      Effect.timeoutOrElse({
        duration: "10 seconds",
        orElse: () => Effect.fail(fail("timeout")),
      }),
    );
    lastSentAt = yield* Clock.currentTimeMillis;
  });

  // Clear the wake first: a change after this point is diffed against the snapshot.
  yield* Queue.clear(feed.wake);
  // Buffer occurrences from here on; they follow the acceptance and drop with this stream.
  yield* Effect.acquireRelease(feed.openOccurrences, () => feed.closeOccurrences);
  let sent = yield* feed.publishable;
  yield* send({
    version: 1,
    kind: "snapshot",
    environmentId: options.environmentId,
    environmentName,
    epoch,
    sequence: 0,
    activities: [...sent.values()],
  });
  const first = yield* connection.next.pipe(
    Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.fail(fail("timeout")) }),
  );
  if ("error" in first) return yield* fail("rejected", first.error);
  if (first.status !== "accepted") return yield* fail("protocol", "reply");
  yield* onAccepted;
  yield* Effect.logInfo("self-hosted relay activity publisher accepted", {
    generation: first.generation,
    activities: sent.size,
  });

  const sender = Effect.gen(function* () {
    while (true) {
      const remaining =
        lastSentAt + SELF_HOSTED_RELAY_ACTIVITY_RENEW_MS - (yield* Clock.currentTimeMillis);
      if (remaining <= 0) {
        yield* send({ version: 1, kind: "renew", epoch, sequence: ++sequence });
        continue;
      }
      yield* Queue.take(feed.wake).pipe(Effect.timeoutOption(remaining));
      // Diffing the latest map against what the relay holds coalesces any backlog of changes.
      const next = yield* feed.publishable;
      const { upserts, removes } = diff(sent, next);
      if (upserts.length > 0 || removes.length > 0) {
        yield* send({ version: 1, kind: "change", epoch, sequence: ++sequence, upserts, removes });
        sent = next;
      }
      for (const event of yield* feed.takeOccurrences) {
        yield* send({ version: 1, kind: "occurrence", epoch, sequence: ++sequence, event });
      }
    }
  });
  const reader = Effect.gen(function* () {
    while (true) {
      // Heartbeats only prove the path is alive; the deadline restarts with every reply.
      const reply = yield* connection.next.pipe(
        Effect.timeoutOrElse({
          duration: REPLY_DEADLINE_MS,
          orElse: () => Effect.fail(fail("timeout", "heartbeat")),
        }),
      );
      if ("error" in reply) return yield* fail("rejected", reply.error);
    }
  });
  return yield* Effect.raceFirst(sender, reader);
}, Effect.scoped);

/** Streams activity to the relay until interrupted, reconnecting with a fresh epoch and snapshot. */
export const run = Effect.fn("SelfHostedActivityPublisher.run")(function* (
  options: PublisherOptions,
) {
  // A snapshot sent before catch-up would clear the relay's rows inside their lease.
  const caughtUp = yield* options.feed.awaitCaughtUp.pipe(Effect.timeoutOption(CATCH_UP_WAIT_MS));
  if (Option.isNone(caughtUp)) {
    yield* Effect.logWarning("self-hosted relay activity publisher starting before catch-up");
  }
  let attempt = 0;
  while (true) {
    yield* session(
      options,
      Effect.sync(() => {
        attempt = 0;
      }),
    ).pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
        const error = Cause.squash(cause);
        return Effect.logWarning("self-hosted relay activity publisher disconnected", {
          reason: isPublisherError(error) ? error.message : "unexpected",
        });
      }),
    );
    const delay = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)]!;
    attempt += 1;
    yield* Effect.sleep(delay);
  }
});

/** Opens one NDJSON publisher stream over the connector's pinned control transport. */
export const connectHttps = Effect.fn("SelfHostedActivityPublisher.connectHttps")(function* (
  config: Pick<
    SelfHostedRelayConnectorConfig,
    "controlOrigin" | "controlCa" | "controlFingerprint" | "publisherCredential" | "environmentId"
  > & { readonly relay: Pick<SelfHostedRelayConnectorConfig["relay"], "cert"> },
): Effect.fn.Return<ActivityConnection, SelfHostedActivityPublisherError, Scope.Scope> {
  const replies = yield* Queue.make<Reply, SelfHostedActivityPublisherError>({ capacity: 8 });
  const close = (error: SelfHostedActivityPublisherError) =>
    void Queue.failCauseUnsafe(replies, Cause.fail(error));
  const control = controlTransport(config);
  const decodeReply = Schema.decodeUnknownOption(
    Schema.fromJsonString(SelfHostedRelayActivityPublisherReply),
  );
  const request = yield* Effect.acquireRelease(
    Effect.try({
      try: () =>
        NodeHttps.request(
          new URL(
            `${SELF_HOSTED_ACTIVITY_PUBLISHER_PATH}/${encodeURIComponent(config.environmentId)}`,
            config.controlOrigin,
          ),
          {
            ...control.options,
            method: "POST",
            headers: {
              authorization: `Bearer ${config.publisherCredential}`,
              [SELF_HOSTED_RELAY_PUBLISHER_FINGERPRINT_HEADER]: new NodeCrypto.X509Certificate(
                config.relay.cert,
              ).fingerprint256,
              "content-type": "application/x-ndjson",
            },
          },
        ),
      catch: () => fail("transport", "configuration"),
    }),
    (request) => Effect.sync(() => request.destroy()),
  );
  const onResponse = (response: NodeHttp.IncomingMessage) => {
    if (response.statusCode !== 200) {
      response.resume();
      return close(fail("status", String(response.statusCode ?? 0)));
    }
    if (response.headers["content-type"]?.split(";")[0]?.trim() !== "application/x-ndjson") {
      response.resume();
      return close(fail("protocol", "content-type"));
    }
    let buffered = "";
    response.setEncoding("utf8");
    response.on("data", (chunk: string) => {
      buffered += chunk;
      let newline = buffered.indexOf("\n");
      while (newline !== -1) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        const reply = decodeReply(line);
        if (Option.isNone(reply) || !Queue.offerUnsafe(replies, reply.value)) {
          return close(fail("protocol", "reply"));
        }
        newline = buffered.indexOf("\n");
      }
      if (buffered.length > REPLY_MAX_BYTES) close(fail("protocol", "reply"));
    });
    response.once("error", () => close(fail("transport")));
    response.once("close", () => close(fail("closed")));
  };
  request.once("response", onResponse);
  request.once("upgrade", (_response, socket) => {
    socket.destroy();
    close(fail("status", "upgrade"));
  });
  request.once("error", (error) =>
    close(fail(control.isTlsFailure(error, request) ? "tls" : "transport")),
  );
  return {
    send: (frame) =>
      encodeFrame(frame).pipe(
        Effect.mapError(() => fail("protocol", "frame")),
        Effect.flatMap((line) =>
          Effect.callback<void, SelfHostedActivityPublisherError>((resume) => {
            if (request.destroyed || request.writableEnded) {
              return resume(Effect.fail(fail("closed")));
            }
            request.write(`${line}\n`, (error) =>
              resume(error ? Effect.fail(fail("transport")) : Effect.void),
            );
          }),
        ),
      ),
    next: Queue.take(replies),
  };
});

/** Starts the publisher for a configured connector and returns the feed the environment writes to. */
export const start = Effect.fn("SelfHostedActivityPublisher.start")(function* (
  config: SelfHostedRelayConnectorConfig,
  environmentName: Effect.Effect<string>,
) {
  const feed = yield* makeFeed;
  const name = yield* Effect.cached(environmentName);
  yield* ServerActivation.forkParked(
    run({
      environmentId: config.environmentId,
      environmentName: name,
      feed,
      connect: connectHttps(config),
    }).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
  );
  return {
    setThread: feed.setThread,
    offerOccurrence: feed.offerOccurrence,
    markCaughtUp: feed.markCaughtUp,
  } satisfies SelfHostedActivityFeedShape;
});
