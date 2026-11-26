import type { EnvironmentId, ExternalNotificationEvent, ThreadId } from "@t3tools/contracts";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import {
  SELF_HOSTED_RELAY_ACTIVITY_LEASE_MS,
  SELF_HOSTED_RELAY_ACTIVITY_MAX_THREADS,
  SELF_HOSTED_RELAY_ACTIVITY_OCCURRENCE_FRESHNESS_MS,
  SelfHostedRelayActivityPublisherFrame,
  SelfHostedRelayActivitySnapshotFrame,
  type SelfHostedRelayActivityView,
} from "@t3tools/contracts/selfHostedRelayActivity";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { makeAggregateState } from "./RelayActivityAggregate.ts";
import { RelayAccessDeniedError, RelayInputError, RelayRuntime } from "./RelayRuntime.ts";

type RuntimeError = Effect.Error<ReturnType<RelayRuntime["Service"]["authorizeLive"]>>;

/** A live occurrence accepted from the publisher connection that currently owns its environment. */
export interface RelayActivityOccurrence {
  readonly environmentId: EnvironmentId;
  readonly generation: number;
  readonly receivedAt: number;
  readonly event: ExternalNotificationEvent;
}

/** An ordered change to one environment's activity, emitted after it is applied. */
export interface RelayActivityChange {
  readonly environmentId: EnvironmentId;
  readonly generation: number;
  /** `snapshot` replaces the environment's rows; `change` comes from a live delta; `expired` from lease loss. */
  readonly cause: "snapshot" | "change" | "expired";
  readonly upserts: ReadonlyArray<RelayAgentActivityState>;
  readonly removes: ReadonlyArray<ThreadId>;
  /** The rows these upserts and removes replaced, where they existed. */
  readonly previous: ReadonlyArray<RelayAgentActivityState>;
}

export interface RelayActivityPublisher {
  readonly generation: number;
  /** Aborts when the lease expires, a newer publisher supersedes this one, or the grant is revoked. */
  readonly signal: AbortSignal;
  readonly closeReason: () =>
    | "superseded"
    | "lease_expired"
    | "revoked"
    | "out_of_order"
    | undefined;
  /** Applies one decoded-or-raw follow-up frame in order. */
  readonly apply: (frame: unknown) => Effect.Effect<void, RelayInputError | RelayAccessDeniedError>;
}

export class RelayActivity extends Context.Service<
  RelayActivity,
  {
    /** Checks `environment.publish` up front, so a transport can refuse before reading a body. */
    readonly authorizePublisher: (
      credential: string,
      environmentId: EnvironmentId,
    ) => Effect.Effect<void, RuntimeError>;
    /** Authorizes `environment.publish`, applies the first (snapshot) frame and holds the lease. */
    readonly openPublisher: (
      credential: string,
      snapshot: unknown,
    ) => Effect.Effect<RelayActivityPublisher, RuntimeError, Scope.Scope>;
    /** Entitlement-filtered view for a device session holding `activity.read`. */
    readonly view: (credential: string) => Effect.Effect<SelfHostedRelayActivityView, RuntimeError>;
    /** Every applied change, across all environments. Consumers filter by entitlement themselves. */
    readonly changes: Stream.Stream<RelayActivityChange>;
    /** The same changes as a subscription a worker can drain without suspending. */
    readonly subscribeChanges: Effect.Effect<
      PubSub.Subscription<RelayActivityChange>,
      never,
      Scope.Scope
    >;
    /** Fresh live occurrences from current publisher generations only; never replayed. */
    readonly occurrences: Stream.Stream<RelayActivityOccurrence>;
    /** Whether `generation` still owns the environment: false after takeover, revocation or expiry. */
    readonly isCurrent: (environmentId: EnvironmentId, generation: number) => boolean;
    /** Whether a current publisher has snapshotted this environment since the relay started. */
    readonly hasSnapshot: (environmentId: EnvironmentId) => boolean;
    /** Current rows for these environments, unfiltered by entitlement. */
    readonly rows: (
      environmentIds: ReadonlyArray<EnvironmentId>,
    ) => ReadonlyArray<RelayAgentActivityState>;
  }
