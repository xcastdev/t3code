// Portable port of infra/relay/src/agentActivity/agentActivityAggregate.ts and the payload
// helpers it uses. relay-core must not import infra/relay, so keep the two in step by hand.
import type {
  RelayAgentActivityAggregateRow,
  RelayAgentActivityAggregateState,
  RelayAgentActivityState,
} from "@t3tools/contracts/relay";

export const TERMINAL_AGENT_ACTIVITY_DISPLAY_TTL_MS = 15 * 60 * 1_000;
// Dead environments never publish terminal states; expire their rows so activeCount cannot remain inflated.
const RUNNING_AGENT_ACTIVITY_ROW_TTL_MS = 2 * 60 * 60 * 1_000;
const WAITING_AGENT_ACTIVITY_ROW_TTL_MS = 24 * 60 * 60 * 1_000;
export const MAX_SUMMARY_TEXT_LENGTH = 120;
const MAX_STATUS_TEXT_LENGTH = 40;
const MAX_DEEP_LINK_LENGTH = 512;
// Banners render five rows; the expanded Dynamic Island shows the top three.
export const MAX_ACTIVITY_ROWS = 5;

const isTerminalPhase = (state: RelayAgentActivityState) =>
  state.phase === "completed" || state.phase === "failed";

const updatedAtMs = (state: Pick<RelayAgentActivityState, "updatedAt">) => {
  const parsed = Date.parse(state.updatedAt);
  return Number.isNaN(parsed) ? Number.NaN : parsed;
};

export const agentActivityExpiresAt = (
  state: Pick<RelayAgentActivityState, "phase" | "updatedAt">,
) =>
  updatedAtMs(state) +
  (state.phase === "running" || state.phase === "starting"
    ? RUNNING_AGENT_ACTIVITY_ROW_TTL_MS
    : WAITING_AGENT_ACTIVITY_ROW_TTL_MS);

const isExpiredState = (state: RelayAgentActivityState, nowMs: number) => {
  const expiresAt = agentActivityExpiresAt(state);
  return !Number.isFinite(expiresAt) || nowMs > expiresAt;
};

const isRecentTerminalState = (state: RelayAgentActivityState, nowMs: number) =>
  isTerminalPhase(state) && nowMs - updatedAtMs(state) <= TERMINAL_AGENT_ACTIVITY_DISPLAY_TTL_MS;

export const truncateText = (value: string, maxLength: number) => {
  const trimmed = value.trim();
  return trimmed.length <= maxLength ? trimmed : trimmed.slice(0, maxLength - 3).trimEnd() + "...";
};

export const sanitizeDeepLink = (value: string) => {
  const trimmed = value.trim();
  return !trimmed.startsWith("/") || trimmed.startsWith("//")
    ? "/"
    : truncateText(trimmed, MAX_DEEP_LINK_LENGTH);
};

export const sanitizeRow = (
  row: RelayAgentActivityAggregateRow,
): RelayAgentActivityAggregateRow => ({
  ...row,
  projectTitle: truncateText(row.projectTitle, MAX_SUMMARY_TEXT_LENGTH),
  threadTitle: truncateText(row.threadTitle, MAX_SUMMARY_TEXT_LENGTH),
  modelTitle: truncateText(row.modelTitle, MAX_SUMMARY_TEXT_LENGTH),
  status: truncateText(row.status, MAX_STATUS_TEXT_LENGTH),
  deepLink: sanitizeDeepLink(row.deepLink),
});

const sanitizeAggregate = (
  aggregate: RelayAgentActivityAggregateState,
): RelayAgentActivityAggregateState => ({
  ...aggregate,
  title: truncateText(aggregate.title, MAX_SUMMARY_TEXT_LENGTH),
  subtitle: truncateText(aggregate.subtitle, MAX_SUMMARY_TEXT_LENGTH),
  activities: aggregate.activities.slice(0, MAX_ACTIVITY_ROWS).map(sanitizeRow),
});

export function statusForPhase(phase: RelayAgentActivityState["phase"]): string {
  switch (phase) {
    case "waiting_for_approval":
      return "Approval";
    case "waiting_for_input":
      return "Input";
    case "completed":
      return "Done";
    case "failed":
      return "Failed";
    case "starting":
      // Match the web sidebar's wording in Sidebar.logic.ts.
      return "Connecting";
    case "running":
      return "Working";
    case "stale":
      return "Waiting";
  }
}

export function activityPhasePriority(phase: RelayAgentActivityState["phase"]): number {
  if (phase === "waiting_for_approval" || phase === "waiting_for_input") return 0;
  if (phase === "failed") return 1;
  if (phase === "starting" || phase === "running") return 2;
  return 3;
}

const aggregateRow = (state: RelayAgentActivityState): RelayAgentActivityAggregateRow => ({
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

const terminalSubtitle = (state: RelayAgentActivityState) =>
  state.phase === "failed" ? "Agent work failed" : "Agent work completed";

export function makeAggregateState(input: {
  readonly activeStates: ReadonlyArray<RelayAgentActivityState>;
  readonly terminalState: RelayAgentActivityState | null;
  readonly nowMs: number;
}): RelayAgentActivityAggregateState | null {
  const activeStates = input.activeStates.filter(
    (state) => !isTerminalPhase(state) && !isExpiredState(state, input.nowMs),
  );
  const recentTerminal = input.activeStates
    .filter((state) => isRecentTerminalState(state, input.nowMs))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  if (activeStates.length === 0) {
    if (input.terminalState !== null) {
      return sanitizeAggregate({
        title: "T3 Code",
        subtitle: terminalSubtitle(input.terminalState),
        activeCount: 0,
        updatedAt: input.terminalState.updatedAt,
        activities: [aggregateRow(input.terminalState)],
      });
    }
    // Alerts compare with the delivered aggregate; replays must repaint without buzzing.
    const newest = recentTerminal[0];
    if (!newest) return null;
    return sanitizeAggregate({
      title: "T3 Code",
      subtitle: terminalSubtitle(newest),
      activeCount: 0,
      updatedAt: newest.updatedAt,
      activities: recentTerminal.slice(0, MAX_ACTIVITY_ROWS).map(aggregateRow),
    });
  }
  const displayed = [
    ...activeStates
      .toSorted((a, b) => activityPhasePriority(a.phase) - activityPhasePriority(b.phase))
      .slice(0, MAX_ACTIVITY_ROWS),
    ...recentTerminal,
  ].slice(0, MAX_ACTIVITY_ROWS);
  const updatedAt = [...activeStates, ...recentTerminal].reduce((latest, state) =>
    state.updatedAt.localeCompare(latest.updatedAt) > 0 ? state : latest,
  ).updatedAt;
  return sanitizeAggregate({
    title: "T3 Code",
    subtitle: "Agent work in progress",
    activeCount: activeStates.length,
    updatedAt,
    activities: displayed.map(aggregateRow),
  });
}
