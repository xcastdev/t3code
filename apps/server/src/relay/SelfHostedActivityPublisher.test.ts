// @effect-diagnostics nodeBuiltinImport:off -- The transport case owns a loopback HTTPS NDJSON relay.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttps from "node:https";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId, type ExternalNotificationEvent } from "@t3tools/contracts";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import { SELF_HOSTED_RELAY_PUBLISHER_FINGERPRINT_HEADER } from "@t3tools/contracts/selfHostedRelayForwarding";
import type {
  SelfHostedRelayActivityPublisherFrame,
  SelfHostedRelayActivityPublisherReply,
  SelfHostedRelayActivitySnapshotFrame,
} from "@t3tools/contracts/selfHostedRelayActivity";
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";

import { serveLoopback } from "./fixtures/p1bIngress.testkit.ts";
import * as Publisher from "./SelfHostedActivityPublisher.ts";

const environmentId = EnvironmentId.make("environment-test");
const accepted = (generation = 1): SelfHostedRelayActivityPublisherReply => ({
  version: 1,
  status: "accepted",
  generation,
});

const state = (
  thread: string,
  overrides: Partial<RelayAgentActivityState> = {},
): RelayAgentActivityState => ({
  environmentId,
  threadId: ThreadId.make(thread),
  projectTitle: "Project",
  threadTitle: `Thread ${thread}`,
  phase: "running",
  headline: "Working",
  modelTitle: "Model",
  updatedAt: "2026-11-25T00:00:00.000Z",
  deepLink: `t3://threads/${thread}`,
  ...overrides,
});

const occurrence = (id: string): ExternalNotificationEvent => ({
  environmentId,
  environmentName: "Workstation",
  eventType: "needs-approval",
  occurrenceId: id,
  timestamp: "2026-11-25T00:00:00.000Z",
  title: "Approval required",
  threadId: "a",
});

type Frame = SelfHostedRelayActivitySnapshotFrame | SelfHostedRelayActivityPublisherFrame;

interface FakeConnection {
  readonly frames: Queue.Queue<Frame>;
  readonly replies: Queue.Queue<
    SelfHostedRelayActivityPublisherReply,
    Publisher.SelfHostedActivityPublisherError
  >;
  readonly closed: Deferred.Deferred<void>;
}

// Each connect opens an in-memory stream; `frames` capacity models a relay that reads slowly.
const fakeRelay = () =>
  Effect.gen(function* () {
    let gate: Deferred.Deferred<void> | undefined;
    const blockedSends = yield* Queue.unbounded<void>();
    const connections = yield* Queue.unbounded<FakeConnection>();
    const attempts = yield* Queue.unbounded<number>();
    let attempt = 0;
    let refuse = false;
    const connect: Publisher.ActivityConnect = Effect.gen(function* () {
      yield* Queue.offer(attempts, ++attempt);
      if (refuse) {
        return yield* new Publisher.SelfHostedActivityPublisherError({ reason: "transport" });
      }
      const connection: FakeConnection = {
        frames: yield* Queue.unbounded<Frame>(),
        replies: yield* Queue.unbounded<
          SelfHostedRelayActivityPublisherReply,
          Publisher.SelfHostedActivityPublisherError
        >(),
        closed: yield* Deferred.make<void>(),
      };
      yield* Effect.addFinalizer(() => Deferred.succeed(connection.closed, undefined));
      yield* Queue.offer(connections, connection);
      return {
        send: (frame) =>
          Effect.suspend(() =>
            gate === undefined
              ? Effect.void
              : Queue.offer(blockedSends, undefined).pipe(Effect.andThen(Deferred.await(gate))),
          ).pipe(Effect.andThen(Queue.offer(connection.frames, frame)), Effect.asVoid),
        next: Queue.take(connection.replies),
      };
    });
    return {
      connect,
      connections,
      attempts,
      blockedSends,
      // Holds every later write until the returned deferred completes.
      pauseSends: Effect.gen(function* () {
        const next = yield* Deferred.make<void>();
        gate = next;
        return next;
      }),
      setRefuse: (value: boolean) =>
        Effect.sync(() => {
          refuse = value;
        }),
    };
  });

