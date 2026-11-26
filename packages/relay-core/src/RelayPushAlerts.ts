// Alert predicates, ported from infra/relay/src/agentActivity/agentActivityAlerts.ts for live
// transitions. Snapshots, expiry, reconciliation and restarts never produce candidates.
import type { EnvironmentId } from "@t3tools/contracts";
import type {
  RelayAgentActivityAggregateRow,
  RelayAgentActivityAggregateState,
  RelayAgentActivityState,
} from "@t3tools/contracts/relay";
import {
  SELF_HOSTED_RELAY_PUSH_ALERT_FRESHNESS_MS,
  type SelfHostedRelayPushPreferences,
} from "@t3tools/contracts/selfHostedRelayPush";

import type { RelayActivityChange } from "./RelayActivity.ts";
import { sanitizeRow, statusForPhase } from "./RelayActivityAggregate.ts";

export interface RelayPushAlertCandidate {
  readonly environmentId: EnvironmentId;
  /** The publisher generation that reported the transition; a later one invalidates it. */
  readonly generation: number;
  readonly state: RelayAgentActivityState;
}

type AlertPhase = "waiting_for_approval" | "waiting_for_input" | "completed" | "failed";

const isAlertPhase = (phase: RelayAgentActivityState["phase"]): phase is AlertPhase =>
  phase === "waiting_for_approval" ||
  phase === "waiting_for_input" ||
  phase === "completed" ||
  phase === "failed";

const isAttentionPhase = (phase: string) =>
  phase === "waiting_for_approval" || phase === "waiting_for_input";

const rowKey = (row: Pick<RelayAgentActivityState, "environmentId" | "threadId">) =>
  JSON.stringify([row.environmentId, row.threadId]);

const isFresh = (state: RelayAgentActivityState, nowMs: number) => {
  const updatedAt = Date.parse(state.updatedAt);
  return (
    Number.isFinite(updatedAt) &&
    Math.abs(nowMs - updatedAt) <= SELF_HOSTED_RELAY_PUSH_ALERT_FRESHNESS_MS
  );
};

/** Rows that entered approval, input, completed or failed in one live `change`. */
export function alertCandidates(
  change: RelayActivityChange,
  nowMs: number,
): ReadonlyArray<RelayPushAlertCandidate> {
  if (change.cause !== "change") return [];
  const previous = new Map(change.previous.map((row) => [rowKey(row), row.phase]));
  return change.upserts
    .filter(
      (state) =>
        isAlertPhase(state.phase) &&
        previous.get(rowKey(state)) !== state.phase &&
        isFresh(state, nowMs),
    )
    .map((state) => ({
      environmentId: change.environmentId,
      generation: change.generation,
      state,
    }));
}

function alertAllowed(
  preferences: SelfHostedRelayPushPreferences,
  phase: RelayAgentActivityState["phase"],
): boolean {
  if (!preferences.alerts.enabled) return false;
  switch (phase) {
    case "waiting_for_approval":
      return preferences.alerts.approval;
    case "waiting_for_input":
      return preferences.alerts.input;
    case "completed":
      return preferences.alerts.completion;
    case "failed":
      return preferences.alerts.failure;
    default:
      return false;
  }
}

const alertRow = (state: RelayAgentActivityState): RelayAgentActivityAggregateRow =>
  sanitizeRow({
    environmentId: state.environmentId,
    threadId: state.threadId,
    projectTitle: state.projectTitle,
    threadTitle: state.threadTitle,
    modelTitle: state.modelTitle,
    phase: state.phase,
    status: statusForPhase(state.phase),
    updatedAt: state.updatedAt,
    deepLink: state.deepLink,
  });

/**
 * The candidates one device may be alerted about, filtered before any text is derived. Attention
 * outranks completions, as on the hosted relay; each thread alerts once per batch.
 */
export function alertRowsForDevice(input: {
  readonly candidates: ReadonlyArray<RelayPushAlertCandidate>;
  readonly environmentIds: ReadonlySet<EnvironmentId>;
  readonly preferences: SelfHostedRelayPushPreferences;
  readonly isCurrent: (environmentId: EnvironmentId, generation: number) => boolean;
  readonly nowMs: number;
}): ReadonlyArray<RelayAgentActivityAggregateRow> {
  const latest = new Map<string, RelayAgentActivityState>();
  for (const candidate of input.candidates) {
    if (
      input.environmentIds.has(candidate.environmentId) &&
      input.isCurrent(candidate.environmentId, candidate.generation) &&
      alertAllowed(input.preferences, candidate.state.phase) &&
      isFresh(candidate.state, input.nowMs)
    ) {
      latest.set(rowKey(candidate.state), candidate.state);
    }
  }
  const rows = [...latest.values()];
  const attention = rows.filter((state) => isAttentionPhase(state.phase));
  return (attention.length > 0 ? attention : rows).map(alertRow);
}

export function rowPhasesChanged(
  previousAggregate: RelayAgentActivityAggregateState,
  nextAggregate: RelayAgentActivityAggregateState,
): boolean {
  if (previousAggregate.activities.length !== nextAggregate.activities.length) return true;
  const previousPhases = new Map(
    previousAggregate.activities.map((row) => [rowKey(row), row.phase]),
  );
  return nextAggregate.activities.some((row) => previousPhases.get(rowKey(row)) !== row.phase);
}