>()("@t3tools/relay-core/RelayActivity") {}

type CloseReason = NonNullable<ReturnType<RelayActivityPublisher["closeReason"]>>;

/** Publisher lifecycle and dropped-delivery facts for relay diagnostics. Never carries content. */
export type RelayActivityDiagnostic =
  | {
      readonly kind:
        | "publisher.accepted"
        | "publisher.superseded"
        | "publisher.expired"
        | "publisher.revoked"
        | "publisher.out_of_order";
      readonly environmentId: EnvironmentId;
      readonly generation: number;
    }
  | {
      readonly kind: "occurrence.dropped";
      readonly reason: "stale" | "generation" | "overflow";
      readonly environmentId: EnvironmentId;
      readonly generation: number;
    }
  | {
      readonly kind: "change.dropped";
      readonly environmentId: EnvironmentId;
      readonly generation: number;
    };

export interface RelayActivityOptions {
  /** Called synchronously; must not throw or block. */
  readonly onDiagnostic?: (diagnostic: RelayActivityDiagnostic) => void;
  /** Per-stream buffer for slow `changes`/`occurrences` consumers. Overflow drops the newest. */
  readonly streamCapacity?: number;
}

interface PublisherState {
  readonly environmentId: EnvironmentId;
  readonly generation: number;
  readonly epoch: string;
  readonly controller: AbortController;
  sequence: number;
  deadline: number;
  reason: CloseReason | undefined;
}

interface EnvironmentState {
  readonly publisher: PublisherState;
  readonly environmentName: string;
  rows: Map<ThreadId, RelayAgentActivityState>;
}

const decodeSnapshot = Schema.decodeUnknownEffect(SelfHostedRelayActivitySnapshotFrame);
const decodeFrame = Schema.decodeUnknownEffect(SelfHostedRelayActivityPublisherFrame);