const startPublisher = (options: { readonly caughtUp?: boolean } = {}) =>
  Effect.gen(function* () {
    const relay = yield* fakeRelay();
    const feed = yield* Publisher.makeFeed;
    if (options.caughtUp !== false) yield* feed.markCaughtUp;
    const fiber = yield* Publisher.run({
      environmentId,
      environmentName: Effect.succeed("Workstation"),
      feed,
      connect: relay.connect,
    }).pipe(Effect.provide(SecureRandom.layerWebCrypto), Effect.forkScoped);
    const acceptNext = Effect.fnUntraced(function* (generation = 1) {
      const connection = yield* Queue.take(relay.connections);
      const snapshot = yield* Queue.take(connection.frames);
      yield* Queue.offer(connection.replies, accepted(generation));
      return { connection, snapshot };
    });
    return { relay, feed, fiber, acceptNext };
  });

const snapshotOf = (frame: Frame) => {
  if (frame.kind !== "snapshot") throw new Error(`Expected a snapshot, got ${frame.kind}`);
  return frame;
};

it.effect("connects with a snapshot, then streams diffs and occurrences in sequence", () =>
  Effect.gen(function* () {
    const { feed, acceptNext } = yield* startPublisher();
    yield* feed.setThread(ThreadId.make("a"), state("a"));
    // Startup catch-up states, including a terminal one, arrive only as snapshot rows.
    yield* feed.setThread(ThreadId.make("b"), state("b", { phase: "completed" }));
    const { connection, snapshot } = yield* acceptNext();
    const first = snapshotOf(snapshot);
    expect(first).toMatchObject({
      version: 1,
      environmentId,
      environmentName: "Workstation",
      sequence: 0,
    });
    expect(first.activities.map((row) => row.threadId)).toEqual(["a", "b"]);

    yield* feed.setThread(ThreadId.make("a"), state("a", { phase: "waiting_for_approval" }));
    yield* feed.setThread(ThreadId.make("b"), null);
    yield* feed.offerOccurrence(occurrence("approval-1"));
    const change = yield* Queue.take(connection.frames);
    const live = yield* Queue.take(connection.frames);
    expect(change).toEqual({
      version: 1,
      kind: "change",
      epoch: first.epoch,
      sequence: 1,
      upserts: [state("a", { phase: "waiting_for_approval" })],
      removes: ["b"],
    });
    expect(live).toEqual({
      version: 1,
      kind: "occurrence",
      epoch: first.epoch,
      sequence: 2,
      event: occurrence("approval-1"),
    });

    // An unchanged write produces no frame.
    yield* feed.setThread(ThreadId.make("a"), state("a", { phase: "waiting_for_approval" }));
    yield* TestClock.adjust("20 seconds");
    expect(yield* Queue.take(connection.frames)).toEqual({
      version: 1,
      kind: "renew",
      epoch: first.epoch,
      sequence: 3,
    });
  }).pipe(Effect.scoped),
);

it.effect("renews every 20 seconds of silence", () =>
  Effect.gen(function* () {
    const { acceptNext } = yield* startPublisher();
    const { connection, snapshot } = yield* acceptNext();
    yield* TestClock.adjust("19 seconds");
    expect(Option.isNone(yield* Queue.poll(connection.frames))).toBe(true);
    yield* TestClock.adjust("1 second");
    expect(yield* Queue.take(connection.frames)).toMatchObject({ kind: "renew", sequence: 1 });
    yield* TestClock.adjust("20 seconds");
    expect(yield* Queue.take(connection.frames)).toMatchObject({
      kind: "renew",
      epoch: snapshotOf(snapshot).epoch,
      sequence: 2,
    });
  }).pipe(Effect.scoped),
);

