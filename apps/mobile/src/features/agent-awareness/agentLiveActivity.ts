import type { ActivityPushTokenEvent, LiveActivity } from "expo-widgets";
import type { AgentActivityProps } from "../../widgets/AgentActivity";

export type AgentLiveActivityPushTokenEvent = ActivityPushTokenEvent;

export function dismissEndedAgentLiveActivities(): void {}

export function getAgentLiveActivities(): Array<LiveActivity<AgentActivityProps>> {
  return [];
}

export function startAgentLiveActivity(
  _props: AgentActivityProps,
  _staleDate?: Date,
): LiveActivity<AgentActivityProps> | null {
  return null;
}

export function addAgentLiveActivityPushTokenListener(
  _listener: (event: AgentLiveActivityPushTokenEvent) => void,
): { remove: () => void } {
  return { remove() {} };
}

export function addAgentLiveActivityPushToStartTokenListener(_listener: (token: string) => void): {
  remove: () => void;
} {
  return { remove() {} };
}