const make = Effect.fn("RelayActivity.make")(function* (options: RelayActivityOptions) {
  const runtime = yield* RelayRuntime;
  const layerScope = yield* Effect.scope;
  const capacity = options.streamCapacity ?? 1024;
  const changes = yield* PubSub.dropping<RelayActivityChange>(capacity);
  const occurrences = yield* PubSub.dropping<RelayActivityOccurrence>(capacity);
  const report = options.onDiagnostic ?? (() => {});
  const environments = new Map<EnvironmentId, EnvironmentState>();
  const generations = new Map<EnvironmentId, number>();
  // Runtime shutdown aborts every live signal afterwards; that is not a revocation.
  let shuttingDown = false;
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      shuttingDown = true;
    }).pipe(Effect.andThen(PubSub.shutdown(changes)), Effect.andThen(PubSub.shutdown(occurrences))),
  );

  // Every state transition below runs synchronously so emitted changes follow applied order.
  const emitChange = (change: RelayActivityChange) => {
    if (!PubSub.publishUnsafe(changes, change)) {
      const { environmentId, generation } = change;
      report({ kind: "change.dropped", environmentId, generation });
    }
  };

  const close = (publisher: PublisherState, reason: CloseReason) => {
    if (publisher.controller.signal.aborted) return;
    publisher.reason = reason;
    publisher.controller.abort();
    if (reason === "superseded" || reason === "out_of_order") {
      const { environmentId, generation } = publisher;
      report({ kind: `publisher.${reason}`, environmentId, generation });
    }
  };

  const remove = (publisher: PublisherState, reason: "lease_expired" | "revoked") => {
    if (shuttingDown) return;
    close(publisher, reason);
    const { environmentId, generation } = publisher;
    const state = environments.get(environmentId);
    if (state?.publisher !== publisher) return;
    environments.delete(environmentId);
    report({
      kind: reason === "revoked" ? "publisher.revoked" : "publisher.expired",
      environmentId,
      generation,
    });
    emitChange({
      environmentId,
      generation,
      cause: "expired",
      upserts: [],
      removes: [...state.rows.keys()],
      previous: [...state.rows.values()],
    });
  };

  // Rows outlive the connection until the lease runs out, so a quick reconnect does not flap.
  const watchLease = Effect.fnUntraced(function* (publisher: PublisherState) {
    while (environments.get(publisher.environmentId)?.publisher === publisher) {
      const remaining = publisher.deadline - (yield* Clock.currentTimeMillis);
      if (remaining <= 0) return remove(publisher, "lease_expired");
      yield* Effect.sleep(remaining);
    }
  });

  const makeApply = (publisher: PublisherState) =>
    Effect.fn("RelayActivity.apply")(function* (input: unknown) {
      const frame = yield* decodeFrame(input).pipe(Effect.mapError(() => new RelayInputError()));
      const now = yield* Clock.currentTimeMillis;
      const { environmentId, generation } = publisher;
      const state = environments.get(environmentId);
      if (publisher.controller.signal.aborted || state?.publisher !== publisher) {
        if (frame.kind === "occurrence") {
          report({ kind: "occurrence.dropped", reason: "generation", environmentId, generation });
        }
        return yield* new RelayAccessDeniedError();
      }
      if (frame.epoch !== publisher.epoch || frame.sequence !== publisher.sequence + 1) {
        return close(publisher, "out_of_order");
      }
      switch (frame.kind) {
        case "change": {
          if (frame.upserts.some((row) => row.environmentId !== environmentId)) {
            return yield* new RelayAccessDeniedError();
          }
          const removes = new Set(frame.removes);
          if (frame.upserts.some((row) => removes.has(row.threadId))) {
            return yield* new RelayInputError();
          }
          const previous = [...removes, ...frame.upserts.map((row) => row.threadId)].flatMap(
            (threadId) => {
              const row = state.rows.get(threadId);
              return row ? [row] : [];
            },
          );
          const rows = new Map(state.rows);
          for (const threadId of removes) rows.delete(threadId);
          for (const row of frame.upserts) rows.set(row.threadId, row);
          if (rows.size > SELF_HOSTED_RELAY_ACTIVITY_MAX_THREADS) {
            return yield* new RelayInputError();
          }
          state.rows = rows;
          emitChange({
            environmentId,
            generation,
            cause: "change",
            upserts: frame.upserts,
            removes: frame.removes,
            previous,
          });
          break;
        }
        case "occurrence": {
          if (frame.event.environmentId !== environmentId) {
            return yield* new RelayAccessDeniedError();
          }
          const age = now - Date.parse(frame.event.timestamp);
          // Clock skew can put a fresh event slightly in the future; far-future is not fresh.
          if (!(Math.abs(age) <= SELF_HOSTED_RELAY_ACTIVITY_OCCURRENCE_FRESHNESS_MS)) {
            report({ kind: "occurrence.dropped", reason: "stale", environmentId, generation });
          } else if (
            !PubSub.publishUnsafe(occurrences, {
              environmentId,
              generation,
              receivedAt: now,
              event: frame.event,
            })
          ) {
            report({ kind: "occurrence.dropped", reason: "overflow", environmentId, generation });
          }
          break;
        }
        case "renew":
          break;
      }
      publisher.sequence = frame.sequence;
      publisher.deadline = now + SELF_HOSTED_RELAY_ACTIVITY_LEASE_MS;
    });

  const openPublisher = Effect.fn("RelayActivity.openPublisher")(function* (
    credential: string,
    input: unknown,
  ) {
    const snapshot = yield* decodeSnapshot(input).pipe(
      Effect.mapError(() => new RelayInputError()),
    );
    const { environmentId } = snapshot;
    const parent = yield* Scope.Scope;
    const acquire = Effect.gen(function* () {
      const signal = yield* runtime.authorizeLive(credential, {
        kind: "environment.publish",
        environmentId,
      });
      if (snapshot.activities.some((row) => row.environmentId !== environmentId)) {
        return yield* new RelayAccessDeniedError();
      }
      const now = yield* Clock.currentTimeMillis;
      const publisher = yield* Effect.acquireRelease(
        Effect.suspend(() => {
          if (signal.aborted) return Effect.fail(new RelayAccessDeniedError());
          const generation = (generations.get(environmentId) ?? 0) + 1;
          generations.set(environmentId, generation);
          const publisher: PublisherState = {
            environmentId,
            generation,
            epoch: snapshot.epoch,
            controller: new AbortController(),
            sequence: 0,
            deadline: now + SELF_HOSTED_RELAY_ACTIVITY_LEASE_MS,
            reason: undefined,
          };
          const previous = environments.get(environmentId);
          const rows = new Map(snapshot.activities.map((row) => [row.threadId, row]));
          environments.set(environmentId, {
            publisher,
            environmentName: snapshot.environmentName,
            rows,
          });
          if (previous) close(previous.publisher, "superseded");
          report({ kind: "publisher.accepted", environmentId, generation });
          emitChange({
            environmentId,
            generation,
            cause: "snapshot",
            upserts: [...rows.values()],
            removes: previous ? [...previous.rows.keys()].filter((id) => !rows.has(id)) : [],
            previous: previous ? [...previous.rows.values()] : [],
          });
          const revoke = () => remove(publisher, "revoked");
          signal.addEventListener("abort", revoke, { once: true });
          return Effect.succeed({ publisher, revoke });
        }),
        // Detach before P3's finalizer aborts its signal, so a normal close is not a revocation.
        ({ publisher, revoke }) =>
          Effect.sync(() => {
            signal.removeEventListener("abort", revoke);
            publisher.controller.abort();
          }),
      ).pipe(Effect.map(({ publisher }) => publisher));
      yield* Effect.forkIn(watchLease(publisher), layerScope);
      return {
        generation: publisher.generation,
        signal: publisher.controller.signal,
        closeReason: () => publisher.reason,
        apply: makeApply(publisher),
      } satisfies RelayActivityPublisher;
    });
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const scope = yield* Scope.fork(parent);
        return yield* restore(acquire.pipe(Scope.provide(scope))).pipe(
          // Release P3's live authorization immediately if activity admission fails.
          Effect.onExit((exit) => (Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void)),
        );
      }),
    );
  });

  const view = Effect.fn("RelayActivity.view")(function* (credential: string) {
    const entitled = yield* runtime.activityEnvironments(credential);
    const now = yield* Clock.currentTimeMillis;
    const rows: RelayAgentActivityState[] = [];
    const listed = entitled.map(({ environmentId, name }) => {
      const state = environments.get(environmentId);
      if (state) rows.push(...state.rows.values());
      return {
        environmentId,
        environmentName: state?.environmentName || name,
        connected: state !== undefined && !state.publisher.controller.signal.aborted,
      };
    });
    return {
      version: 1,
      generatedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
      environments: listed,
      aggregate: makeAggregateState({ activeStates: rows, terminalState: null, nowMs: now }),
    } satisfies SelfHostedRelayActivityView;
  });

  return RelayActivity.of({
    authorizePublisher: Effect.fn("RelayActivity.authorizePublisher")(
      function* (credential, environmentId) {
        yield* runtime.authorize(credential, [{ kind: "environment.publish", environmentId }]);
      },
    ),
    openPublisher,
    view,
    changes: Stream.fromPubSub(changes),
    subscribeChanges: PubSub.subscribe(changes),
    occurrences: Stream.fromPubSub(occurrences),
    isCurrent: (environmentId, generation) =>
      environments.get(environmentId)?.publisher.generation === generation,
    hasSnapshot: (environmentId) => environments.has(environmentId),
    rows: (environmentIds) =>
      environmentIds.flatMap((environmentId) => [
        ...(environments.get(environmentId)?.rows.values() ?? []),
      ]),
  });
});

export const layerWith = (options: RelayActivityOptions) =>
  Layer.effect(RelayActivity, make(options));