it.effect("reconnects after an error frame or stream end with a fresh epoch and snapshot", () =>
  Effect.gen(function* () {
    const { feed, acceptNext } = yield* startPublisher();
    yield* feed.setThread(ThreadId.make("a"), state("a"));
    const firstStream = yield* acceptNext();
    yield* Queue.offer(firstStream.connection.replies, { version: 1, error: "out_of_order" });
    yield* Deferred.await(firstStream.connection.closed);
    // Occurrences while disconnected are live-only and dropped.
    yield* feed.offerOccurrence(occurrence("missed"));
    yield* TestClock.adjust("1 second");

    const secondStream = yield* acceptNext(2);
    const second = snapshotOf(secondStream.snapshot);
    expect(second.epoch).not.toBe(snapshotOf(firstStream.snapshot).epoch);
    expect(second.activities).toEqual([state("a")]);

    // Clearing every row while disconnected still sends an empty snapshot, which clears the relay.
    yield* Queue.failCause(
      secondStream.connection.replies,
      Cause.fail(new Publisher.SelfHostedActivityPublisherError({ reason: "closed" })),
    );
    yield* Deferred.await(secondStream.connection.closed);
    yield* feed.setThread(ThreadId.make("a"), null);
    yield* TestClock.adjust("1 second");
    const thirdStream = yield* acceptNext(3);
    expect(snapshotOf(thirdStream.snapshot)).toMatchObject({ sequence: 0, activities: [] });
    yield* TestClock.adjust("20 seconds");
    expect(yield* Queue.take(thirdStream.connection.frames)).toMatchObject({
      kind: "renew",
      sequence: 1,
    });
  }).pipe(Effect.scoped),
);

it.effect("backs off between failed connects and resets after acceptance", () =>
  Effect.gen(function* () {
    const { relay, acceptNext } = yield* startPublisher();
    yield* relay.setRefuse(true);
    // The publisher fiber has not run yet, so its first connect is refused too.
    expect(yield* Queue.take(relay.attempts)).toBe(1);
    const expectAttemptAfter = Effect.fnUntraced(function* (delayMs: number) {
      yield* TestClock.adjust(delayMs - 1);
      expect(Option.isNone(yield* Queue.poll(relay.attempts))).toBe(true);
      yield* TestClock.adjust(1);
      yield* Queue.take(relay.attempts);
    });
    for (const delay of [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]) {
      yield* expectAttemptAfter(delay);
    }
    yield* relay.setRefuse(false);
    yield* TestClock.adjust(30_000);
    yield* Queue.take(relay.attempts);
    const stream = yield* acceptNext();
    yield* Queue.offer(stream.connection.replies, { version: 1, error: "superseded" });
    yield* Deferred.await(stream.connection.closed);
    yield* relay.setRefuse(true);
    yield* expectAttemptAfter(1_000);
  }).pipe(Effect.scoped),
);

it.effect("coalesces changes behind a slow relay and bounds pending occurrences", () =>
  Effect.gen(function* () {
    const { relay, feed, acceptNext } = yield* startPublisher();
    const { connection } = yield* acceptNext();
    const release = yield* relay.pauseSends;
    yield* feed.setThread(ThreadId.make("a"), state("a"));
    // The relay stops reading while the first change is in flight.
    yield* Queue.take(relay.blockedSends);
    yield* feed.setThread(ThreadId.make("b"), state("b"));
    for (let index = 0; index < 40; index++) {
      yield* feed.offerOccurrence(occurrence(`burst-${index}`));
    }
    yield* feed.setThread(ThreadId.make("c"), state("c"));
    yield* feed.setThread(ThreadId.make("b"), null);
    yield* Deferred.succeed(release, undefined);

    const frames: Frame[] = [];
    for (let index = 0; index < 34; index++) frames.push(yield* Queue.take(connection.frames));
    expect(frames.map((frame) => frame.sequence)).toEqual(frames.map((_, index) => index + 1));
    expect(frames[0]).toMatchObject({ kind: "change", upserts: [state("a")], removes: [] });
    // At most 32 occurrences wait for a slow relay; the rest of the burst is dropped.
    expect(frames.slice(1, 33).every((frame) => frame.kind === "occurrence")).toBe(true);
    // The backlog collapses into one diff; nothing for "b" is sent because the relay never had it.
    expect(frames[33]).toMatchObject({ kind: "change", upserts: [state("c")], removes: [] });
    yield* TestClock.adjust("20 seconds");
    expect(yield* Queue.take(connection.frames)).toMatchObject({ kind: "renew", sequence: 35 });
  }).pipe(Effect.scoped),
);

