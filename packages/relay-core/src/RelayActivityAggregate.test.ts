import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import {
  MAX_ACTIVITY_ROWS,
  makeAggregateState,
  TERMINAL_AGENT_ACTIVITY_DISPLAY_TTL_MS,
  truncateText,
} from "./RelayActivityAggregate.ts";

const now = Date.parse("2026-01-01T12:00:00.000Z");
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const state = (
  thread: string,
  phase: RelayAgentActivityState["phase"],
  ageMs = 0,
  deepLink = `/threads/${thread}`,
): RelayAgentActivityState => ({
  environmentId: EnvironmentId.make("environment-a"),
  threadId: ThreadId.make(thread),
  projectTitle: "Project",
  threadTitle: `Thread ${thread}`,
  phase,
  headline: "Working",
  modelTitle: "Model",
  updatedAt: iso(now - ageMs),
  deepLink,
});
const aggregate = (activeStates: ReadonlyArray<RelayAgentActivityState>) =>
  makeAggregateState({ activeStates, terminalState: null, nowMs: now });

it("orders attention first, caps rows, and drops expired running rows", () => {
  const result = aggregate([
    state("running", "running", 1_000),
    state("expired", "running", 2 * 60 * 60 * 1_000 + 1),
    state("input", "waiting_for_input", 2_000),
    state("done", "completed", 3_000),
    ...Array.from({ length: MAX_ACTIVITY_ROWS }, (_, index) => state(`r${index}`, "starting")),
  ]);
  assert.equal(result?.subtitle, "Agent work in progress");
  assert.equal(result?.activeCount, 2 + MAX_ACTIVITY_ROWS);
  assert.equal(result?.activities.length, MAX_ACTIVITY_ROWS);
  assert.deepEqual(
    result?.activities.slice(0, 2).map((row) => [row.threadId, row.status]),
    [
      ["input", "Input"],
      ["running", "Working"],
    ],
  );
  assert.equal(result?.updatedAt, iso(now));
});

it("keeps terminal rows for the display window only and sanitizes links", () => {
  const result = aggregate([
    state("failed", "failed", TERMINAL_AGENT_ACTIVITY_DISPLAY_TTL_MS, "//evil.example"),
    state("old", "completed", TERMINAL_AGENT_ACTIVITY_DISPLAY_TTL_MS + 1),
  ]);
  assert.deepEqual(
    result && {
      subtitle: result.subtitle,
      activeCount: result.activeCount,
      rows: result.activities.map((row) => [row.threadId, row.status, row.deepLink]),
    },
    { subtitle: "Agent work failed", activeCount: 0, rows: [["failed", "Failed", "/"]] },
  );
  assert.isNull(aggregate([state("old", "completed", TERMINAL_AGENT_ACTIVITY_DISPLAY_TTL_MS + 1)]));
  assert.isNull(aggregate([]));
});

it("never cuts an emoji in half at the length limit", () => {
  assert.strictEqual(truncateText("😀".repeat(120), 120), `${"😀".repeat(58)}...`);
});
