import {
  addActivityPushTokenListener,
  addPushToStartTokenListener,
  type ActivityPushTokenEvent,
} from "expo-widgets";

import AgentActivity, { type AgentActivityProps } from "../../widgets/AgentActivity";

export type AgentLiveActivityPushTokenEvent = ActivityPushTokenEvent;

const AGENT_LIVE_ACTIVITY_NAME = "AgentActivity";

export function dismissEndedAgentLiveActivities() {
  AgentActivity.dismissEnded();
}

export function getAgentLiveActivities() {
  return AgentActivity.getInstances();
}

export function startAgentLiveActivity(props: AgentActivityProps, staleDate?: Date) {
  return AgentActivity.start(props, undefined, staleDate);
}

// Native replays the latest token per live activity when the first listener attaches, so a
// listener added at app entry still sees tokens delivered during a background launch.
export function addAgentLiveActivityPushTokenListener(
  listener: (event: AgentLiveActivityPushTokenEvent) => void,
): { remove: () => void } {
  return addActivityPushTokenListener((event) => {
    if (event.name === AGENT_LIVE_ACTIVITY_NAME) listener(event);
  });
}

// Native emits the current push-to-start token when the first listener attaches.
export function addAgentLiveActivityPushToStartTokenListener(listener: (token: string) => void): {
  remove: () => void;
} {
  return addPushToStartTokenListener((event) => listener(event.activityPushToStartToken));
}