it.effect("reconnects when the relay goes silent past the heartbeat deadline", () =>
  Effect.gen(function* () {
    const { acceptNext } = yield* startPublisher();
    const { connection } = yield* acceptNext();
    yield* TestClock.adjust("40 seconds");
    yield* Queue.offer(connection.replies, { version: 1, status: "heartbeat" });
    // The heartbeat restarts the 50 second deadline.
    yield* TestClock.adjust("49 seconds");
    expect(yield* Deferred.isDone(connection.closed)).toBe(false);
    yield* TestClock.adjust("1 second");
    expect(yield* Deferred.isDone(connection.closed)).toBe(true);
    yield* TestClock.adjust("1 second");
    expect(snapshotOf((yield* acceptNext(2)).snapshot).sequence).toBe(0);
  }).pipe(Effect.scoped),
);

it.effect("holds the first snapshot until startup catch-up has filled the feed", () =>
  Effect.gen(function* () {
    const { relay, feed, acceptNext } = yield* startPublisher({ caughtUp: false });
    yield* TestClock.adjust("1 second");
    expect(Option.isNone(yield* Queue.poll(relay.attempts))).toBe(true);
    yield* feed.setThread(ThreadId.make("a"), state("a"));
    yield* feed.markCaughtUp;
    const { connection, snapshot } = yield* acceptNext();
    expect(snapshotOf(snapshot).activities).toEqual([state("a")]);
    expect(Option.isNone(yield* Queue.poll(connection.frames))).toBe(true);
  }).pipe(Effect.scoped),
);

it.effect("publishes without catch-up once the bounded wait elapses", () =>
  Effect.gen(function* () {
    const { relay, acceptNext } = yield* startPublisher({ caughtUp: false });
    yield* TestClock.adjust("14 seconds");
    expect(Option.isNone(yield* Queue.poll(relay.attempts))).toBe(true);
    yield* TestClock.adjust("1 second");
    expect(snapshotOf((yield* acceptNext()).snapshot).activities).toEqual([]);
  }).pipe(Effect.scoped),
);

it.effect("drops terminal rows past the display window and caps live rows first", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-25T00:20:00.000Z"));
    const { feed, acceptNext } = yield* startPublisher({ caughtUp: false });
    // Older than the 15 minute terminal window: never published.
    yield* feed.setThread(ThreadId.make("old"), state("old", { phase: "completed" }));
    yield* feed.setThread(
      ThreadId.make("recent"),
      state("recent", { phase: "failed", updatedAt: "2026-11-25T00:19:00.000Z" }),
    );
    // A long-waiting thread outranks newer completions when the wire cap applies.
    yield* feed.setThread(
      ThreadId.make("waiting"),
      state("waiting", { phase: "waiting_for_approval", updatedAt: "2026-11-24T00:00:00.000Z" }),
    );
    for (let index = 0; index < 256; index++) {
      yield* feed.setThread(
        ThreadId.make(`done-${index}`),
        state(`done-${index}`, { phase: "completed", updatedAt: "2026-11-25T00:19:30.000Z" }),
      );
    }
    yield* feed.markCaughtUp;
    const { connection, snapshot } = yield* acceptNext();
    const ids = snapshotOf(snapshot).activities.map((row) => row.threadId);
    expect(ids).toHaveLength(256);
    expect(ids[0]).toBe("waiting");
    expect(ids).not.toContain("old");
    expect(ids).not.toContain("recent");

    // Rows that age out while connected are removed from the relay.
    // Heartbeats keep the stream inside its reply deadline meanwhile.
    for (let step = 0; step < 45; step++) {
      yield* TestClock.adjust("20 seconds");
      yield* Queue.offer(connection.replies, { version: 1, status: "heartbeat" });
    }
    let frame = yield* Queue.take(connection.frames);
    while (frame.kind === "renew") frame = yield* Queue.take(connection.frames);
    expect(frame).toMatchObject({ kind: "change", upserts: [] });
    expect(frame.kind === "change" && new Set(frame.removes)).toEqual(new Set(ids.slice(1)));
  }).pipe(Effect.scoped),
);

const relayCredentials = {
  key: NodeFS.readFileSync(new URL("../peer/fixtures/localhost-key.pem", import.meta.url)),
  cert: NodeFS.readFileSync(new URL("../peer/fixtures/localhost-cert.pem", import.meta.url)),
};
const otherCert = NodeFS.readFileSync(
  new URL("./fixtures/p1b-ingress-client-cert.pem", import.meta.url),
);
const fingerprint = new NodeCrypto.X509Certificate(relayCredentials.cert).fingerprint256;

it.live("streams NDJSON frames over the pinned control transport", () =>
  Effect.gen(function* () {
    const received = Promise.withResolvers<{
      readonly method: string | undefined;
      readonly url: string | undefined;
      readonly authorization: string | undefined;
      readonly fingerprint: string | string[] | undefined;
      readonly contentType: string | undefined;
      readonly firstLine: string;
    }>();
    const origin = yield* serveLoopback(
      NodeHttps.createServer(relayCredentials, (request, response) => {
        let buffered = "";
        request.setEncoding("utf8");
        request.on("data", (chunk: string) => {
          buffered += chunk;
          const newline = buffered.indexOf("\n");
          if (newline === -1) return;
          received.resolve({
            method: request.method,
            url: request.url,
            authorization: request.headers.authorization,
            fingerprint: request.headers[SELF_HOSTED_RELAY_PUBLISHER_FINGERPRINT_HEADER],
            contentType: request.headers["content-type"],
            firstLine: buffered.slice(0, newline),
          });
          response.writeHead(200, { "content-type": "application/x-ndjson" });
          response.write('{"version":1,"status":"accepted","generation":7}\n');
          response.end('{"version":1,"error":"lease_expired"}\n');
        });
      }),
    );
    const connection = yield* Publisher.connectHttps({
      controlOrigin: origin.replace("127.0.0.1", "localhost"),
      controlCa: relayCredentials.cert,
      controlFingerprint: fingerprint,
      publisherCredential: "fixture-publisher",
      environmentId,
      relay: { cert: otherCert },
    });
    const snapshot: SelfHostedRelayActivitySnapshotFrame = {
      version: 1,
      kind: "snapshot",
      environmentId,
      environmentName: "Workstation",
      epoch: "00000000-0000-4000-8000-000000000000",
      sequence: 0,
      activities: [state("a")],
    };
    yield* connection.send(snapshot);
    expect(yield* connection.next).toEqual(accepted(7));
    expect(yield* connection.next).toEqual({ version: 1, error: "lease_expired" });
    expect((yield* Effect.flip(connection.next)).reason).toBe("closed");
    const observed = yield* Effect.promise(() => received.promise);
    expect(observed).toMatchObject({
      method: "POST",
      url: `${Publisher.SELF_HOSTED_ACTIVITY_PUBLISHER_PATH}/${environmentId}`,
      fingerprint: new NodeCrypto.X509Certificate(otherCert).fingerprint256,
      authorization: "Bearer fixture-publisher",
      contentType: "application/x-ndjson",
    });
    expect(JSON.parse(observed.firstLine)).toEqual(snapshot);
  }).pipe(Effect.scoped),
);

it.live("refuses a control origin whose certificate pin differs before sending a request", () =>
  Effect.gen(function* () {
    let requests = 0;
    const origin = yield* serveLoopback(
      NodeHttps.createServer(relayCredentials, (_request, response) => {
        requests++;
        response.writeHead(403).end();
      }),
    );
    const connection = yield* Publisher.connectHttps({
      controlOrigin: origin.replace("127.0.0.1", "localhost"),
      controlCa: relayCredentials.cert,
      controlFingerprint: new NodeCrypto.X509Certificate(otherCert).fingerprint256,
      publisherCredential: "fixture-publisher",
      environmentId,
      relay: { cert: otherCert },
    });
    expect((yield* Effect.flip(connection.next)).reason).toBe("tls");
    expect(requests).toBe(0);
  }).pipe(Effect.scoped),
);

it.effect("stops when interrupted", () =>
  Effect.gen(function* () {
    const { fiber, acceptNext } = yield* startPublisher();
    const { connection } = yield* acceptNext();
    yield* Fiber.interrupt(fiber);
    yield* Deferred.await(connection.closed);
  }).pipe(Effect.scoped),
);
