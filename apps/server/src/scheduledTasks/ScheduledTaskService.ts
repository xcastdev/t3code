import { AssistantEventBus } from "../assistants/AssistantEventBus.ts";
import { AssistantRoutineAuthorization } from "../assistants/AssistantRoutineAuthorization.ts";
import { AssistantError, AssistantRepository } from "../assistants/AssistantRepository.ts";
import { AssistantRoutineRepository } from "../assistants/AssistantRoutineRepository.ts";
import { AssistantRoutineMutation } from "../assistants/AssistantRoutineMutation.ts";
import { assertOrdinaryAssistantDestination } from "../assistants/AssistantGuards.ts";
import { assistantThreadIsCurrent } from "../assistants/AssistantThreadAuthority.ts";
import {
  canonicalProjectWorkPayload,
  CommandId,
  MessageId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  type ProjectId,
  ScheduledTask,
  ScheduledTaskError,
  ScheduledTaskId,
  ThreadId,
  ScheduledTaskWebhookDeliveryId,
  type ScheduledTaskDeleteInput,
  type ScheduledTaskDeleteResult,
  type ScheduledTaskGetWebhookDeliveryInput,
  type ScheduledTaskGetWebhookDeliveryResult,
  type ScheduledTaskListWebhookDeliveriesInput,
  type ScheduledTaskListWebhookDeliveriesResult,
  type ScheduledTaskRotateWebhookTokenInput,
  type ScheduledTaskWebhookDeliveryOutcome,
  type ScheduledTaskWebhookFilter,
  type ScheduledTaskListResult,
  type ScheduledTaskMutationResult,
  type ScheduledTaskRunNowInput,
  type ScheduledTaskRunNowResult,
  type ScheduledTaskSetEnabledInput,
  type ScheduledTaskThreadMode,
  type ScheduledTaskUpsertInput,
  managedPolicyDeniedMessage,
  scheduledTaskThreadMode,
  managedRuntimeModeDenial,
} from "@t3tools/contracts";
import { SelfHostedRelayHookTarget } from "@t3tools/contracts/selfHostedRelayHooks";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Hex from "effect/encoding/Hex";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Exit from "effect/Exit";
import * as Duration from "effect/Duration";
import * as Metric from "effect/Metric";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as Metrics from "../observability/Metrics.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { OrchestratorDispatchError } from "../orchestration-v2/Orchestrator.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import { isMissedFixedTimeRun, isSameSchedule, nextScheduledRunAt } from "./Schedule.ts";
import {
  redactHeaders,
  redactQuery,
  renderWebhookPrompt,
  type WebhookRequest,
} from "./webhookTemplate.ts";
import {
  acceptWebhookDedupe,
  acceptImmediateWebhookDedupe,
  releaseWebhookReplay,
  decodePendingTask,
  encodePendingTask,
  decodePendingRequest,
  dedupeError,
} from "./webhookDedupe.ts";
import { describeFailedWebhookFilter, findFailedWebhookFilter } from "./webhookFilter.ts";
import { constantTimeEquals, verifyWebhookSignature } from "./webhookVerification.ts";
import { withLocalTracing } from "@t3tools/shared/relayTracing";
import { routineSpan } from "@t3tools/shared/observability";

export const WEBHOOK_ROUTE_PREFIX = "/api/hooks";

/** The task a create carrying this idempotency key writes, and rewrites when the key is replayed. */
export const scheduledTaskIdForCommand = (commandId: CommandId) =>
  ScheduledTaskId.make(`scheduled-task:${commandId}`);
const isScheduledTaskError = Schema.is(ScheduledTaskError);
const isOrchestratorDispatchError = Schema.is(OrchestratorDispatchError);
const PROMPT_TOO_LONG = "The filled-in prompt is too long.";
const WEBHOOK_DELIVERY_RETENTION = 50;
const WEBHOOK_DEDUPE_DELIVERY_RETENTION = 20;
const WEBHOOK_FILTERED_DELIVERY_RETENTION = 20;
const WEBHOOK_DEDUPE_LOG_PER_MINUTE = 10;
const WEBHOOK_FILTERED_LOG_PER_MINUTE = 10;
const WEBHOOK_DELIVERY_LOG_BODY_LIMIT = 64 * 1024;
const WEBHOOK_DELIVERY_LOG_PROMPT_LIMIT = 64 * 1024;
const loggedWebhookPrompt = (prompt: string) =>
  prompt.slice(
    0,
    splitsSurrogatePair(prompt, WEBHOOK_DELIVERY_LOG_PROMPT_LIMIT)
      ? WEBHOOK_DELIVERY_LOG_PROMPT_LIMIT - 1
      : WEBHOOK_DELIVERY_LOG_PROMPT_LIMIT,
  );
const WEBHOOK_MAX_QUEUED_PER_TASK = 20;
// Enforce the relay's per-task/minute limit here too; tunnel hostnames are public.
const WEBHOOK_RATE_LIMIT_PER_MINUTE = 60;
const RELAY_DELIVERY_MAX_AGE = Duration.toMillis(Duration.hours(24));
const RELAY_RECEIPT_TTL = Duration.toMillis(Duration.days(7));
const RELAY_RECEIPT_PRUNE_BATCH = 100;
const LEGACY_DELIVERY_OUTCOMES: ReadonlySet<string> = new Set([
  "accepted",
  "dispatch_failed",
  "rejected_signature",
  "disabled",
  "rate_limited",
  "expired",
]);

interface WebhookOrigin {
  readonly relayHookBaseUrl: string | null;
  readonly selfHostedRelayHookBaseUrl?: string | null;
  /**
   * Set once this server stopped using T3 Connect. Hosted deliveries the hosted relay
   * received before `closedAt` still drain; later ones are refused.
   */
  readonly retiredHostedHooks?: RetiredHostedHooks | null;
}

const ENDPOINT_KEY = /^[0-9a-f]{16}$/;

export function relayHookBaseUrl(input: {
  readonly relayUrl: string;
  readonly tunnelName: string | undefined;
}): string | null {
  const endpointKey = input.tunnelName?.split("-").at(-1);
  const relayUrl = input.relayUrl.replace(/\/+$/, "");
  if (relayUrl === "" || endpointKey === undefined || !ENDPOINT_KEY.test(endpointKey)) {
    return null;
  }
  return `${relayUrl}/v1/hooks/${endpointKey}`;
}

interface RetiredHostedHooks {
  readonly baseUrl: string | null;
  readonly closedAt: number;
}

/** Set once this server stopped using T3 Connect; read per hosted delivery, so keep it cheap. */
export class ScheduledTaskHostedHookRetirement extends Context.Reference<
  Effect.Effect<Option.Option<RetiredHostedHooks>>
>("t3/scheduledTasks/ScheduledTaskHostedHookRetirement", {
  defaultValue: () => Effect.succeedNone,
}) {}

export class ScheduledTaskWebhookOrigin extends Context.Reference<Effect.Effect<WebhookOrigin>>(
  "t3/scheduledTasks/ScheduledTaskWebhookOrigin",
  {
    defaultValue: () => Effect.succeed({ relayHookBaseUrl: null }),
  },
) {}

class WebhookDeliverySkipped extends Schema.TaggedError<WebhookDeliverySkipped>()(
  "WebhookDeliverySkipped",
  { reason: Schema.String },
) {}

interface RateWindow {
  readonly accepted: ReadonlyArray<{ readonly at: number }>;
  readonly rejectedLogged: boolean;
}

export interface WebhookTriggerRequest extends WebhookRequest {
  readonly hookId: string;
  readonly token: string;
  readonly body: Uint8Array;
  readonly relayDeliveryId?: string;
  readonly relayIssuer?: string;
  readonly relaySource?: "self-hosted" | "hosted";
  readonly relayAdmissionCheck?: Effect.Effect<boolean>;
  readonly receivedAt?: string;
}

export type WebhookDeliveryOutcome =
  | "accepted"
  | "duplicate"
  | "coalesced"
  | "prompt_too_long"
  | "queue_full"
  | "rate_limited"
  | "disabled"
  | "rejected_signature"
  | "expired"
  | "filtered"
  | "not_found"
  | "blocked_by_policy"
  | "hosted_retired"
  | "error";

export type WebhookTriggerResult =
  | {
      readonly _tag: "accepted";
      readonly deliveryId: ScheduledTaskWebhookDeliveryId;
      readonly outcome: "accepted" | "duplicate" | "coalesced" | "prompt_too_long" | "filtered";
    }
  | { readonly _tag: "not_found" }
  | { readonly _tag: "rejected_signature" }
  | { readonly _tag: "disabled" }
  | { readonly _tag: "blocked_by_policy" }
  | { readonly _tag: "hosted_retired" }
  | {
      readonly _tag: "rate_limited";
      readonly outcome: "rate_limited" | "queue_full";
    }
  | { readonly _tag: "expired" };

const RelayReceipt = Schema.fromJsonString(
  Schema.Union([
    Schema.TaggedStruct("accepted", {
      deliveryId: ScheduledTaskWebhookDeliveryId,
      outcome: Schema.Literals([
        "accepted",
        "duplicate",
        "coalesced",
        "prompt_too_long",
        "filtered",
      ]),
    }),
    ...(
      ["not_found", "rejected_signature", "disabled", "blocked_by_policy", "expired"] as const
    ).map((tag) => Schema.TaggedStruct(tag, {})),
  ]),
);
const decodeRelayReceipt = Schema.decodeUnknownEffect(RelayReceipt);
const encodeRelayReceipt = Schema.encodeEffect(RelayReceipt);

const isAssistantError = Schema.is(AssistantError);

const webhookFilters = (filters: ReadonlyArray<ScheduledTaskWebhookFilter> | undefined) =>
  filters?.length ? { filters } : {};

const decodeTask = Schema.decodeUnknownEffect(ScheduledTask);
const decodeTaskId = Schema.decodeUnknownOption(ScheduledTaskId);
const decodeScheduleJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ScheduledTask.fields.schedule),
);
const decodeWorkspaceStrategyJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ScheduledTask.fields.workspaceStrategy),
);
const decodeModelSelectionJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ScheduledTask.fields.modelSelection),
);
const HeadersJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
const MissingFieldsJson = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeHeadersJson = Schema.decodeUnknownOption(HeadersJson);
const decodeMissingFieldsJson = Schema.decodeUnknownOption(MissingFieldsJson);
const encodeHeadersJson = Schema.encodeSync(HeadersJson);
const encodeMissingFieldsJson = Schema.encodeSync(MissingFieldsJson);

/**
 * Clients that predate thread modes send none, and may send a thread loaded before the first run
 * bound one. An edit keeps the stored mode; binding a thread to a new-thread task continues it.
 */
function resolveThreadMode(
  input: Pick<ScheduledTaskUpsertInput, "threadId" | "threadMode">,
  existing: Pick<ScheduledTask, "threadId" | "threadMode"> | null,
): ScheduledTaskThreadMode {
  if (input.threadMode !== undefined) return input.threadMode;
  const stored = existing === null ? "new_thread" : scheduledTaskThreadMode(existing);
  return stored === "new_thread" && input.threadId != null ? "continue" : stored;
}

interface ScheduledTaskRow {
  readonly task_id: string;
  readonly title: string;
  readonly prompt: string;
  readonly enabled: number;
  readonly schedule_json: string;
  readonly project_id: string;
  readonly thread_id: string | null;
  readonly thread_mode: string;
  readonly workspace_strategy_json: string;
  readonly model_selection_json: string;
  readonly runtime_mode: string;
  readonly interaction_mode: string;
  readonly created_by: string;
  readonly creation_source: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly next_run_at: string | null;
  readonly last_run_at: string | null;
  readonly last_run_status: string;
  readonly last_run_error: string | null;
  readonly run_count: number;
  readonly webhook_token: string | null;
  readonly webhook_secret: string | null;
}

interface WebhookDeliveryRow {
  readonly delivery_id: string;
  readonly task_id: string;
  readonly received_at: string;
  readonly method: string;
  readonly query: string;
  readonly headers_json: string;
  readonly body: string;
  readonly body_bytes: number;
  readonly body_truncated: number;
  readonly outcome: string;
  readonly signature_verified: number;
  readonly missing_fields_json: string;
  readonly rendered_prompt: string | null;
  readonly pending_window: number;
  readonly error: string | null;
}

export class ScheduledTaskService extends Context.Service<
  ScheduledTaskService,
  {
    readonly get: (input: {
      readonly id: ScheduledTaskId;
    }) => Effect.Effect<ScheduledTask | null, ScheduledTaskError>;
    readonly list: () => Effect.Effect<ScheduledTaskListResult, ScheduledTaskError>;
    readonly subscribeList: () => Stream.Stream<ScheduledTaskListResult, ScheduledTaskError>;
    readonly upsert: (
      input: ScheduledTaskUpsertInput,
    ) => Effect.Effect<ScheduledTaskMutationResult, ScheduledTaskError>;
    readonly setEnabled: (
      input: ScheduledTaskSetEnabledInput,
    ) => Effect.Effect<ScheduledTaskMutationResult, ScheduledTaskError>;
    readonly delete: (
      input: ScheduledTaskDeleteInput,
    ) => Effect.Effect<ScheduledTaskDeleteResult, ScheduledTaskError>;
    /** Deletes only tasks that still target this thread, including their webhook deliveries. */
    readonly deleteForThread: (threadId: ThreadId) => Effect.Effect<void, ScheduledTaskError>;
    /** Points tasks bound to these threads at the project the threads moved to. */
    readonly moveThreadTasks: (input: {
      readonly threadIds: ReadonlyArray<ThreadId>;
      readonly projectId: ProjectId;
    }) => Effect.Effect<void, ScheduledTaskError>;
    /** The dispatched thread, or null if dispatch failed; leaves the task's binding unchanged. */
    readonly runNow: (
      input: ScheduledTaskRunNowInput,
    ) => Effect.Effect<
      ScheduledTaskRunNowResult & { readonly threadId: ThreadId | null },
      ScheduledTaskError
    >;
    readonly rotateWebhookToken: (
      input: ScheduledTaskRotateWebhookTokenInput,
    ) => Effect.Effect<ScheduledTaskMutationResult, ScheduledTaskError>;
    readonly listWebhookDeliveries: (
      input: ScheduledTaskListWebhookDeliveriesInput,
    ) => Effect.Effect<ScheduledTaskListWebhookDeliveriesResult, ScheduledTaskError>;
    readonly getWebhookDelivery: (
      input: ScheduledTaskGetWebhookDeliveryInput,
    ) => Effect.Effect<ScheduledTaskGetWebhookDeliveryResult, ScheduledTaskError>;
    /** Verifies, logs and dispatches; returns after logging while the run continues in the background. */
    readonly triggerWebhook: (
      request: WebhookTriggerRequest,
    ) => Effect.Effect<WebhookTriggerResult, ScheduledTaskError>;
  }
>()("t3/scheduledTasks/ScheduledTaskService") {}

function taskError(message: string, input?: { taskId?: ScheduledTaskId; cause?: unknown }) {
  return new ScheduledTaskError({
    message,
    ...(input?.taskId === undefined ? {} : { taskId: input.taskId }),
    ...(input?.cause === undefined ? {} : { cause: input.cause }),
  });
}

function iso(value: DateTime.DateTime): string {
  return DateTime.formatIso(DateTime.toUtc(value));
}

const RUN_OUTCOME_WAIT_MS = 24 * 60 * 60 * 1_000;
const HELD_OCCURRENCE_ERROR =
  "A previous occurrence is held in the thread queue. Resume or remove it to run this task again.";
const UNSUCCESSFUL_RUN_ERRORS = {
  failed: "The run failed.",
  interrupted: "The run was stopped.",
  cancelled: "The run was cancelled.",
  rolled_back: "The run was rolled back.",
} as const;
const localNow = DateTime.withCurrentZoneLocal(DateTime.nowInCurrentZone);

function nextRunAt(
  task: Pick<ScheduledTask, "enabled" | "schedule">,
  from: DateTime.DateTime,
): string | null {
  if (!task.enabled) return null;
  // Decoded intervals can overflow DateTime; unrepresentable occurrences have no next run.
  try {
    const next = nextScheduledRunAt(task.schedule, from);
    return next !== null && Number.isFinite(DateTime.toEpochMillis(next)) ? iso(next) : null;
  } catch {
    return null;
  }
}

/**
 * Next run after an interrupted run. A one-time task counts from the run's start
 * (`lastRunAt`), so a manual run that began before its time does not use it up.
 */
function nextRunAfterRun(
  task: Pick<ScheduledTask, "enabled" | "schedule" | "lastRunAt">,
  now: DateTime.DateTime,
): string | null {
  const startedAt =
    task.schedule.type === "once" && task.lastRunAt !== null
      ? DateTime.make(task.lastRunAt)
      : Option.none();
  return nextRunAt(
    task,
    Option.getOrElse(startedAt, () => now),
  );
}

/** An enabled one-time task with a past time would never run, so saving it is an error. */
function requireFutureOnce(
  task: Pick<ScheduledTask, "enabled" | "schedule">,
  now: DateTime.DateTime,
  taskId: ScheduledTaskId,
) {
  return task.enabled && task.schedule.type === "once" && nextRunAt(task, now) === null
    ? taskError("The run time has passed. Pick a time in the future.", { taskId })
    : Effect.void;
}

function errorMessage(error: unknown): string {
  const failure = Cause.isCause(error) ? Cause.squash(error) : error;
  return failure instanceof Error ? failure.message : String(failure);
}

function dispatchErrorMessage(cause: Cause.Cause<unknown>): string {
  const failure = Cause.squash(cause);
  // Direct orchestration refusals are user-facing; nested defects can contain private data.
  return isOrchestratorDispatchError(failure) && typeof failure.cause === "string"
    ? (userFacingDispatchErrorMessage(failure.cause) ?? errorMessage(failure))
    : errorMessage(failure);
}

const isRelayHookId = Schema.is(SelfHostedRelayHookTarget.fields.hookId);

/** When the hosted relay says it accepted the request; NaN when it did not say. */
/** Absorbs clock skew between the hosted relay and the clock that stamped the cutover. */
const HOSTED_CUTOVER_MARGIN = Duration.toMillis(Duration.minutes(5));

/** Whether the hosted relay accepted this request before Connect was retired here. */
function acceptedBeforeCutover(request: WebhookTriggerRequest, retired: RetiredHostedHooks) {
  const receivedAt = request.receivedAt === undefined ? Number.NaN : Date.parse(request.receivedAt);
  return receivedAt < retired.closedAt + HOSTED_CUTOVER_MARGIN;
}

/** Hosted relay headers on a request that did not verify as a hosted delivery. */
function carriesHostedRelayHeaders(request: WebhookTriggerRequest) {
  return (
    request.headers["x-t3-relay-delivery"] !== undefined ||
    request.headers["x-t3-relay-delivery-id"] !== undefined
  );
}

function webhookPath(taskId: string, token: string): string {
  return `${WEBHOOK_ROUTE_PREFIX}/${encodeURIComponent(taskId)}/${token}`;
}

function webhookEndpoint(
  row: Pick<ScheduledTaskRow, "task_id" | "webhook_token" | "webhook_secret" | "created_at">,
  origin: WebhookOrigin | null,
  relayEnabled: boolean,
): ScheduledTask["webhook"] {
  if (row.webhook_token === null) return undefined;
  const retired = origin?.retiredHostedHooks ?? null;
  const base = retired === null ? (origin?.relayHookBaseUrl ?? null) : null;
  // Only tasks that existed while Connect served them ever had the old URL.
  const retiredBase =
    retired !== null && Date.parse(row.created_at) < retired.closedAt ? retired.baseUrl : null;
  const selfHostedBase = relayEnabled ? origin?.selfHostedRelayHookBaseUrl : null;
  return {
    path: webhookPath(row.task_id, row.webhook_token),
    url: base === null ? null : `${base}/${encodeURIComponent(row.task_id)}/${row.webhook_token}`,
    ...(retiredBase === null
      ? {}
      : {
          retiredUrl: `${retiredBase}/${encodeURIComponent(row.task_id)}/${row.webhook_token}`,
        }),
    ...(selfHostedBase
      ? {
          relayUrl: `${selfHostedBase}/${encodeURIComponent(row.task_id)}/${encodeURIComponent(row.webhook_token)}`,
        }
      : {}),
    hasSecret: row.webhook_secret !== null,
  };
}

// Runs per task row; list and lookup operations already own the span.
const decodeRow = Effect.fnUntraced(
  function* (row: ScheduledTaskRow, origin: WebhookOrigin | null = null) {
    const schedule = yield* decodeScheduleJson(row.schedule_json);
    const webhook =
      schedule.type === "webhook"
        ? webhookEndpoint(row, origin, schedule.relayEnabled === true)
        : undefined;
    const workspaceStrategy = yield* decodeWorkspaceStrategyJson(row.workspace_strategy_json);
    const modelSelection = yield* decodeModelSelectionJson(row.model_selection_json);
    return yield* decodeTask({
      id: row.task_id,
      title: row.title,
      prompt: row.prompt,
      enabled: row.enabled === 1,
      schedule,
      projectId: row.project_id,
      threadId: row.thread_id,
      threadMode: row.thread_mode,
      workspaceStrategy,
      modelSelection,
      runtimeMode: row.runtime_mode,
      interactionMode: row.interaction_mode,
      createdBy: row.created_by,
      creationSource: row.creation_source,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      nextRunAt: row.next_run_at,
      lastRunAt: row.last_run_at,
      lastRunStatus: row.last_run_status,
      lastRunError: row.last_run_error,
      runCount: row.run_count,
      ...(webhook === undefined ? {} : { webhook }),
    });
  },
  (effect, row, _origin?) =>
    effect.pipe(
      Effect.mapError((cause) => {
        const taskId = decodeTaskId(row.task_id);
        return taskError("Could not decode schedule task row.", {
          ...(Option.isSome(taskId) ? { taskId: taskId.value } : {}),
          cause,
        });
      }),
    ),
);

export const listDueTasks = Effect.fn("ScheduledTaskService.listDueTasks")(function* (
  now: DateTime.DateTime,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<ScheduledTaskRow>`
    SELECT * FROM scheduled_tasks
    WHERE enabled = 1 AND next_run_at IS NOT NULL
      AND next_run_at <= ${iso(now)} AND last_run_status <> 'running'
    ORDER BY next_run_at ASC, task_id ASC
  `.pipe(NodeSqliteClient.readOnly);
  const tasks: ScheduledTask[] = [];
  for (const row of rows) {
    const decoded = yield* Effect.result(decodeRow(row));
    if (Result.isSuccess(decoded)) {
      const task = decoded.success;
      // next_run_at is freeform; skip unparseable values before they defect the poll.
      if (task.nextRunAt === null || Option.isSome(DateTime.make(task.nextRunAt))) {
        tasks.push(task);
      } else {
        yield* Effect.logWarning("Skipping schedule task row with invalid next_run_at", {
          taskId: row.task_id,
        });
      }
    } else {
      yield* Effect.logWarning("Skipping undecodable schedule task row", {
        taskId: row.task_id,
        cause: decoded.failure,
      });
    }
  }
  return tasks;
});

export const layer = Layer.effect(
  ScheduledTaskService,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const relayWriterReady = yield* Ref.make(false);
    const relayWriterEnablePermit = yield* Semaphore.make(1);
    // PRAGMAs are connection-local and must change outside a transaction. Keep FULL after
    // activation so workflow commits and pending-row cleanup use the same durability.
    const enableRelayWriter = Effect.fn("ScheduledTaskService.enableRelayWriter")(function* () {
      if (yield* Ref.get(relayWriterReady)) return;
      yield* relayWriterEnablePermit
        .withPermits(1)(
          Effect.gen(function* () {
            if (yield* Ref.get(relayWriterReady)) return;
            yield* sql`PRAGMA fullfsync = ON`;
            yield* sql`PRAGMA synchronous = FULL`;
            yield* Ref.set(relayWriterReady, true);
          }),
        )
        .pipe(Effect.mapError(dedupeError));
    });
    const hookTables = yield* sql<{ name: string }>`SELECT name FROM sqlite_master
      WHERE type = 'table' AND name IN ('scheduled_task_webhook_pending', 'scheduled_task_webhook_relay_receipts')`.pipe(
      NodeSqliteClient.readOnly,
      Effect.orDie,
    );
    const receiptOwners = hookTables.some(
      (table) => table.name === "scheduled_task_webhook_relay_receipts",
    )
      ? sql`OR (pending.task_id, pending.delivery_id) IN (
          SELECT hook_id, work_delivery_id FROM scheduled_task_webhook_relay_receipts
          WHERE work_delivery_id IS NOT NULL
        )`
      : sql``;
    const recoveringRelayWork = hookTables.some(
      (table) => table.name === "scheduled_task_webhook_pending",
    )
      ? yield* sql`
          SELECT 1 FROM scheduled_task_webhook_pending AS pending
          WHERE pending.delivery_id LIKE 'delivery:relay:%' OR EXISTS (
            SELECT 1 FROM json_each(CASE WHEN json_valid(pending.delivery_ids_json) THEN pending.delivery_ids_json ELSE '[]' END)
            WHERE value LIKE 'delivery:relay:%'
          ) ${receiptOwners}
          LIMIT 1
        `.pipe(NodeSqliteClient.readOnly, Effect.orDie)
      : [];
    if (recoveringRelayWork.length > 0) yield* enableRelayWriter().pipe(Effect.orDie);
    const assistantBus = yield* Effect.serviceOption(AssistantEventBus);
    const assertOrdinary = (input: Parameters<typeof assertOrdinaryAssistantDestination>[0]) =>
      assertOrdinaryAssistantDestination(input).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      );
    const assistantRepository = yield* Effect.serviceOption(AssistantRepository);
    const routineRepository = yield* Effect.serviceOption(AssistantRoutineRepository);
    const assertMutation = Effect.fn("ScheduledTaskService.assertMutation")(function* (
      taskId: ScheduledTaskId,
      target: {
        readonly projectId: ScheduledTask["projectId"];
        readonly threadId?: string | null | undefined;
      },
    ) {
      yield* yield* AssistantRoutineAuthorization;
      const capability = yield* Effect.serviceOption(AssistantRoutineMutation);
      const retained = Option.isSome(routineRepository)
        ? yield* routineRepository.value
            .find(taskId)
            .pipe(
              Effect.mapError((cause) =>
                taskError("Could not check routine ownership.", { taskId, cause }),
              ),
            )
        : null;
      if (Option.isSome(capability)) {
        if (capability.value.taskId !== taskId || Option.isNone(assistantRepository))
          return yield* taskError("Routine mutation target is not authorized.", { taskId });
        const owner = yield* assistantRepository.value
          .get(capability.value.scope)
          .pipe(
            Effect.mapError((cause) => taskError("Assistant is unavailable.", { taskId, cause })),
          );
        const binding = owner.detail.summary.binding;
        const threadId = target.threadId == null ? null : ThreadId.make(target.threadId);
        if (
          target.projectId !== binding.backingProjectId ||
          threadId === null ||
          (retained === null
            ? !(yield* assistantThreadIsCurrent({ threadId, ...binding }).pipe(
                Effect.provideService(SqlClient.SqlClient, sql),
                Effect.mapError((cause) =>
                  taskError("Could not check the routine thread.", { taskId, cause }),
                ),
              ))
            : threadId !== retained.threadId ||
              retained.environmentId !== capability.value.scope.environmentId ||
              retained.assistantId !== capability.value.scope.assistantId)
        )
          return yield* taskError("Routine must remain bound to its assistant thread.", {
            taskId,
          });
        return;
      }
      if (retained !== null)
        return yield* taskError("Use the assistant routine controls.", { taskId });
      yield* assertOrdinary({
        projectId: target.projectId,
        ...(target.threadId == null ? {} : { threadId: ThreadId.make(target.threadId) }),
      }).pipe(Effect.mapError((cause) => taskError(cause.message, { taskId, cause })));
    });
    const random = yield* SecureRandom.SecureRandom;
    const digest = yield* Digest.Digest;
    const mac = yield* Mac.Mac;
    const sha256Hex = (text: string) =>
      digest.digest(Digest.sha256, new TextEncoder().encode(text)).pipe(Effect.map(Hex.encode));
    const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;
    const serviceScope = yield* Effect.scope;
    const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
    const secretRequests = yield* SecretRequests.SecretRequests;
    const scheduler = yield* Scheduler.Scheduler;
    const readWebhookOrigin = yield* ScheduledTaskWebhookOrigin;
    const readHostedHookRetirement = yield* ScheduledTaskHostedHookRetirement;
    const managedPolicy = yield* ManagedPolicy.ManagedPolicy;
    // A folder that is not a Git repository, Scratch included, cannot hold a worktree.
    // Checked at fire time too: rows saved before this fallback, or whose folder has
    // since stopped being a repository, still carry a worktree strategy. Selected tracked
    // repositories get worktrees whether or not the project folder is a repository.
    const resolveWorkspaceStrategy = Effect.fn("ScheduledTaskService.resolveWorkspaceStrategy")(
      function* (projectId: ProjectId, strategy: ScheduledTask["workspaceStrategy"]) {
        return strategy.type === "worktree" &&
          ((yield* managedFolders.isScratchProject(projectId)) ||
            ((strategy.repositories ?? []).length === 0 &&
              (yield* threadLaunch.isNonGitProject(projectId))))
          ? ({ type: "root" } as const)
          : strategy;
      },
    );
    const webhookPolicyOrganization = ManagedPolicy.deniedBy(managedPolicy, "webhookTasks");
    // Existing webhook tasks stay stored but report why they do not run.
    const webhookPolicyBlock =
      webhookPolicyOrganization === undefined
        ? undefined
        : managedPolicyDeniedMessage(webhookPolicyOrganization, "webhook tasks");
    const withPolicy = (task: ScheduledTask): ScheduledTask =>
      webhookPolicyBlock !== undefined && task.schedule.type === "webhook"
        ? { ...task, blockedByPolicy: webhookPolicyBlock }
        : task;
    const webhookPermits = yield* Ref.make<ReadonlyMap<ScheduledTaskId, Semaphore.Semaphore>>(
      new Map(),
    );
    const webhookRateWindows = yield* Ref.make<ReadonlyMap<ScheduledTaskId, RateWindow>>(new Map());
    const webhookRejectedRateWindows = yield* Ref.make<ReadonlyMap<ScheduledTaskId, RateWindow>>(
      new Map(),
    );
    const webhookDedupeLogWindows = yield* Ref.make<
      ReadonlyMap<ScheduledTaskId, ReadonlyArray<number>>
    >(new Map());
    const pendingInFlight = yield* Ref.make<ReadonlySet<string>>(new Set());
    const webhookFilteredLogWindows = yield* Ref.make<
      ReadonlyMap<ScheduledTaskId, ReadonlyArray<number>>
    >(new Map());
    const activeRuns = yield* Ref.make<ReadonlySet<ScheduledTaskId>>(new Set());
    // Notifications re-emit the full list; slow subscribers need only the newest dirty signal.
    const changesPubSub = yield* PubSub.sliding<void>(1);
    const dueTasks = DueHint.make();
    const pendingWebhooks = DueHint.make();
    // Every scheduled_tasks write that can change next_run_at, enabled or run state notifies.
    const notifyChanged = dueTasks.invalidate.pipe(
      Effect.andThen(PubSub.publish(changesPubSub, undefined)),
      Effect.asVoid,
    );

    const selectAllRows = () =>
      sql<ScheduledTaskRow>`
      SELECT
        task_id,
        title,
        prompt,
        enabled,
        schedule_json,
        project_id,
        thread_id,
        thread_mode,
        workspace_strategy_json,
        model_selection_json,
        runtime_mode,
        interaction_mode,
        created_by,
        creation_source,
        created_at,
        updated_at,
        next_run_at,
        last_run_at,
        last_run_status,
        last_run_error,
        run_count,
        webhook_token,
        webhook_secret
      FROM scheduled_tasks
      -- Not updated_at: toggles, runs and edits rewrite it, and clients render
      -- this order as-is, so rows would move under the pointer.
      ORDER BY created_at DESC, task_id ASC
    `.pipe(NodeSqliteClient.readOnly);

    const listRows = Effect.fn("ScheduledTaskService.listRows")(function* () {
      const rows = yield* selectAllRows();
      const origin = yield* readWebhookOrigin;
      return yield* Effect.forEach(
        rows,
        (row) => decodeRow(row, origin).pipe(Effect.map(withPolicy)),
        { concurrency: 1 },
      );
    });

    const getRows = (id: ScheduledTaskId) =>
      sql<ScheduledTaskRow>`
      SELECT
        task_id,
        title,
        prompt,
        enabled,
        schedule_json,
        project_id,
        thread_id,
        thread_mode,
        workspace_strategy_json,
        model_selection_json,
        runtime_mode,
        interaction_mode,
        created_by,
        creation_source,
        created_at,
        updated_at,
        next_run_at,
        last_run_at,
        last_run_status,
        last_run_error,
        run_count,
        webhook_token,
        webhook_secret
      FROM scheduled_tasks
      WHERE task_id = ${id}
    `.pipe(NodeSqliteClient.readOnly);

    const findTask = Effect.fn("ScheduledTaskService.findTask")(function* (id: ScheduledTaskId) {
      const rows = yield* getRows(id).pipe(
        Effect.mapError((cause) =>
          taskError("Could not load schedule task.", { taskId: id, cause }),
        ),
      );
      const row = rows[0];
      if (row === undefined) return null;
      return withPolicy(yield* decodeRow(row, yield* readWebhookOrigin));
    });

    const findWebhookCredentials = (id: ScheduledTaskId) =>
      getRows(id).pipe(
        Effect.map((rows) =>
          rows[0] === undefined
            ? null
            : { token: rows[0].webhook_token, secret: rows[0].webhook_secret },
        ),
        Effect.mapError((cause) =>
          taskError("Could not load schedule task.", { taskId: id, cause }),
        ),
      );

    const newWebhookToken = random.randomBytes(32).pipe(
      Effect.map((bytes) => Buffer.from(bytes).toString("base64url")),
      Effect.mapError((cause) => taskError("Could not generate webhook token.", { cause })),
    );

    const loadTask = Effect.fn("ScheduledTaskService.loadTask")(function* (id: ScheduledTaskId) {
      const task = yield* findTask(id);
      if (task === null) {
        return yield* taskError("Schedule task not found.", { taskId: id });
      }
      return task;
    });

    // Run transitions own run-state columns; settings saves must not overwrite them.
    // Check existence in the write so edits cannot undo concurrent deletion.
    const saveTask = (
      task: ScheduledTask,
      requireExisting: boolean,
      /** The schedule this save read, when it left the schedule unchanged. */
      keptSchedule: ScheduledTask["schedule"] | null,
      /** The thread this save unbinds; any other stored thread is kept. */
      unboundThreadId: ThreadId | null,
      webhook: {
        readonly token: string | null;
        readonly secret: string | null;
        readonly secretChanged: boolean;
      },
    ) =>
      sql<{ task_id: string }>`
        INSERT INTO scheduled_tasks (
          task_id,
          title,
          prompt,
          enabled,
          schedule_json,
          project_id,
          thread_id,
          thread_mode,
          workspace_strategy_json,
          model_selection_json,
          runtime_mode,
          interaction_mode,
          created_by,
          creation_source,
          created_at,
          updated_at,
          next_run_at,
          last_run_at,
          last_run_status,
          last_run_error,
          run_count,
          webhook_token,
          webhook_secret
        )
        SELECT
          ${task.id},
          ${task.title},
          ${task.prompt},
          ${task.enabled ? 1 : 0},
          ${JSON.stringify(task.schedule)},
          ${task.projectId},
          ${task.threadId},
          ${scheduledTaskThreadMode(task)},
          ${JSON.stringify(task.workspaceStrategy)},
          ${JSON.stringify(task.modelSelection)},
          ${task.runtimeMode},
          ${task.interactionMode},
          ${task.createdBy},
          ${task.creationSource},
          ${task.createdAt},
          ${task.updatedAt},
          ${task.nextRunAt},
          ${task.lastRunAt},
          ${task.lastRunStatus},
          ${task.lastRunError},
          ${task.runCount},
          ${webhook.token},
          ${webhook.secret}
        WHERE ${requireExisting ? 0 : 1} = 1
           OR EXISTS (SELECT 1 FROM scheduled_tasks WHERE task_id = ${task.id})
        ON CONFLICT (task_id)
        DO UPDATE SET
          title = excluded.title,
          prompt = excluded.prompt,
          enabled = excluded.enabled,
          schedule_json = CASE
            WHEN ${task.schedule.type === "webhook" && task.schedule.relayEnabled === undefined ? 1 : 0}
              AND json_type(scheduled_tasks.schedule_json, '$.relayEnabled') IN ('true', 'false')
            THEN json_set(excluded.schedule_json, '$.relayEnabled', scheduled_tasks.schedule_json -> '$.relayEnabled')
            ELSE excluded.schedule_json
          END,
          project_id = excluded.project_id,
          -- A first run may bind the thread while this save is in flight, so a save
          -- without a thread keeps any thread but the one it unbinds.
          thread_id = CASE
            WHEN excluded.thread_mode = 'new_thread' THEN NULL
            WHEN excluded.project_id != scheduled_tasks.project_id THEN excluded.thread_id
            ELSE COALESCE(excluded.thread_id, NULLIF(scheduled_tasks.thread_id, ${unboundThreadId}))
          END,
          thread_mode = excluded.thread_mode,
          workspace_strategy_json = excluded.workspace_strategy_json,
          model_selection_json = excluded.model_selection_json,
          runtime_mode = excluded.runtime_mode,
          interaction_mode = excluded.interaction_mode,
          updated_at = excluded.updated_at,
          -- Keep a next_run_at that a finishing run moved during this save, unless
          -- another edit changed the schedule or enabled state meanwhile.
          next_run_at = CASE
            WHEN ${keptSchedule === null ? 0 : 1} = 1
              AND scheduled_tasks.schedule_json IN (
                excluded.schedule_json,
                ${keptSchedule === null ? null : JSON.stringify(keptSchedule)}
              )
              AND scheduled_tasks.enabled = excluded.enabled
            THEN scheduled_tasks.next_run_at
            ELSE excluded.next_run_at
          END,
          -- Only rotate changes a live token, so a save racing a rotation
          -- cannot bring the old URL back.
          webhook_token = CASE
            WHEN excluded.webhook_token IS NULL THEN NULL
            ELSE COALESCE(scheduled_tasks.webhook_token, excluded.webhook_token)
          END,
          webhook_secret = CASE
            WHEN ${webhook.secretChanged ? 1 : 0} = 1 THEN excluded.webhook_secret
            ELSE scheduled_tasks.webhook_secret
          END
        RETURNING task_id
      `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not save schedule task.", { taskId: task.id, cause }),
        ),
        Effect.flatMap((rows) =>
          rows.length > 0
            ? Effect.void
            : taskError("Schedule task not found.", { taskId: task.id }),
        ),
      );

    const deleteRow = (id: ScheduledTaskId) =>
      sql
        .withTransaction(
          sql`DELETE FROM scheduled_task_webhook_deliveries WHERE task_id = ${id}`.pipe(
            Effect.andThen(sql`DELETE FROM scheduled_tasks WHERE task_id = ${id}`),
          ),
        )
        .pipe(
          Effect.mapError((cause) =>
            taskError("Could not delete schedule task.", { taskId: id, cause }),
          ),
        );

    const markRunning = (id: ScheduledTaskId, startedAtIso: string, webhookDeliveryId?: string) =>
      sql<{ task_id: string }>`
        UPDATE scheduled_tasks
        SET updated_at = ${startedAtIso},
            last_run_at = ${startedAtIso},
            last_run_webhook_delivery_id = ${webhookDeliveryId ?? null},
            last_run_status = 'running',
            last_run_error = NULL
        WHERE task_id = ${id}
        RETURNING task_id
      `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not mark schedule task as running.", { taskId: id, cause }),
        ),
        Effect.flatMap((rows) =>
          rows.length > 0 ? Effect.void : taskError("Schedule task not found.", { taskId: id }),
        ),
      );

    const markCompleted = (input: {
      readonly id: ScheduledTaskId;
      readonly completedAtIso: string;
      readonly nextRunAtIso: string | null;
      readonly status: "succeeded" | "failed";
      readonly error: string | null;
      readonly startedAtIso: string;
    }) =>
      sql`
        UPDATE scheduled_tasks
        SET updated_at = ${input.completedAtIso},
            next_run_at = ${input.nextRunAtIso},
            last_run_status = ${input.status},
            last_run_error = ${input.error},
            run_count = run_count + 1
        WHERE task_id = ${input.id}
          AND last_run_status = 'running'
          AND last_run_at = ${input.startedAtIso}
        RETURNING task_id
      `.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.mapError((cause) =>
          taskError("Could not record schedule task run.", { taskId: input.id, cause }),
        ),
      );

    // A failure between markRunning and markCompleted must still write a terminal record:
    // runDueTasks skips 'running' rows forever, and the dispatch may already have gone out,
    // so next_run_at must advance. Pending webhook attempts count only with their completion.
    const releaseStuckRun = Effect.fn("ScheduledTaskService.releaseStuckRun")(
      function* (
        task: ScheduledTask,
        startedAtIso: string,
        message: string,
        pendingDeliveryId?: string,
      ) {
        const now = yield* localNow;
        const reread = yield* Effect.result(findTask(task.id));
        if (Result.isSuccess(reread) && reread.success === null) return;
        const source = Result.isSuccess(reread) && reread.success !== null ? reread.success : task;
        yield* sql`
          UPDATE scheduled_tasks
          SET last_run_status = 'failed',
              last_run_error = ${message},
              next_run_at = ${nextRunAfterRun({ ...source, lastRunAt: startedAtIso }, now)},
              updated_at = ${iso(now)},
              run_count = run_count + CASE WHEN EXISTS (
                SELECT 1 FROM scheduled_task_webhook_pending
                WHERE delivery_id = ${pendingDeliveryId ?? null} AND state = 'running'
              ) THEN 0 ELSE 1 END
          WHERE task_id = ${task.id} AND last_run_status = 'running'
        `;
        yield* notifyChanged;
      },
      (effect, task, _startedAtIso, _message, _pendingDeliveryId) =>
        effect.pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not release stuck schedule task run", {
              taskId: task.id,
              cause,
            }),
          ),
        ),
    );

    // Reads every run row but only the queued runs' messages, so the cost per
    // due interval tracks the thread's run count, not its transcript.
    const queuedOccurrence = Effect.fn("ScheduledTaskService.queuedOccurrence")(function* (
      taskId: ScheduledTaskId,
      threadId: ThreadId,
    ) {
      const { runs } = yield* threadManagement.getThreadRecords(threadId, ["runs"]);
      const queued = runs.filter((run) => run.status === "queued");
      if (queued.length === 0) return null;
      const queuedMessageIds = new Set(queued.map((run) => run.userMessageId));
      const { messages } = yield* threadManagement.getThreadRecords(threadId, ["messages"], {
        messageIds: [...queuedMessageIds],
      });
      const taskMessageIds = new Set(
        messages
          .filter((message) => message.scheduledTaskId === taskId)
          .map((message) => message.id),
      );
      const occurrences = queued.filter((run) => taskMessageIds.has(run.userMessageId));
      return occurrences.some((run) => run.queueHeld === true)
        ? "held"
        : occurrences.length > 0
          ? "queued"
          : null;
    });

    // The run already started the thread, so a failed write only costs the binding.
    // A thread deleted before the binding landed already ran its task cleanup, so apply that
    // cleanup here; a later deletion finds the binding. An unconfirmed lookup keeps the binding.
    const bindThread = Effect.fn("ScheduledTaskService.bindThread")(
      function* (task: ScheduledTask, threadId: ThreadId) {
        yield* sql`
          UPDATE scheduled_tasks SET thread_id = ${threadId}
          WHERE task_id = ${task.id} AND created_at = ${task.createdAt}
            AND project_id = ${task.projectId}
            AND thread_id IS NULL AND thread_mode != 'new_thread'
        `;
        const shell = yield* threadManagement.getThreadShell(threadId);
        if (shell === null || shell.deletedAt != null) yield* deleteForThread(threadId);
      },
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not bind a scheduled task to its first thread.", cause),
      ),
    );

    // A dispatch is recorded once the message is accepted; the provider can still
    // reject the turn after that, so follow the run and record its failure. A one-time
    // task whose turn completed at or after its runAt is spent, so it is removed; its
    // thread stays. A paused task always has a NULL next_run_at, so that alone proves nothing.
    const recordRunOutcome = Effect.fn("ScheduledTaskService.recordRunOutcome")(function* (
      taskId: ScheduledTaskId,
      startedAtIso: string,
      threadId: ThreadId,
      messageId: MessageId,
    ) {
      const shell = yield* threadManagement.getThreadShell(threadId);
      if (shell === null) return;
      const thread = { projectId: shell.projectId, threadId };
      const { runs } = yield* threadManagement.getProjectThreadRecords(thread, ["runs"]);
      const dispatched = runs.find((run) => run.userMessageId === messageId);
      if (dispatched === undefined) return;
      const { run } = yield* threadManagement.waitForThread({
        ...thread,
        runId: dispatched.id,
        timeoutMs: RUN_OUTCOME_WAIT_MS,
      });
      if (run === null || !ThreadManagementService.isTerminalRunStatus(run.status)) return;
      if (run.status === "completed") {
        const removed = yield* sql`
          DELETE FROM scheduled_tasks
          WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso}
            AND last_run_status = 'succeeded' AND next_run_at IS NULL
            AND json_extract(schedule_json, '$.type') = 'once'
            AND julianday(last_run_at) >= julianday(json_extract(schedule_json, '$.runAt'))
          RETURNING task_id
        `;
        if (removed.length > 0) yield* notifyChanged;
        return;
      }
      // Only the run's failed errors feed latestRootProviderFailure; a long-lived task
      // thread holds tens of thousands of items.
      const { turnItems, messages } = yield* threadManagement.getProjectThreadRecords(
        thread,
        ["turnItems", "messages"],
        {
          messageIds: [messageId],
          turnItemRunId: run.id,
          turnItemTypes: ["error"],
          turnItemStatuses: ["failed"],
        },
      );
      // A queued message promoted to a steer cancels its run and joins the active one.
      if (
        run.status === "cancelled" &&
        messages.find((message) => message.id === messageId)?.runId !== run.id
      )
        return;
      const error =
        latestRootProviderFailure(run, turnItems)?.message ?? UNSUCCESSFUL_RUN_ERRORS[run.status];
      const updated = yield* sql`
        UPDATE scheduled_tasks
        SET last_run_status = 'failed', last_run_error = ${error}
        WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso}
          AND (last_run_status = 'succeeded'
            OR (last_run_status = 'failed' AND last_run_error = ${HELD_OCCURRENCE_ERROR}))
        RETURNING task_id
      `;
      if (updated.length > 0) yield* notifyChanged;
    });

    const findCommittedWebhookCommand = Effect.fn(
      "ScheduledTaskService.findCommittedWebhookCommand",
    )(function* (commandId: string, messageId: string) {
      const [committed] = yield* sql<{ stream_id: string }>`
          SELECT stream_id FROM orchestration_events
          WHERE command_id IN (${commandId}, ${`${commandId}:initial-message`})
            AND aggregate_kind = 'thread'
            AND (
              event_type = 'run.created'
              OR (event_type = 'message.updated' AND json_extract(payload_json, '$.id') = ${messageId})
            )
          LIMIT 1
        `.pipe(NodeSqliteClient.readOnly, Effect.mapError(dedupeError));
      return committed === undefined ? undefined : ThreadId.make(committed.stream_id);
    });

    const hasCommittedWebhookDelivery = Effect.fn(
      "ScheduledTaskService.hasCommittedWebhookDelivery",
    )(function* (taskId: string, deliveryId: string) {
      const fireKey = `${taskId}:webhook:${deliveryId}`;
      if (
        yield* findCommittedWebhookCommand(
          `scheduled-task:${fireKey}`,
          `scheduled-task-message:${fireKey}`,
        )
      )
        return true;
      const [fire] = yield* sql`
          SELECT 1 FROM t3_workflow_v2_assistant_routine_fires AS fire
          JOIN orchestration_command_receipts AS receipt
            ON receipt.command_id = fire.command_id AND receipt.aggregate_kind = 'thread'
            AND receipt.aggregate_id = fire.thread_id AND receipt.status = 'accepted'
          WHERE fire.task_id = ${taskId} AND fire.trigger_kind = 'webhook'
            AND fire.trigger_identity = ${deliveryId}
        `.pipe(NodeSqliteClient.readOnly, Effect.mapError(dedupeError));
      return fire !== undefined;
    });

    const runTask = Effect.fn("ScheduledTaskService.runTask")(function* (
      task: ScheduledTask,
      trigger: "scheduled" | "manual" | "webhook",
      webhook?: {
        readonly deliveryId: string;
        readonly prompt: string;
        readonly dispatched: Ref.Ref<boolean>;
      },
      manualCommandId?: CommandId,
    ) {
      const routine = Option.isSome(routineRepository)
        ? yield* routineRepository.value
            .find(task.id)
            .pipe(
              Effect.mapError((cause) =>
                taskError("Assistant routine is unavailable.", { taskId: task.id, cause }),
              ),
            )
        : null;
      if (routine === null)
        yield* assertOrdinary({
          projectId: task.projectId,
          ...(task.threadId === null ? {} : { threadId: task.threadId }),
        }).pipe(Effect.mapError((cause) => taskError(cause.message, { taskId: task.id, cause })));
      if (routine !== null && trigger === "manual" && manualCommandId === undefined)
        return yield* taskError("Assistant run-now requires a retained command identity.", {
          taskId: task.id,
        });
      if (
        routine !== null &&
        trigger === "manual" &&
        manualCommandId !== undefined &&
        Option.isSome(routineRepository)
      ) {
        const retained = yield* routineRepository.value
          .recoverTask(task.id, { trigger, triggerIdentity: manualCommandId })
          .pipe(
            Effect.mapError((cause) =>
              taskError("Could not recover assistant manual fire.", { taskId: task.id, cause }),
            ),
          );
        if (retained?.receiptStatus === "accepted")
          return { task, threadId: retained.threadId, dispatchFailed: false };
      }
      // Read before reserving: nothing between the reservation and its release may fail.
      const startedAt = yield* localNow;
      const startedAtIso = iso(startedAt);
      const run = Effect.gen(function* () {
        // Re-read stale poll snapshots so deleted, paused or postponed tasks cannot fire.
        const active = yield* findTask(task.id);
        if (active === null) {
          if (webhook !== undefined) {
            return yield* new WebhookDeliverySkipped({
              reason: "The task was deleted before this delivery ran.",
            });
          }
          if (trigger !== "scheduled") {
            return yield* taskError("Schedule task not found.", { taskId: task.id });
          }
          return { task, threadId: null, dispatchFailed: false };
        }
        if (
          webhook !== undefined &&
          (yield* sql`SELECT 1 FROM scheduled_task_webhook_pending WHERE delivery_id = ${webhook.deliveryId} AND state = 'completed'`.pipe(
            NodeSqliteClient.readOnly,
          )).length > 0
        )
          return {
            task: { ...active, lastRunStatus: "succeeded" as const },
            threadId: null,
            dispatchFailed: false,
          };
        const parsedNextRunAt =
          active.nextRunAt === null ? Option.none() : DateTime.make(active.nextRunAt);
        if (
          trigger === "scheduled" &&
          (!active.enabled ||
            Option.isNone(parsedNextRunAt) ||
            DateTime.toEpochMillis(parsedNextRunAt.value) > DateTime.toEpochMillis(startedAt))
        ) {
          return { task: active, threadId: null, dispatchFailed: false };
        }
        // A thread that stays busy would otherwise collect one copy of the
        // prompt per interval. A failed read falls through to the normal send.
        if (
          trigger === "scheduled" &&
          active.schedule.type !== "once" &&
          active.threadId !== null
        ) {
          const occurrence = yield* queuedOccurrence(
            active.id,
            ThreadId.make(active.threadId),
          ).pipe(Effect.orElseSucceed(() => null));
          if (occurrence !== null) {
            yield* rescheduleMissedRun(
              active,
              startedAt,
              "previous occurrence still queued",
              occurrence === "held" ? HELD_OCCURRENCE_ERROR : undefined,
            );
            return { task: active, threadId: null, dispatchFailed: false };
          }
        }
        const triggerIdentity =
          trigger === "manual"
            ? (manualCommandId ?? startedAtIso)
            : trigger === "webhook"
              ? webhook!.deliveryId
              : (active.nextRunAt ?? startedAtIso);
        const fireKey =
          routine === null
            ? webhook === undefined
              ? `${active.id}:${DateTime.toEpochMillis(startedAt)}:${trigger}`
              : `${active.id}:webhook:${webhook.deliveryId}`
            : `assistant-routine:${yield* sha256Hex(
                canonicalProjectWorkPayload([active.id, trigger, triggerIdentity]),
              )}`;
        const commandId = CommandId.make(routine === null ? `scheduled-task:${fireKey}` : fireKey);
        const messageId = MessageId.make(
          routine === null ? `scheduled-task-message:${fireKey}` : `${fireKey}:message`,
        );
        const retained =
          routine === null || Option.isNone(routineRepository)
            ? null
            : yield* routineRepository.value
                .recoverTask(active.id, { trigger, triggerIdentity })
                .pipe(
                  Effect.mapError((cause) =>
                    taskError("Could not recover assistant routine.", { taskId: active.id, cause }),
                  ),
                );
        const previousFire = retained?.fireKey === fireKey ? retained : null;
        const findCommittedLaunch = Effect.gen(function* () {
          if (webhook === undefined) return undefined;
          if (previousFire?.receiptStatus === "accepted") return previousFire.threadId;
          return yield* findCommittedWebhookCommand(commandId, messageId);
        });
        const committedRun = yield* findCommittedLaunch;
        // Reject queued deliveries after pause, same-id recreation or trigger changes.
        if (webhook !== undefined && committedRun === undefined) {
          const reason =
            active.createdAt !== task.createdAt
              ? "The task was replaced before this delivery ran."
              : active.schedule.type !== "webhook"
                ? "The task's trigger changed before this delivery ran."
                : webhookPolicyBlock !== undefined
                  ? webhookPolicyBlock
                  : !active.enabled
                    ? "The task was paused before this delivery ran."
                    : null;
          if (reason !== null) return yield* new WebhookDeliverySkipped({ reason });
        }

        const prompt = webhook?.prompt ?? active.prompt;
        if (previousFire !== null) {
          if (webhook === undefined && previousFire.receiptStatus === "accepted")
            return { task: active, threadId: previousFire.threadId, dispatchFailed: false };
          if (
            webhook === undefined ||
            previousFire.receiptStatus === "rejected" ||
            (committedRun === undefined &&
              (previousFire.threadId !== active.threadId ||
                previousFire.commandId !== commandId ||
                previousFire.messageId !== messageId ||
                previousFire.promptHash !== (yield* sha256Hex(prompt))))
          )
            return yield* taskError(
              "This assistant fire is already retained; inspect its dispatch status before trying again.",
              { taskId: active.id },
            );
        }
        if (routine !== null && Option.isSome(routineRepository) && committedRun === undefined)
          yield* routineRepository.value
            .assertRunnable(active.id)
            .pipe(
              Effect.mapError((cause) =>
                taskError("Assistant routine is not runnable.", { taskId: active.id, cause }),
              ),
            );
        const claim = Effect.gen(function* () {
          yield* yield* AssistantRoutineAuthorization;
          if (routine !== null && Option.isSome(routineRepository) && previousFire === null)
            yield* routineRepository.value.beginFire({
              taskId: active.id,
              fireKey,
              trigger,
              triggerIdentity,
              commandId,
              messageId,
              startedAt: startedAtIso,
              promptHash: yield* sha256Hex(prompt),
            });
          yield* markRunning(active.id, startedAtIso, webhook?.deliveryId);
          if (webhook !== undefined)
            yield* sql`UPDATE scheduled_task_webhook_pending SET state = 'running' WHERE delivery_id = ${webhook.deliveryId}`;
        });
        if (routine !== null || webhook !== undefined)
          yield* sql.withTransaction(claim).pipe(
            Effect.catch((cause) =>
              Effect.gen(function* () {
                if (
                  isAssistantError(cause) &&
                  cause.reason === "needs-repair" &&
                  Option.isSome(routineRepository)
                )
                  yield* routineRepository.value.pause(active.id).pipe(
                    Effect.mapError((pauseCause) =>
                      taskError("Could not pause invalid assistant routine.", {
                        taskId: active.id,
                        cause: pauseCause,
                      }),
                    ),
                  );
                return yield* taskError("Could not claim schedule fire.", {
                  taskId: active.id,
                  cause,
                });
              }),
            ),
          );
        else yield* markRunning(active.id, startedAtIso);
        yield* notifyChanged;

        yield* yield* AssistantRoutineAuthorization;
        const threadMode = scheduledTaskThreadMode(active);

        // A bound thread can move to another project (No project to a project) while
        // this fires. Follow it; one move needs at most two retries. Same ids replay safely.
        const sendBound = (
          threadId: ThreadId,
          projectId: ProjectId,
          retries: number,
        ): ReturnType<typeof threadManagement.sendToThread> =>
          threadManagement
            .sendToThread({
              projectId,
              commandId,
              threadId,
              messageId,
              scheduledTaskId: active.id,
              text: prompt,
              attachments: [],
              mode: "queue",
              ...(threadMode === "fresh_session" ? { freshContext: true } : {}),
              createdBy: routine === null ? active.createdBy : "system",
              creationSource: routine === null ? active.creationSource : "server",
            })
            .pipe(
              Effect.catchTags({
                ThreadManagementThreadNotFoundError: (error) =>
                  retries === 0
                    ? Effect.fail(error)
                    : threadManagement.getThreadShell(threadId).pipe(
                        Effect.orElseSucceed(() => null),
                        Effect.flatMap((shell) =>
                          shell === null || shell.projectId === projectId
                            ? Effect.fail(error)
                            : sendBound(threadId, shell.projectId, retries - 1),
                        ),
                      ),
              }),
            );

        // Capture defects and interrupts too so dispatch failures still reach markCompleted.
        const dispatchedRun =
          committedRun !== undefined
            ? Exit.succeed(committedRun)
            : active.threadId === null
              ? yield* Effect.exit(
                  resolveWorkspaceStrategy(active.projectId, active.workspaceStrategy).pipe(
                    Effect.flatMap((workspaceStrategy) =>
                      threadLaunch.launch({
                        commandId,
                        projectId: active.projectId,
                        title: active.title,
                        titleRenamed: true,
                        modelSelection: active.modelSelection,
                        runtimeMode: active.runtimeMode,
                        interactionMode: active.interactionMode,
                        workspaceStrategy,
                        initialMessage: {
                          messageId,
                          scheduledTaskId: active.id,
                          text: prompt,
                          attachments: [],
                        },
                        createdBy: routine === null ? active.createdBy : "system",
                        creationSource: routine === null ? active.creationSource : "server",
                      }),
                    ),
                    Effect.map((launched) => launched.threadId),
                    Effect.tap((threadId) =>
                      threadMode === "new_thread" ? Effect.void : bindThread(active, threadId),
                    ),
                  ),
                )
              : yield* Effect.exit(
                  // The stored selection only seeds fresh threads. A bound run
                  // follows the thread's current provider, so it passes none.
                  sendBound(ThreadId.make(active.threadId), active.projectId, 2).pipe(
                    Effect.as(ThreadId.make(active.threadId)),
                  ),
                );

        // An accepted command can outlive its caller's response.
        const recoveredRun =
          dispatchedRun._tag === "Failure" ? yield* findCommittedLaunch : undefined;
        const result = recoveredRun === undefined ? dispatchedRun : Exit.succeed(recoveredRun);
        const runSucceeded = result._tag === "Success";
        if (webhook !== undefined && runSucceeded) {
          yield* Ref.set(webhook.dispatched, true);
          if (
            (recoveredRun !== undefined || committedRun !== undefined) &&
            active.threadId === null &&
            threadMode !== "new_thread"
          )
            yield* bindThread(active, result.value);
        }
        if (routine !== null && Option.isSome(assistantBus))
          yield* assistantBus.value.publish(routine);
        if (runSucceeded && routine !== null && Option.isSome(routineRepository))
          yield* routineRepository.value.markDispatched(fireKey).pipe(
            Effect.mapError((cause) =>
              taskError("Could not retain assistant dispatch acknowledgement.", {
                taskId: active.id,
                cause,
              }),
            ),
          );
        const completedAt = yield* localNow;
        const lastRunStatus = runSucceeded ? ("succeeded" as const) : ("failed" as const);
        const lastRunError = runSucceeded ? null : dispatchErrorMessage(result.cause);
        const threadId = runSucceeded ? result.value : null;
        // One transaction, so an edit cannot land between reading the schedule and
        // writing the next run computed from it. The origin is read first: it reads
        // files, and the transaction holds SQLite's writer lock.
        const origin = yield* readWebhookOrigin;
        const record = Effect.gen(function* () {
          const [row] = yield* getRows(task.id);
          const current = row === undefined ? null : yield* decodeRow(row, origin);
          const scheduleSource = current ?? task;
          const completed: ScheduledTask = {
            ...scheduleSource,
            updatedAt: iso(completedAt),
            lastRunAt: startedAtIso,
            // A manual run that starts before a one-time run must not use it up.
            nextRunAt: nextRunAt(
              scheduleSource,
              scheduleSource.schedule.type === "once" ? startedAt : completedAt,
            ),
            lastRunStatus,
            lastRunError,
            runCount: scheduleSource.runCount + 1,
          };
          if (current === null) return { recorded: completed, written: false };
          // startedAtIso in the guard ensures this writes only to the row this
          // run marked as running — a task deleted mid-run and recreated with
          // the same id (idempotent commandId replay) must not be stamped.
          const completion = markCompleted({
            id: task.id,
            completedAtIso: completed.updatedAt,
            nextRunAtIso: completed.nextRunAt,
            status: lastRunStatus,
            error: lastRunError,
            startedAtIso,
          });
          let written = false;
          if (webhook === undefined) written = yield* completion;
          else {
            const pending =
              yield* sql`SELECT 1 FROM scheduled_task_webhook_pending WHERE delivery_id = ${webhook.deliveryId}`;
            if (pending.length === 0) written = yield* completion;
            else {
              const counted =
                yield* sql`UPDATE scheduled_task_webhook_pending SET state = ${runSucceeded ? "completed" : "failed"}
                WHERE delivery_id = ${webhook.deliveryId} AND state NOT IN ('completed', 'failed') RETURNING delivery_id`;
              if (counted.length > 0) written = yield* completion;
            }
          }
          // A row recreated mid-run is not this run's, so report what is stored.
          return { recorded: written ? completed : current, written };
        });
        const { recorded, written } = yield* sql
          .withTransaction(record)
          .pipe(
            Effect.mapError((cause) =>
              isScheduledTaskError(cause)
                ? cause
                : taskError(
                    webhook === undefined
                      ? "Could not record schedule task run."
                      : "Could not record webhook completion.",
                    { taskId: task.id, cause },
                  ),
            ),
          );
        if (written) yield* notifyChanged;
        if (written && threadId !== null) {
          yield* recordRunOutcome(active.id, startedAtIso, threadId, messageId).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not record scheduled run outcome", {
                taskId: active.id,
                cause,
              }),
            ),
            Effect.forkIn(serviceScope),
          );
        }
        // The stored row can belong to a replacement, so report this dispatch separately.
        return { task: recorded, threadId, dispatchFailed: !runSucceeded };
      }).pipe(
        Effect.onError((cause) =>
          releaseStuckRun(task, startedAtIso, errorMessage(cause), webhook?.deliveryId),
        ),
      );

      // Reserve and release as one bracket so an interrupt cannot leave the task marked busy.
      return yield* Effect.acquireUseRelease(
        Ref.modify(activeRuns, (active) => {
          if (active.has(task.id)) return [false, active] as const;
          const next = new Set(active);
          next.add(task.id);
          return [true, next] as const;
        }),
        (reserved) =>
          reserved
            ? run
            : trigger !== "scheduled"
              ? Effect.fail(taskError("Schedule task is already running.", { taskId: task.id }))
              : Effect.succeed({ task, threadId: null, dispatchFailed: false }),
        (reserved) =>
          reserved
            ? Ref.update(activeRuns, (active) => {
                const next = new Set(active);
                next.delete(task.id);
                return next;
              })
            : Effect.void,
      );
    });

    const rescheduleMissedRun = Effect.fn("ScheduledTaskService.rescheduleMissedRun")(function* (
      task: ScheduledTask,
      now: DateTime.DateTime,
      reason = "missed",
      runError?: string,
    ) {
      const next = nextRunAt(task, now);
      yield* Effect.logInfo("Skipping schedule task run", {
        taskId: task.id,
        reason,
        missedRunAt: task.nextRunAt,
        rescheduledTo: next,
      });
      // `task` can be a stale batch snapshot; a run or edit since then already moved the row on.
      const updated = yield* sql`
        UPDATE scheduled_tasks
        SET next_run_at = ${next},
            updated_at = ${iso(now)}
            ${
              runError === undefined
                ? sql``
                : sql`, last_run_status = CASE
                    WHEN last_run_status IS ${task.lastRunStatus} AND last_run_error IS ${task.lastRunError}
                    THEN 'failed' ELSE last_run_status END,
                  last_run_error = CASE
                    WHEN last_run_status IS ${task.lastRunStatus} AND last_run_error IS ${task.lastRunError}
                    THEN ${runError} ELSE last_run_error END`
            }
        WHERE task_id = ${task.id}
          AND next_run_at IS ${task.nextRunAt}
          AND last_run_at IS ${task.lastRunAt}
        RETURNING task_id
      `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not reschedule missed schedule task run.", { taskId: task.id, cause }),
        ),
      );
      if (updated.length > 0) yield* notifyChanged;
    });

    const runDueTasks = Effect.fn("ScheduledTaskService.runDueTasks", { attributes: routineSpan })(
      function* () {
        const now = yield* localNow;
        const nowMs = DateTime.toEpochMillis(now);
        if (yield* dueTasks.isIdle(nowMs)) return;
        const readVersion = yield* dueTasks.version;
        const [next] = yield* sql<{ next_run_at: string | null }>`
        SELECT MIN(next_run_at) AS next_run_at FROM scheduled_tasks
        WHERE enabled = 1 AND next_run_at IS NOT NULL AND last_run_status <> 'running'
      `.pipe(
          NodeSqliteClient.readOnly,
          Effect.mapError((cause) => taskError("Could not list schedule tasks.", { cause })),
        );
        // Compare as text like listDueTasks: expanded years (`+011533-…`) sort first but parse far ahead.
        const nextRunAt = next?.next_run_at ?? null;
        if (nextRunAt === null || nextRunAt > iso(now)) {
          const nextDueAt =
            nextRunAt === null
              ? Option.some(Infinity)
              : DateTime.make(nextRunAt).pipe(Option.map(DateTime.toEpochMillis));
          if (Option.isSome(nextDueAt) && nextDueAt.value > nowMs) {
            yield* dueTasks.record(readVersion, nextDueAt.value, nowMs);
          }
          return;
        }
        const tasks = yield* listDueTasks(now).pipe(
          Effect.mapError((cause) => taskError("Could not list schedule tasks.", { cause })),
        );
        const due = tasks.flatMap((task) =>
          task.nextRunAt === null ? [] : [{ task, dueAt: DateTime.makeUnsafe(task.nextRunAt) }],
        );
        yield* Effect.forEach(
          due,
          ({ task, dueAt }) =>
            Effect.suspend(() =>
              isMissedFixedTimeRun(task.schedule, dueAt, now)
                ? rescheduleMissedRun(
                    task,
                    now,
                    "missed",
                    "Missed a scheduled run because the server was not running at that time.",
                  )
                : runTask(task, "scheduled"),
            ).pipe(
              Effect.catch((cause) =>
                Effect.logWarning("Scheduled task run failed", { taskId: task.id, cause }),
              ),
            ),
          { concurrency: 1, discard: true },
        );
      },
    );

    // Recover crash-left running rows that the due-task filter would otherwise skip forever.
    yield* Effect.gen(function* () {
      const rows = yield* selectAllRows();
      const stuck = rows.filter((row) => row.last_run_status === "running");
      if (stuck.length === 0) return;
      const now = yield* localNow;
      yield* Effect.forEach(
        stuck,
        (row) =>
          Effect.gen(function* () {
            if (Option.isSome(routineRepository)) {
              const binding = yield* routineRepository.value.find(
                ScheduledTaskId.make(row.task_id),
              );
              // The pending row and fire claim commit together. Dispatch can resume that exact
              // command and account for it after checking its receipt.
              if (
                binding !== null &&
                (yield* sql`SELECT 1 FROM scheduled_tasks AS task
                  JOIN scheduled_task_webhook_pending AS pending
                    ON pending.delivery_id = task.last_run_webhook_delivery_id
                  WHERE task.task_id = ${row.task_id} AND pending.state = 'running'`).length === 0
              ) {
                const retained = yield* routineRepository.value.recoverTask(binding.taskId);
                const decoded = yield* decodeRow(row);
                const accepted = retained?.receiptStatus === "accepted";
                yield* sql`UPDATE scheduled_tasks SET last_run_status=${accepted ? "succeeded" : "failed"},last_run_error=${accepted ? null : "Assistant fire has no accepted receipt; it will not be replayed."},next_run_at=${nextRunAt(decoded, now)},updated_at=${iso(now)},run_count=run_count+1 WHERE task_id=${row.task_id} AND last_run_status='running'`;
                if (retained !== null && accepted)
                  yield* routineRepository.value.markDispatched(retained.fireKey);
                return;
              }
            }
            const decoded = yield* Effect.result(decodeRow(row));
            if (Result.isSuccess(decoded)) {
              yield* sql`
                UPDATE scheduled_tasks
                SET last_run_status = 'failed',
                    last_run_error = 'Run was interrupted by a server restart.',
                    next_run_at = ${nextRunAfterRun(decoded.success, now)},
                    updated_at = ${iso(now)},
                    run_count = run_count + CASE WHEN EXISTS (
                      SELECT 1 FROM scheduled_task_webhook_pending
                      WHERE task_id IS ${row.task_id} AND state = 'running'
                        AND delivery_id = scheduled_tasks.last_run_webhook_delivery_id
                    ) THEN 0 ELSE 1 END
                WHERE task_id IS ${row.task_id} AND last_run_status = 'running'
              `;
              return;
            }
            yield* Effect.logWarning(
              "Recovering undecodable schedule task row without rescheduling",
              { taskId: row.task_id, cause: decoded.failure },
            );
            yield* sql`
              UPDATE scheduled_tasks
              SET last_run_status = 'failed',
                  last_run_error = 'Run was interrupted by a server restart.',
                  updated_at = ${iso(now)},
                  run_count = run_count + CASE WHEN EXISTS (
                    SELECT 1 FROM scheduled_task_webhook_pending
                    WHERE task_id IS ${row.task_id} AND state = 'running'
                        AND delivery_id = scheduled_tasks.last_run_webhook_delivery_id
                  ) THEN 0 ELSE 1 END
              WHERE task_id IS ${row.task_id} AND last_run_status = 'running'
            `;
          }),
        { concurrency: 1, discard: true },
      );
      yield* notifyChanged;
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not reset interrupted schedule task runs", { cause }),
      ),
    );

    yield* scheduler.register("scheduled-tasks", runDueTasks());

    const list: ScheduledTaskService["Service"]["list"] = () =>
      listRows().pipe(
        Effect.map((tasks) => ({
          tasks,
          timeZone: DateTime.zoneToString(DateTime.zoneMakeLocal()),
        })),
        Effect.mapError((cause) => taskError("Could not list schedule tasks.", { cause })),
      );

    const subscribeList: ScheduledTaskService["Service"]["subscribeList"] = () =>
      Stream.unwrap(
        Effect.gen(function* () {
          // Subscribe before reading to buffer concurrent changes.
          const subscription = yield* PubSub.subscribe(changesPubSub);
          return Stream.concat(
            Stream.fromEffect(list()),
            Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => list())),
          );
        }),
      );

    const requireDestinationThread = Effect.fn("ScheduledTaskService.requireDestinationThread")(
      function* (threadId: ThreadId, projectId: ProjectId, taskId: ScheduledTaskId) {
        const thread = yield* threadManagement
          .getThreadShell(threadId)
          .pipe(
            Effect.mapError((cause) =>
              taskError("Could not read the destination thread.", { taskId, cause }),
            ),
          );
        if (thread === null || thread.deletedAt !== null) {
          return yield* taskError("That thread no longer exists.", { taskId });
        }
        if (thread.archivedAt !== null) {
          return yield* taskError(
            "That thread is archived. Unarchive it or pick another destination.",
            { taskId },
          );
        }
        if (thread.projectId !== projectId) {
          return yield* taskError("That thread belongs to a different project.", { taskId });
        }
      },
    );

    const upsert: ScheduledTaskService["Service"]["upsert"] = Effect.fn(
      "ScheduledTaskService.upsert",
    )(function* (input) {
      // A webhook task the policy blocks can still be edited while it is off.
      if (input.enabled && input.schedule.type === "webhook" && webhookPolicyBlock !== undefined) {
        return yield* taskError(
          webhookPolicyBlock,
          input.id === undefined ? {} : { taskId: input.id },
        );
      }
      const now = yield* localNow;
      const uuid =
        input.commandId === undefined
          ? yield* random
              .uuidV4()
              .pipe(
                Effect.mapError((cause) =>
                  taskError("Could not generate schedule task id.", { cause }),
                ),
              )
          : null;
      const id =
        input.id ??
        (input.commandId
          ? scheduledTaskIdForCommand(input.commandId)
          : ScheduledTaskId.make(`scheduled-task:${uuid}`));
      // Look up by the *resolved* id so idempotent creates (commandId replays)
      // keep their run history, and so real load failures propagate instead
      // of silently resetting an existing row.
      const existingTask = yield* findTask(id);
      if (
        input.schedule.type === "webhook" &&
        input.schedule.relayEnabled === true &&
        !isRelayHookId(id)
      ) {
        return yield* taskError("This task ID cannot be used as a relay hook.", { taskId: id });
      }
      const threadMode = resolveThreadMode(input, existingTask);
      const keptThreadId =
        input.threadId ?? (input.unbindThread === true ? null : (existingTask?.threadId ?? null));
      // A bound thread belongs to its project, so moving the task leaves it for a new one.
      const movedOffThread =
        existingTask !== null &&
        existingTask.projectId !== input.projectId &&
        keptThreadId === existingTask.threadId;
      const threadId = threadMode === "new_thread" || movedOffThread ? null : keptThreadId;
      // Checks the resolved destination, so a routine cannot leave its assistant thread.
      yield* assertMutation(id, { projectId: input.projectId, threadId });
      if (existingTask !== null) yield* assertMutation(id, existingTask);
      // An unchanged destination is not rechecked, so a task on an archived thread stays editable.
      if (threadId !== null && threadId !== existingTask?.threadId) {
        yield* requireDestinationThread(threadId, input.projectId, id);
      }
      // Refused on save rather than at run time; a disabled task can still be saved, so one
      // stored above the ceiling can be turned off before its mode is lowered. A task bound to a
      // thread runs in that thread's mode, which the orchestrator checks instead. Checked before
      // the save consumes a webhook secret.
      const modeDenial =
        input.enabled && threadId === null
          ? managedRuntimeModeDenial(managedPolicy.summary, input.runtimeMode)
          : undefined;
      if (modeDenial !== undefined) return yield* taskError(modeDenial, { taskId: id });
      // Keep the existing next_run_at when the schedule itself is untouched:
      // editing a title or prompt must not postpone (or resurrect) a due
      // run — only schedule/enabled changes restart the clock.
      const schedule: ScheduledTask["schedule"] =
        input.schedule.type === "webhook"
          ? {
              type: "webhook",
              signature:
                input.schedule.signature == null
                  ? null
                  : {
                      header: input.schedule.signature.header.toLowerCase(),
                      encoding: input.schedule.signature.encoding,
                      prefix: input.schedule.signature.prefix,
                    },
              maxDeliveryAgeMinutes: input.schedule.maxDeliveryAgeMinutes ?? null,
              ...(input.schedule.relayEnabled === undefined
                ? {}
                : { relayEnabled: input.schedule.relayEnabled }),
              ...(input.schedule.dedupe === undefined
                ? existingTask?.schedule.type === "webhook" &&
                  existingTask.schedule.dedupe !== undefined
                  ? { dedupe: existingTask.schedule.dedupe }
                  : {}
                : { dedupe: input.schedule.dedupe }),
              ...webhookFilters(
                // Omitted keeps the stored filters, so a client that predates
                // them can re-save a task without clearing them.
                input.schedule.filters ??
                  (existingTask?.schedule.type === "webhook"
                    ? existingTask.schedule.filters
                    : undefined),
              ),
            }
          : input.schedule.type === "once"
            ? { type: "once", runAt: iso(DateTime.makeUnsafe(input.schedule.runAt)) }
            : input.schedule;
      const webhook =
        input.schedule.type === "webhook"
          ? yield* Effect.gen(function* () {
              const existing = existingTask === null ? null : yield* findWebhookCredentials(id);
              const token = existing?.token ?? (yield* newWebhookToken);
              const signature = input.schedule.type === "webhook" ? input.schedule.signature : null;
              // A secretRef is a value the user entered for an agent; this
              // save consumes it, so it cannot be used again. A replay of a
              // save that already used it keeps the secret that save stored.
              const replay = input.commandId !== undefined && existing?.secret != null;
              const fromRef =
                signature?.secretRef === undefined
                  ? undefined
                  : yield* secretRequests
                      .consume({ ref: signature.secretRef, projectId: input.projectId })
                      .pipe(
                        Effect.catch((error) =>
                          replay
                            ? Effect.void
                            : Effect.fail(taskError(error.message, { taskId: id })),
                        ),
                      );
              // A ref, when given, is the only source: a plain secret sent
              // alongside it must not replace what a replayed save stored.
              const provided = signature?.secretRef === undefined ? signature?.secret : fromRef;
              const secret = signature == null ? null : (provided ?? existing?.secret ?? null);
              const secretChanged =
                signature == null || provided !== undefined || existing === null;
              if (signature != null && secret === null) {
                return yield* taskError("A webhook signature check needs a signing secret.", {
                  taskId: id,
                });
              }
              return { token, secret, secretChanged };
            })
          : { token: null, secret: null, secretChanged: true };
      const workspaceStrategy = yield* resolveWorkspaceStrategy(
        input.projectId,
        input.workspaceStrategy,
      );
      const scheduleUnchanged =
        existingTask !== null &&
        existingTask.enabled === input.enabled &&
        isSameSchedule(existingTask.schedule, schedule);
      if (!scheduleUnchanged)
        yield* requireFutureOnce({ enabled: input.enabled, schedule }, now, id);
      const task: ScheduledTask = {
        id,
        title: input.title,
        prompt: input.prompt,
        enabled: input.enabled,
        schedule,
        projectId: input.projectId,
        threadId,
        threadMode,
        workspaceStrategy,
        modelSelection: input.modelSelection,
        runtimeMode: input.runtimeMode,
        interactionMode: input.interactionMode,
        createdBy: existingTask?.createdBy ?? input.createdBy ?? "user",
        creationSource: input.creationSource ?? "web",
        createdAt: existingTask?.createdAt ?? iso(now),
        updatedAt: iso(now),
        nextRunAt: scheduleUnchanged
          ? existingTask.nextRunAt
          : nextRunAt({ enabled: input.enabled, schedule }, now),
        lastRunAt: existingTask?.lastRunAt ?? null,
        lastRunStatus: existingTask?.lastRunStatus ?? "never",
        lastRunError: existingTask?.lastRunError ?? null,
        runCount: existingTask?.runCount ?? 0,
      };
      yield* saveTask(
        task,
        input.requireExisting === true,
        scheduleUnchanged ? existingTask.schedule : null,
        threadId === null && input.unbindThread === true ? (existingTask?.threadId ?? null) : null,
        webhook,
      );
      yield* notifyChanged;
      return { task: (yield* findTask(id)) ?? task };
    });

    const setEnabled: ScheduledTaskService["Service"]["setEnabled"] = Effect.fn(
      "ScheduledTaskService.setEnabled",
    )(function* (input) {
      const existing = yield* loadTask(input.id);
      yield* assertMutation(input.id, existing);
      if (existing.enabled === input.enabled) return { task: existing };
      if (
        input.enabled &&
        existing.schedule.type === "webhook" &&
        webhookPolicyBlock !== undefined
      ) {
        return yield* taskError(webhookPolicyBlock, { taskId: input.id });
      }
      const modeDenial =
        input.enabled && existing.threadId === null
          ? managedRuntimeModeDenial(managedPolicy.summary, existing.runtimeMode)
          : undefined;
      if (modeDenial !== undefined) {
        return yield* taskError(modeDenial, { taskId: input.id });
      }
      const now = yield* localNow;
      yield* requireFutureOnce(
        { enabled: input.enabled, schedule: existing.schedule },
        now,
        input.id,
      );
      const next = nextRunAt({ enabled: input.enabled, schedule: existing.schedule }, now);
      // RETURNING so a task deleted between the load and this UPDATE is a
      // visible not-found error, not a false success.
      const updated = yield* sql<{ task_id: string }>`
          UPDATE scheduled_tasks
          SET enabled = ${input.enabled ? 1 : 0},
              next_run_at = ${next},
              updated_at = ${iso(now)}
          WHERE task_id = ${input.id}
          RETURNING task_id
        `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not update schedule task.", { taskId: input.id, cause }),
        ),
      );
      if (updated.length === 0) {
        return yield* taskError("Schedule task not found.", { taskId: input.id });
      }
      yield* notifyChanged;
      return {
        task: { ...existing, enabled: input.enabled, nextRunAt: next, updatedAt: iso(now) },
      };
    });

    const forgetWebhookTask = (id: ScheduledTaskId) =>
      Effect.all(
        [
          Ref.update(webhookRateWindows, (windows) => {
            const next = new Map(windows);
            next.delete(id);
            return next;
          }),
          Ref.update(webhookRejectedRateWindows, (windows) => {
            const next = new Map(windows);
            next.delete(id);
            return next;
          }),
          Ref.update(webhookDedupeLogWindows, (windows) => {
            const next = new Map(windows);
            next.delete(id);
            return next;
          }),
          Ref.update(webhookFilteredLogWindows, (windows) => {
            const next = new Map(windows);
            next.delete(id);
            return next;
          }),
          Ref.update(webhookPermits, (permits) => {
            const next = new Map(permits);
            next.delete(id);
            return next;
          }),
        ],
        { discard: true },
      );

    const deleteTask: ScheduledTaskService["Service"]["delete"] = Effect.fn(
      "ScheduledTaskService.delete",
    )(function* (input) {
      const existing = yield* findTask(input.id);
      if (existing !== null) yield* assertMutation(input.id, existing);
      yield* deleteRow(input.id);
      yield* forgetWebhookTask(input.id);
      yield* notifyChanged;
      return { id: input.id };
    });

    const deleteForThread = Effect.fn("ScheduledTaskService.deleteForThread")(function* (
      threadId: ThreadId,
    ) {
      yield* assertOrdinary({ threadId }).pipe(
        Effect.mapError((cause) => taskError(cause.message, { cause })),
      );
      // Check the current binding in the transaction: an automation may have
      // been unbound or moved since thread deletion queued this cleanup.
      const removed = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`
            DELETE FROM scheduled_task_webhook_deliveries
            WHERE task_id IN (SELECT task_id FROM scheduled_tasks WHERE thread_id = ${threadId})
          `;
            return yield* sql<{ task_id: ScheduledTaskId }>`
            DELETE FROM scheduled_tasks WHERE thread_id = ${threadId} RETURNING task_id
          `;
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            taskError("Could not delete thread's schedule tasks.", { cause }),
          ),
        );
      yield* Effect.forEach(removed, ({ task_id }) => forgetWebhookTask(task_id), {
        discard: true,
      });
      if (removed.length > 0) yield* notifyChanged;
    });

    const moveThreadTasks: ScheduledTaskService["Service"]["moveThreadTasks"] = Effect.fn(
      "ScheduledTaskService.moveThreadTasks",
    )(function* (input) {
      if (input.threadIds.length === 0) return;
      const moved = yield* sql<{ task_id: ScheduledTaskId }>`
        UPDATE scheduled_tasks SET project_id = ${input.projectId}
        WHERE project_id != ${input.projectId} AND thread_id IN ${sql.in(input.threadIds)}
        RETURNING task_id
      `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not move the thread's schedule tasks.", { cause }),
        ),
      );
      if (moved.length > 0) yield* notifyChanged;
    });

    const runNow: ScheduledTaskService["Service"]["runNow"] = Effect.fn(
      "ScheduledTaskService.runNow",
    )(function* (input: ScheduledTaskRunNowInput) {
      const task = yield* loadTask(input.id);
      yield* assertMutation(input.id, task);
      if (task.schedule.type === "webhook") {
        return yield* taskError("Webhook tasks run when their URL receives a request.", {
          taskId: input.id,
        });
      }
      return yield* runTask(task, "manual", undefined, input.commandId).pipe(
        Effect.mapError((cause) =>
          isScheduledTaskError(cause)
            ? cause
            : taskError("Could not run schedule task.", { taskId: input.id, cause }),
        ),
      );
    });

    const rotateWebhookToken: ScheduledTaskService["Service"]["rotateWebhookToken"] = Effect.fn(
      "ScheduledTaskService.rotateWebhookToken",
    )(function* (input) {
      const task = yield* loadTask(input.id);
      yield* assertMutation(input.id, task);
      if (task.schedule.type !== "webhook") {
        return yield* taskError("Only webhook tasks have a URL token.", { taskId: input.id });
      }
      const token = yield* newWebhookToken;
      const now = yield* localNow;
      // Matching created_at keeps a rotation from landing on a task deleted
      // and recreated under the same id since it was loaded.
      const updated = yield* sql<{ task_id: string }>`
          UPDATE scheduled_tasks
          SET webhook_token = ${token}, updated_at = ${iso(now)}
          WHERE task_id = ${input.id} AND created_at = ${task.createdAt}
          RETURNING task_id
        `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not rotate webhook token.", { taskId: input.id, cause }),
        ),
      );
      if (updated.length === 0) {
        return yield* taskError("Schedule task was deleted or replaced.", { taskId: input.id });
      }
      yield* notifyChanged;
      return { task: yield* loadTask(input.id) };
    });

    const deliveryHeaders = (row: WebhookDeliveryRow): Readonly<Record<string, string>> =>
      Option.getOrElse(decodeHeadersJson(row.headers_json), () => ({}));
    const decodeDeliverySummary = (row: WebhookDeliveryRow) => ({
      id: ScheduledTaskWebhookDeliveryId.make(row.delivery_id),
      taskId: ScheduledTaskId.make(row.task_id),
      receivedAt: row.received_at,
      method: row.method,
      contentType: deliveryHeaders(row)["content-type"] ?? null,
      bodyBytes: row.body_bytes,
      outcome: row.outcome as ScheduledTaskWebhookDeliveryOutcome,
      signatureVerified: row.signature_verified === 1,
      pendingWindow: row.outcome === "accepted" && row.pending_window === 1,
      missingFields: Option.getOrElse(decodeMissingFieldsJson(row.missing_fields_json), () => []),
      error: row.error,
    });

    const listWebhookDeliveries: ScheduledTaskService["Service"]["listWebhookDeliveries"] = (
      input,
    ) =>
      sql<WebhookDeliveryRow>`
        SELECT d.*, EXISTS (SELECT 1 FROM scheduled_task_webhook_pending p
          WHERE p.delivery_id = d.delivery_id AND p.coalesce_key <> '' AND p.state IN ('pending', 'dispatching')) AS pending_window
        FROM scheduled_task_webhook_deliveries d WHERE task_id = ${input.id}
        ORDER BY received_at DESC, rowid DESC
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.map((rows) => ({
          deliveries: rows
            .filter(
              (row) => input.acceptAnyOutcome === true || LEGACY_DELIVERY_OUTCOMES.has(row.outcome),
            )
            .map(decodeDeliverySummary),
        })),
        Effect.mapError((cause) =>
          taskError("Could not list webhook deliveries.", { taskId: input.id, cause }),
        ),
      );

    const getWebhookDelivery: ScheduledTaskService["Service"]["getWebhookDelivery"] = Effect.fn(
      "ScheduledTaskService.getWebhookDelivery",
    )(function* (input) {
      const rows = yield* sql<WebhookDeliveryRow>`
          SELECT d.*, EXISTS (SELECT 1 FROM scheduled_task_webhook_pending p
            WHERE p.delivery_id = d.delivery_id AND p.coalesce_key <> '' AND p.state IN ('pending', 'dispatching')) AS pending_window
          FROM scheduled_task_webhook_deliveries d WHERE task_id = ${input.id} AND delivery_id = ${input.deliveryId}
        `.pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError((cause) =>
          taskError("Could not load webhook delivery.", { taskId: input.id, cause }),
        ),
      );
      const row = rows[0];
      if (
        row === undefined ||
        (input.acceptAnyOutcome !== true && !LEGACY_DELIVERY_OUTCOMES.has(row.outcome))
      ) {
        return yield* taskError("Webhook delivery not found.", { taskId: input.id });
      }
      return {
        delivery: {
          ...decodeDeliverySummary(row),
          query: row.query,
          headers: deliveryHeaders(row),
          body: row.body,
          bodyTruncated: row.body_truncated === 1,
          renderedPrompt: row.rendered_prompt,
        },
      };
    });

    const deliveryRequestBody = (request: WebhookTriggerRequest) => {
      const truncated = request.body.byteLength > WEBHOOK_DELIVERY_LOG_BODY_LIMIT;
      return {
        truncated,
        // Streaming decode drops a character the byte limit split, instead of ending in U+FFFD.
        body: truncated
          ? new TextDecoder().decode(request.body.subarray(0, WEBHOOK_DELIVERY_LOG_BODY_LIMIT), {
              stream: true,
            })
          : request.bodyText,
      };
    };
    const replaceDeliveryRequest = (deliveryId: string, request: WebhookTriggerRequest) => {
      const logged = deliveryRequestBody(request);
      return sql`UPDATE scheduled_task_webhook_deliveries SET
        method = ${request.method}, query = ${redactQuery(request.query)},
        headers_json = ${encodeHeadersJson(redactHeaders(request.headers))}, body = ${logged.body},
        body_bytes = ${request.body.byteLength}, body_truncated = ${logged.truncated ? 1 : 0}
        WHERE delivery_id = ${deliveryId}`.pipe(Effect.asVoid, Effect.mapError(dedupeError));
    };

    // Each suppression bucket retains its own rows, never real run history.
    const deliveryBucket = (outcome: string, error: string | undefined) =>
      outcome === "filtered"
        ? "filtered"
        : outcome === "duplicate" ||
            outcome === "coalesced" ||
            outcome === "rate_limited" ||
            error === PROMPT_TOO_LONG
          ? "dedupe"
          : "main";
    const pruneDeliveries = (
      taskId: string,
      retentionBucket: ReturnType<typeof deliveryBucket>,
    ) => {
      const rowBucket = sql.literal(`CASE WHEN outcome = 'filtered' THEN 'filtered'
        WHEN outcome IN ('duplicate', 'coalesced', 'rate_limited') OR error = 'The filled-in prompt is too long.' THEN 'dedupe'
        ELSE 'main' END`);
      return sql`
        DELETE FROM scheduled_task_webhook_deliveries
        WHERE task_id = ${taskId} AND ${rowBucket} = ${retentionBucket}
          AND delivery_id NOT IN (
            SELECT delivery_id FROM scheduled_task_webhook_deliveries
            WHERE task_id = ${taskId} AND ${rowBucket} = ${retentionBucket}
            ORDER BY received_at DESC, rowid DESC
            LIMIT ${retentionBucket === "main" ? WEBHOOK_DELIVERY_RETENTION : retentionBucket === "filtered" ? WEBHOOK_FILTERED_DELIVERY_RETENTION : WEBHOOK_DEDUPE_DELIVERY_RETENTION}
          )
      `;
    };

    const recordDelivery = (input: {
      readonly id: string;
      readonly taskId: ScheduledTaskId;
      readonly receivedAt: string;
      readonly request: WebhookTriggerRequest;
      readonly outcome: ScheduledTaskWebhookDeliveryOutcome;
      readonly signatureVerified: boolean;
      readonly missing: ReadonlyArray<string>;
      readonly renderedPrompt: string | null;
      readonly error?: string;
    }) => {
      const { truncated, body: loggedBody } = deliveryRequestBody(input.request);
      return sql
        .withTransaction(
          Effect.gen(function* () {
            // Require the task to exist so deletes cannot leave deliveries for a recreated task.
            yield* sql`
              INSERT INTO scheduled_task_webhook_deliveries (
                delivery_id, task_id, received_at, method, query, headers_json, body,
                body_bytes, body_truncated, outcome, signature_verified,
                missing_fields_json, rendered_prompt, error
              )
              SELECT
                ${input.id}, ${input.taskId}, ${input.receivedAt}, ${input.request.method},
                ${redactQuery(input.request.query)},
                ${encodeHeadersJson(redactHeaders(input.request.headers))},
                ${loggedBody},
                ${input.request.body.byteLength}, ${truncated ? 1 : 0}, ${input.outcome},
                ${input.signatureVerified ? 1 : 0}, ${encodeMissingFieldsJson(input.missing)},
                ${input.renderedPrompt === null ? null : loggedWebhookPrompt(input.renderedPrompt)},
                ${input.error ?? null}
              WHERE EXISTS (SELECT 1 FROM scheduled_tasks WHERE task_id = ${input.taskId})
              -- A held request retried after a rate limit reuses its relay
              -- delivery id; the newer attempt replaces the logged one.
              ON CONFLICT (delivery_id) DO UPDATE SET
                outcome = excluded.outcome,
                signature_verified = excluded.signature_verified,
                missing_fields_json = excluded.missing_fields_json,
                rendered_prompt = excluded.rendered_prompt,
                error = excluded.error
            `;
            yield* pruneDeliveries(input.taskId, deliveryBucket(input.outcome, input.error));
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            taskError("Could not record webhook delivery.", { taskId: input.taskId, cause }),
          ),
        );
    };

    const markDeliveryFailed = (deliveryId: string, message: string) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const [updated] = yield* sql<{ task_id: string }>`
              UPDATE scheduled_task_webhook_deliveries
              SET outcome = 'dispatch_failed', error = ${message}
              WHERE delivery_id = ${deliveryId}
              RETURNING task_id
            `;
            // An oversized prompt moves the row into the suppression bucket.
            if (updated !== undefined)
              yield* pruneDeliveries(updated.task_id, deliveryBucket("dispatch_failed", message));
          }),
        )
        .pipe(Effect.ignore);

    /** Sliding one-minute window for deliveries that can start work. */
    const takeRateSlot = (
      id: ScheduledTaskId,
      nowMs: number,
      rateWindows = webhookRateWindows,
      reservation = { at: nowMs },
    ) =>
      Ref.modify(
        rateWindows,
        (
          windows,
        ): readonly [
          "allowed" | "first_rejected" | "rejected",
          ReadonlyMap<ScheduledTaskId, RateWindow>,
        ] => {
          const current = windows.get(id);
          const recent = (current?.accepted ?? []).filter((entry) => nowMs - entry.at < 60_000);
          if (recent.length >= WEBHOOK_RATE_LIMIT_PER_MINUTE) {
            const first = current?.rejectedLogged !== true;
            return [
              first ? "first_rejected" : "rejected",
              new Map(windows).set(id, { accepted: recent, rejectedLogged: true }),
            ];
          }
          return [
            "allowed",
            new Map(windows).set(id, { accepted: [...recent, reservation], rejectedLogged: false }),
          ];
        },
      );

    const takeDedupeLogSlot = (id: ScheduledTaskId, nowMs: number) =>
      Ref.modify(webhookDedupeLogWindows, (windows) => {
        const recent = (windows.get(id) ?? []).filter((at) => nowMs - at < 60_000);
        return recent.length >= WEBHOOK_DEDUPE_LOG_PER_MINUTE
          ? ([false, windows] as const)
          : ([true, new Map(windows).set(id, [...recent, nowMs])] as const);
      });
    const releaseReplay = (deliveryId: string) =>
      releaseWebhookReplay(deliveryId).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.mapError(dedupeError),
      );
    /** Sliding one-minute window of filtered requests written to the delivery log. */
    const takeFilteredLogSlot = (id: ScheduledTaskId, nowMs: number) =>
      Ref.modify(
        webhookFilteredLogWindows,
        (windows): readonly [boolean, ReadonlyMap<ScheduledTaskId, ReadonlyArray<number>>] => {
          const recent = (windows.get(id) ?? []).filter((at) => nowMs - at < 60_000);
          return recent.length >= WEBHOOK_FILTERED_LOG_PER_MINUTE
            ? [false, windows]
            : [true, new Map(windows).set(id, [...recent, nowMs])];
        },
      );

    const webhookPermit = Effect.fn("ScheduledTaskService.webhookPermit")(function* (
      id: ScheduledTaskId,
    ) {
      const existing = (yield* Ref.get(webhookPermits)).get(id);
      if (existing !== undefined) return existing;
      const created = yield* Semaphore.make(1);
      return yield* Ref.modify(webhookPermits, (permits) => {
        const raced = permits.get(id);
        return raced === undefined
          ? [created, new Map(permits).set(id, created)]
          : [raced, permits];
      });
    });

    const retainedAssistantDelivery = Effect.fn("ScheduledTaskService.retainedAssistantDelivery")(
      function* (deliveryId: string) {
        if (Option.isNone(routineRepository)) return null;
        const row = (yield* sql<{
          task_id: ScheduledTaskId;
        }>`SELECT task_id FROM t3_workflow_v2_assistant_routine_fires WHERE trigger_kind='webhook' AND trigger_identity=${deliveryId} LIMIT 1`)[0];
        return row === undefined
          ? null
          : yield* routineRepository.value.recoverTask(row.task_id, {
              trigger: "webhook",
              triggerIdentity: deliveryId,
            });
      },
      Effect.mapError(dedupeError),
    );

    const releaseFailedDelivery = Effect.fn("ScheduledTaskService.releaseFailedDelivery")(
      function* (deliveryId: string) {
        // A retained fire may already own an accepted V2 command even when its callback was lost.
        // Uncertain retained fires also keep their replay identity until explicitly reconciled.
        if ((yield* retainedAssistantDelivery(deliveryId)) !== null) return;
        yield* releaseReplay(deliveryId);
      },
      (effect) => sql.withTransaction(effect).pipe(Effect.mapError(dedupeError)),
    );

    const runWebhookDelivery = Effect.fn("ScheduledTaskService.runWebhookDelivery")(function* (
      task: ScheduledTask,
      deliveryId: string,
      prompt: string,
    ) {
      const runOutcome = (outcome: "started" | "skipped" | "failed") =>
        Effect.all([
          Effect.annotateCurrentSpan({ "scheduled_task.webhook.run_outcome": outcome }),
          Metrics.increment(Metrics.webhookRunsTotal, { outcome }),
        ]);
      const dispatched = yield* Ref.make(false);
      return yield* runTask(task, "webhook", { deliveryId, prompt, dispatched }).pipe(
        Effect.flatMap(({ dispatchFailed }) =>
          Effect.gen(function* () {
            const accepted =
              (yield* retainedAssistantDelivery(deliveryId))?.receiptStatus === "accepted";
            if (accepted) yield* Ref.set(dispatched, true);
            if (dispatchFailed && !accepted) {
              yield* runOutcome("failed");
              yield* markDeliveryFailed(deliveryId, "The run failed to start.");
              yield* releaseFailedDelivery(deliveryId);
            } else yield* runOutcome("started");
          }),
        ),
        Effect.catchTags({
          WebhookDeliverySkipped: (skipped) =>
            runOutcome("skipped").pipe(
              Effect.andThen(markDeliveryFailed(deliveryId, skipped.reason)),
              Effect.andThen(releaseFailedDelivery(deliveryId)),
            ),
        }),
        Effect.as(true),
        // Dispatch success owns the replay key even if later bookkeeping fails.
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            const retained = yield* retainedAssistantDelivery(deliveryId);
            const started = (yield* Ref.get(dispatched)) || retained?.receiptStatus === "accepted";
            yield* Effect.logWarning("Webhook dispatch failed", { taskId: task.id, cause });
            yield* runOutcome(started ? "started" : "failed");
            yield* markDeliveryFailed(
              deliveryId,
              started
                ? "The run started, but completion could not be recorded."
                : "The run failed to start.",
            );
            if (!started) {
              yield* sql
                .withTransaction(
                  Effect.gen(function* () {
                    const counted =
                      yield* sql`UPDATE scheduled_task_webhook_pending SET state = 'failed'
                WHERE delivery_id = ${deliveryId} AND state = 'running' RETURNING delivery_id`;
                    if (counted.length > 0)
                      yield* sql`UPDATE scheduled_tasks SET run_count = run_count + 1
                WHERE task_id = ${task.id} AND created_at = ${task.createdAt}`;
                  }),
                )
                .pipe(Effect.mapError(dedupeError));
              yield* releaseFailedDelivery(deliveryId);
            }
            // Retained deliveries retry the same command id to finish bookkeeping.
            return !started;
          }),
        ),
      );
    });

    const finishPendingWebhook = Effect.fn("ScheduledTaskService.finishPendingWebhook")(function* (
      task: ScheduledTask,
      deliveryId: string,
      prompt: string,
    ) {
      if (!(yield* runWebhookDelivery(task, deliveryId, prompt))) return false;
      yield* sql`DELETE FROM scheduled_task_webhook_pending WHERE delivery_id = ${deliveryId}`;
      return true;
    });

    // Delivery attributes belong to the enclosing triggerWebhook span.
    const observeDelivery = Effect.fnUntraced(function* (
      request: WebhookTriggerRequest,
      outcome: WebhookDeliveryOutcome,
      receivedAt: DateTime.DateTime | undefined,
      now: DateTime.DateTime | undefined,
    ) {
      const source = request.relayDeliveryId === undefined ? "direct" : "relay";
      yield* Effect.annotateCurrentSpan({
        "scheduled_task.webhook.outcome": outcome,
        "scheduled_task.webhook.source": source,
      });
      yield* Metrics.increment(Metrics.webhookDeliveriesTotal, { outcome, source });
      if (request.receivedAt !== undefined && receivedAt !== undefined && now !== undefined) {
        const heldMs = Math.max(
          0,
          DateTime.toEpochMillis(now) - DateTime.toEpochMillis(receivedAt),
        );
        yield* Effect.annotateCurrentSpan({ "scheduled_task.webhook.held_ms": heldMs });
        yield* Metric.update(Metrics.webhookHeldDelay, Duration.millis(heldMs));
      }
    });

    const readLegacyHostedDelivery = Effect.fn("ScheduledTaskService.readLegacyHostedDelivery")(
      function* (relayId: string) {
        const deliveryId = ScheduledTaskWebhookDeliveryId.make(`delivery:relay:${relayId}`);
        const [claim] = yield* sql<{
          task_id: string;
          outcome: string | null;
          prompt_rejected: number | null;
          work_delivery_id: string | null;
        }>`
          SELECT claim.task_id, log.outcome,
            (log.outcome = 'dispatch_failed' AND log.error = ${PROMPT_TOO_LONG}
              AND log.rendered_prompt IS NOT NULL) AS prompt_rejected, (
            SELECT pending.delivery_id FROM scheduled_task_webhook_pending AS pending
            WHERE pending.task_id = claim.task_id AND pending.state <> 'failed' AND (
              pending.delivery_id = ${deliveryId} OR EXISTS (
                SELECT 1 FROM json_each(CASE WHEN json_valid(pending.delivery_ids_json) THEN pending.delivery_ids_json ELSE '[]' END)
                WHERE value = ${deliveryId}
              )
            )
            LIMIT 1
          ) AS work_delivery_id
          FROM (
            SELECT task_id FROM scheduled_task_webhook_relay_deliveries
            WHERE relay_delivery_id = ${relayId}
            UNION ALL
            SELECT task_id FROM scheduled_task_webhook_deliveries
            WHERE delivery_id = ${deliveryId} AND NOT EXISTS (
              SELECT 1 FROM scheduled_task_webhook_relay_deliveries
              WHERE relay_delivery_id = ${relayId}
            )
          ) AS claim
          LEFT JOIN scheduled_task_webhook_deliveries AS log
            ON log.delivery_id = ${deliveryId} AND log.task_id = claim.task_id
        `;
        if (claim === undefined || claim.outcome === "rate_limited") return undefined;
        const owner = claim.work_delivery_id;
        const committed =
          owner === null &&
          (claim.outcome === null ||
            claim.outcome === "accepted" ||
            claim.outcome === "dispatch_failed") &&
          (yield* hasCommittedWebhookDelivery(claim.task_id, deliveryId));
        let outcome = claim.outcome;
        if (owner !== null) outcome = owner === deliveryId ? "accepted" : "coalesced";
        else if (committed) outcome = "accepted";
        else if (outcome === "dispatch_failed")
          outcome = claim.prompt_rejected === 1 ? "prompt_too_long" : null;
        else if (outcome === "accepted" || outcome === "coalesced") outcome = null;
        let result: WebhookTriggerResult;
        switch (outcome) {
          case "accepted":
          case "coalesced":
          case "duplicate":
          case "filtered":
          case "prompt_too_long":
            result = { _tag: "accepted", deliveryId, outcome };
            break;
          case "disabled":
          case "rejected_signature":
          case "expired":
            result = { _tag: outcome };
            break;
          case "rate_limited":
            result = { _tag: "rate_limited", outcome };
            break;
          default:
            result = { _tag: "not_found" };
        }
        return {
          hookId: claim.task_id,
          result,
          workDeliveryId: owner ?? (committed ? deliveryId : null),
        };
      },
    );

    const triggerRelayWebhook = Effect.fn("ScheduledTaskService.triggerRelayWebhook")(function* (
      request: WebhookTriggerRequest,
      issuer: string,
      relayId: string,
    ) {
      yield* enableRelayWriter();
      const hostedSource = (request.relaySource ?? "hosted") === "hosted";
      const retiredHostedHooks = hostedSource
        ? Option.getOrNull(yield* readHostedHookRetirement)
        : null;
      const relayIdentity = `${request.relaySource ?? "hosted"}:${issuer}`;
      const deliveryId = ScheduledTaskWebhookDeliveryId.make(
        `delivery:relay:${yield* sha256Hex(canonicalProjectWorkPayload([relayIdentity, relayId]))}`,
      );
      const relay = { deliveryId, workDeliveryId: null as string | null, immediate: false };
      const result = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const now = DateTime.toEpochMillis(yield* localNow);
            const [receipt] = yield* sql<{
              hook_id: string;
              result_json: string;
              expires_at: number;
            }>`
            SELECT hook_id, result_json, expires_at FROM scheduled_task_webhook_relay_receipts
            WHERE relay_issuer = ${relayIdentity} AND relay_delivery_id = ${relayId}
          `;
            const rejectAccess = observeDelivery(request, "not_found", undefined, undefined).pipe(
              Effect.as({ _tag: "not_found" as const }),
            );
            if (receipt !== undefined && receipt.expires_at > now) {
              if (receipt.hook_id !== request.hookId) return yield* rejectAccess;
              const original = yield* decodeRelayReceipt(receipt.result_json);
              yield* observeDelivery(
                request,
                original._tag === "accepted" ? original.outcome : original._tag,
                undefined,
                undefined,
              );
              return original;
            }
            const legacy =
              request.relaySource === "hosted"
                ? yield* readLegacyHostedDelivery(relayId)
                : undefined;
            if (legacy !== undefined) {
              if (legacy.hookId !== request.hookId) return yield* rejectAccess;
              yield* observeDelivery(
                request,
                legacy.result._tag === "accepted" ? legacy.result.outcome : legacy.result._tag,
                undefined,
                undefined,
              );
              relay.workDeliveryId = legacy.workDeliveryId;
            }
            // Retired Connect intake only finishes holds its relay accepted before the cutover.
            if (
              legacy === undefined &&
              retiredHostedHooks !== null &&
              !acceptedBeforeCutover(request, retiredHostedHooks)
            ) {
              return yield* observeDelivery(request, "hosted_retired", undefined, undefined).pipe(
                Effect.as({ _tag: "hosted_retired" as const }),
              );
            }
            const result =
              legacy?.result ??
              (request.relayAdmissionCheck !== undefined && !(yield* request.relayAdmissionCheck)
                ? yield* rejectAccess
                : yield* triggerWebhookUnobserved(request, relay));
            if (result._tag === "rate_limited" || result._tag === "hosted_retired") return result;
            const receivedAt =
              request.receivedAt === undefined
                ? now
                : DateTime.make(request.receivedAt).pipe(
                    Option.map(DateTime.toEpochMillis),
                    Option.getOrElse(() => now),
                  );
            const expiresAt = Math.min(now, receivedAt) + RELAY_RECEIPT_TTL;
            yield* sql`DELETE FROM scheduled_task_webhook_relay_receipts WHERE rowid IN (
              SELECT rowid FROM scheduled_task_webhook_relay_receipts
              WHERE expires_at <= ${now} ORDER BY expires_at LIMIT ${RELAY_RECEIPT_PRUNE_BATCH}
            )`;
            if (expiresAt > now) {
              if (receipt !== undefined)
                yield* sql`DELETE FROM scheduled_task_webhook_relay_receipts
                  WHERE relay_issuer = ${relayIdentity} AND relay_delivery_id = ${relayId}`;
              yield* sql`INSERT INTO scheduled_task_webhook_relay_receipts
                (relay_issuer, relay_delivery_id, hook_id, expires_at, result_json, work_delivery_id)
                VALUES (${relayIdentity}, ${relayId}, ${request.hookId}, ${expiresAt}, ${yield* encodeRelayReceipt(result)}, ${relay.workDeliveryId})`;
            }
            return result;
          }),
        )
        .pipe(
          Effect.mapError((cause) => (isScheduledTaskError(cause) ? cause : dedupeError(cause))),
        );
      if (relay.immediate) {
        yield* pendingWebhooks.invalidate;
        yield* dispatchPending().pipe(
          Effect.catch((cause) => Effect.logWarning("Pending webhook dispatch failed", { cause })),
        );
      }
      return result;
    });

    // Once retired, a leftover tunnel's hosted request no longer verifies and arrives as direct.
    const triggerDirectWebhook = Effect.fnUntraced(function* (request: WebhookTriggerRequest) {
      if (carriesHostedRelayHeaders(request) && Option.isSome(yield* readHostedHookRetirement)) {
        return yield* observeDelivery(request, "hosted_retired", undefined, undefined).pipe(
          Effect.as({ _tag: "hosted_retired" as const }),
        );
      }
      return yield* triggerWebhookUnobserved(request);
    });

    const triggerWebhook: ScheduledTaskService["Service"]["triggerWebhook"] = (request) =>
      (request.relayDeliveryId === undefined &&
      request.relayIssuer === undefined &&
      request.relaySource === undefined &&
      request.relayAdmissionCheck === undefined
        ? triggerDirectWebhook(request)
        : !request.relayDeliveryId || !request.relayIssuer
          ? observeDelivery(request, "not_found", undefined, undefined).pipe(
              Effect.as({ _tag: "not_found" as const }),
            )
          : triggerRelayWebhook(request, request.relayIssuer, request.relayDeliveryId)
      ).pipe(
        // Accepted deliveries may have queued a coalescing window.
        Effect.ensuring(pendingWebhooks.invalidate),
        Effect.tapError(() => observeDelivery(request, "error", undefined, undefined)),
        Metrics.withMetrics({ timer: Metrics.webhookDeliveryDuration }),
        Effect.withSpan("ScheduledTaskService.triggerWebhook", {
          attributes: {
            "scheduled_task.webhook.method": request.method,
            "scheduled_task.webhook.body_bytes": request.body.byteLength,
            "scheduled_task.webhook.source":
              request.relayDeliveryId === undefined ? "direct" : "relay",
          },
        }),
      );

    // triggerWebhook owns the operation span and its task-id annotation.
    const triggerWebhookUnobserved = Effect.fnUntraced(function* (
      request: WebhookTriggerRequest,
      relay?: {
        readonly deliveryId: ScheduledTaskWebhookDeliveryId;
        workDeliveryId: string | null;
        immediate: boolean;
      },
    ) {
      // Refused before any lookup or log, so a blocked hook neither runs nor records a delivery.
      if (webhookPolicyBlock !== undefined) {
        return yield* observeDelivery(request, "blocked_by_policy", undefined, undefined).pipe(
          Effect.as({ _tag: "blocked_by_policy" as const }),
        );
      }
      const taskId = decodeTaskId(request.hookId);
      const notFound = observeDelivery(request, "not_found", undefined, undefined).pipe(
        Effect.as({ _tag: "not_found" as const }),
      );
      if (Option.isNone(taskId)) return yield* notFound;
      const rows = yield* getRows(taskId.value).pipe(
        Effect.mapError((cause) =>
          taskError("Could not load schedule task.", { taskId: taskId.value, cause }),
        ),
      );
      const row = rows[0];
      // A wrong token is indistinguishable from an unknown hook, so the URL
      // does not reveal which hooks exist.
      if (
        row === undefined ||
        row.webhook_token === null ||
        !(yield* constantTimeEquals(request.token, row.webhook_token).pipe(
          Effect.provideService(Digest.Digest, digest),
        ))
      ) {
        return yield* notFound;
      }
      const task = yield* decodeRow(row);
      yield* Effect.annotateCurrentSpan({ "scheduled_task.id": task.id });
      const schedule = task.schedule;
      if (
        schedule.type !== "webhook" ||
        (request.relaySource === "self-hosted" && schedule.relayEnabled !== true)
      )
        return yield* notFound;

      const now = yield* localNow;
      // Anyone can reach the tunnel directly and set the relay's header, so
      // a receive time is never later than now: a future one would pin the
      // delivery in the log and slip past the task's max age.
      const receivedAt =
        request.receivedAt === undefined
          ? now
          : DateTime.min(
              Option.getOrElse(DateTime.make(request.receivedAt), () => now),
              now,
            );
      const observe = (outcome: WebhookDeliveryOutcome) =>
        observeDelivery(request, outcome, receivedAt, now);
      const deliveryId =
        relay?.deliveryId ??
        ScheduledTaskWebhookDeliveryId.make(
          `delivery:${yield* random
            .uuidV4()
            .pipe(
              Effect.mapError((cause) => taskError("Could not generate delivery id.", { cause })),
            )}`,
        );
      return yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const log = (
            outcome: ScheduledTaskWebhookDeliveryOutcome,
            details: {
              readonly signatureVerified?: boolean;
              readonly missing?: ReadonlyArray<string>;
              readonly renderedPrompt?: string;
              readonly error?: string;
            } = {},
          ) =>
            recordDelivery({
              id: deliveryId,
              taskId: task.id,
              receivedAt: iso(receivedAt),
              request,
              outcome,
              signatureVerified: details.signatureVerified ?? false,
              missing: details.missing ?? [],
              renderedPrompt: details.renderedPrompt ?? null,
              ...(details.error === undefined ? {} : { error: details.error }),
            });

          // Reject floods before signature work or rejection-log writes; valid
          // deliveries give this reservation back once validation succeeds.
          const rejectionReservation = { at: DateTime.toEpochMillis(now) };
          const rejectionSlot = yield* takeRateSlot(
            task.id,
            DateTime.toEpochMillis(now),
            webhookRejectedRateWindows,
            rejectionReservation,
          );
          if (rejectionSlot !== "allowed") {
            if (rejectionSlot === "first_rejected") yield* log("rate_limited");
            yield* observe("rate_limited");
            return { _tag: "rate_limited", outcome: "rate_limited" } as const;
          }
          if (!task.enabled) {
            yield* log("disabled");
            yield* observe("disabled");
            return { _tag: "disabled" as const };
          }
          const signature = schedule.signature;
          if (signature !== null) {
            const verified =
              row.webhook_secret !== null &&
              (yield* verifyWebhookSignature({
                signature,
                secret: row.webhook_secret,
                headers: request.headers,
                body: request.body,
              }).pipe(Effect.provideService(Mac.Mac, mac)));
            if (!verified) {
              yield* log("rejected_signature");
              yield* observe("rejected_signature");
              return { _tag: "rejected_signature" as const };
            }
          }
          const maxAgeMinutes = schedule.maxDeliveryAgeMinutes ?? null;
          if (
            DateTime.toEpochMillis(now) - DateTime.toEpochMillis(receivedAt) >
            Math.min(
              maxAgeMinutes === null ? Infinity : maxAgeMinutes * 60_000,
              relay === undefined ? Infinity : RELAY_DELIVERY_MAX_AGE,
            )
          ) {
            yield* log("expired", { signatureVerified: signature !== null });
            yield* observe("expired");
            return { _tag: "expired" as const };
          }

          const refundRejectionSlot = Ref.update(webhookRejectedRateWindows, (windows) => {
            const current = windows.get(task.id);
            if (current === undefined) return windows;
            return new Map(windows).set(task.id, {
              ...current,
              accepted: current.accepted.filter((entry) => entry !== rejectionReservation),
            });
          });

          const failedFilter = findFailedWebhookFilter(schedule.filters ?? [], request);
          if (failedFilter !== null) {
            if (yield* takeFilteredLogSlot(task.id, DateTime.toEpochMillis(now))) {
              yield* log("filtered", {
                signatureVerified: signature !== null,
                error: describeFailedWebhookFilter(failedFilter),
              });
            }
            yield* refundRejectionSlot;
            yield* observe("filtered");
            return {
              _tag: "accepted" as const,
              deliveryId,
              outcome: "filtered" as const,
            };
          }

          const renderPrompt = Effect.gen(function* () {
            const frameId = yield* random.randomBytes(6).pipe(
              Effect.map((bytes) => Buffer.from(bytes).toString("hex")),
              Effect.mapError((cause) => taskError("Could not generate frame id.", { cause })),
            );
            return renderWebhookPrompt(task.prompt, request, frameId);
          });
          const rejectLongPrompt = Effect.fn("ScheduledTaskService.rejectLongWebhookPrompt")(
            function* (rendered: ReturnType<typeof renderWebhookPrompt>) {
              yield* log("dispatch_failed", {
                signatureVerified: signature !== null,
                missing: rendered.missing,
                renderedPrompt: rendered.prompt,
                error: PROMPT_TOO_LONG,
              });
              yield* observe("prompt_too_long");
              return { _tag: "accepted", deliveryId, outcome: "prompt_too_long" } as const;
            },
          );
          const replyDuplicate = Effect.gen(function* () {
            if (relay !== undefined) {
              const template = schedule.dedupe?.replayKey;
              if (template === undefined) return yield* notFound;
              const key = renderWebhookPrompt(template, request, "", true).prompt;
              const [owner] = yield* sql<{ delivery_id: string; has_pending: number }>`
                SELECT replay.delivery_id, EXISTS (
                  SELECT 1 FROM scheduled_task_webhook_pending AS pending
                  WHERE pending.delivery_id = replay.delivery_id AND pending.state <> 'failed'
                ) AS has_pending
                FROM scheduled_task_webhook_replay_keys AS replay
                WHERE replay.task_id = ${task.id} AND replay.replay_key = ${yield* sha256Hex(key)}
              `.pipe(Effect.mapError(dedupeError));
              // Pre-upgrade immediate deliveries could leave only a replay key after a crash.
              if (
                owner === undefined ||
                (owner.has_pending !== 1 &&
                  !(yield* hasCommittedWebhookDelivery(task.id, owner.delivery_id)))
              )
                return yield* notFound;
              relay.workDeliveryId = owner.delivery_id;
            }
            yield* observe("duplicate");
            return { _tag: "accepted", deliveryId, outcome: "duplicate" } as const;
          });
          const replayTemplate = schedule.dedupe?.replayKey;
          if (relay !== undefined && replayTemplate !== undefined) {
            const renderedKey = renderWebhookPrompt(replayTemplate, request, "", true);
            if (renderedKey.missing.length === 0 && renderedKey.prompt !== "") {
              const existing = yield* sql`SELECT 1 FROM scheduled_task_webhook_replay_keys
                WHERE task_id = ${task.id} AND replay_key = ${yield* sha256Hex(renderedKey.prompt)}
                  AND expires_at > ${DateTime.toEpochMillis(now)}`.pipe(
                Effect.mapError(dedupeError),
              );
              if (existing.length > 0) {
                yield* refundRejectionSlot;
                return yield* replyDuplicate;
              }
            }
          }
          const relayRendered = relay === undefined ? undefined : yield* renderPrompt;
          if (
            relayRendered &&
            relayRendered.prompt.trim().length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS
          ) {
            yield* refundRejectionSlot;
            return yield* rejectLongPrompt(relayRendered);
          }

          const runWindow = (yield* Ref.get(webhookRateWindows)).get(task.id);
          if (
            schedule.dedupe === undefined &&
            (runWindow?.accepted.filter((entry) => DateTime.toEpochMillis(now) - entry.at < 60_000)
              .length ?? 0) >= WEBHOOK_RATE_LIMIT_PER_MINUTE
          ) {
            if ((yield* takeRateSlot(task.id, DateTime.toEpochMillis(now))) === "first_rejected")
              yield* log("rate_limited");
            yield* observe("rate_limited");
            return { _tag: "rate_limited", outcome: "rate_limited" } as const;
          }
          const reserve = takeRateSlot(task.id, DateTime.toEpochMillis(now)).pipe(
            Effect.flatMap((slot) => (slot === "allowed" ? Effect.void : Effect.fail(slot))),
          );
          const checkCapacity = Effect.gen(function* () {
            const [row] = yield* sql<{
              count: number;
            }>`SELECT COUNT(*) AS count FROM scheduled_task_webhook_pending
              WHERE task_id = ${task.id} AND state IN ('pending', 'dispatching', 'running')`;
            if ((row?.count ?? 0) >= WEBHOOK_MAX_QUEUED_PER_TASK)
              return yield* Effect.fail("queue_full" as const);
          }).pipe(
            Effect.mapError((cause) => (cause === "queue_full" ? cause : dedupeError(cause))),
          );
          const admit = <A, E>(effect: Effect.Effect<A, E>) =>
            sql.withTransaction(effect).pipe(
              Effect.catch((cause) =>
                cause === "first_rejected" || cause === "rejected" || cause === "queue_full"
                  ? Effect.succeed({
                      outcome:
                        cause === "queue_full"
                          ? ("queue_full" as const)
                          : ("rate_limited" as const),
                      log: cause === "first_rejected",
                    })
                  : Effect.fail(isScheduledTaskError(cause) ? cause : dedupeError(cause)),
              ),
            );
          const deduped =
            schedule.dedupe === undefined
              ? "run"
              : yield* admit(
                  Effect.gen(function* () {
                    const outcome = yield* acceptWebhookDedupe(
                      task,
                      request,
                      deliveryId,
                      DateTime.toEpochMillis(now),
                      reserve,
                      takeDedupeLogSlot(task.id, DateTime.toEpochMillis(now)),
                      checkCapacity,
                      (ownerId) => {
                        if (relay !== undefined) relay.workDeliveryId = ownerId;
                        return replaceDeliveryRequest(ownerId, request);
                      },
                    ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
                    if (
                      outcome === "pending" ||
                      outcome === "coalesced" ||
                      (outcome === "duplicate" &&
                        (yield* takeDedupeLogSlot(task.id, DateTime.toEpochMillis(now))))
                    )
                      yield* log(outcome === "pending" ? "accepted" : outcome, {
                        signatureVerified: signature !== null,
                      });
                    return outcome;
                  }),
                );
          if (typeof deduped !== "string") {
            yield* refundRejectionSlot;
            if (deduped.log) yield* log("rate_limited");
            yield* observe(deduped.outcome);
            return { _tag: "rate_limited", outcome: deduped.outcome } as const;
          }
          if (deduped !== "run") {
            if (deduped !== "coalesced" && deduped !== "coalesced_unlogged")
              yield* refundRejectionSlot;
            if (deduped === "duplicate") return yield* replyDuplicate;
            const outcome =
              deduped === "pending"
                ? "accepted"
                : deduped === "coalesced_unlogged"
                  ? "coalesced"
                  : deduped;
            yield* observe(outcome);
            if (deduped === "pending" && relay !== undefined) relay.workDeliveryId = deliveryId;
            return { _tag: "accepted", deliveryId, outcome } as const;
          }
          const rendered = relayRendered ?? (yield* renderPrompt);
          // Providers trim the prompt before checking the limit.
          if (rendered.prompt.trim().length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS)
            return yield* rejectLongPrompt(rendered);
          yield* refundRejectionSlot;
          const admitted = yield* admit(
            Effect.gen(function* () {
              const outcome = yield* acceptImmediateWebhookDedupe(
                task,
                request,
                deliveryId,
                DateTime.toEpochMillis(now),
                checkCapacity.pipe(Effect.andThen(reserve)),
              ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
              if (outcome === "duplicate") {
                if (yield* takeDedupeLogSlot(task.id, DateTime.toEpochMillis(now)))
                  yield* log("duplicate", { signatureVerified: signature !== null });
              } else {
                yield* log("accepted", {
                  signatureVerified: signature !== null,
                  missing: rendered.missing,
                  renderedPrompt: rendered.prompt,
                });
                yield* sql`INSERT INTO scheduled_task_webhook_pending
                  (delivery_id, task_id, coalesce_key, due_at, state, task_json, request_json, delivery_ids_json, rendered_prompt)
                  VALUES (${deliveryId}, ${task.id}, '', ${DateTime.toEpochMillis(now)}, 'dispatching',
                    ${yield* encodePendingTask(task)}, '{}', json_array(${deliveryId}), ${rendered.prompt})`;
                if (relay !== undefined) {
                  relay.workDeliveryId = deliveryId;
                  relay.immediate = true;
                }
              }
              return outcome;
            }),
          );
          if (typeof admitted !== "string") {
            if (admitted.log) yield* log("rate_limited");
            yield* observe(admitted.outcome);
            return {
              _tag: "rate_limited",
              outcome: admitted.outcome,
            } as const;
          }
          if (admitted === "duplicate") return yield* replyDuplicate;
          yield* observe("accepted");
          if (relay !== undefined)
            return { _tag: "accepted", deliveryId, outcome: "accepted" } as const;
          const permit = yield* webhookPermit(task.id);
          yield* Effect.gen(function* () {
            const pending = yield* sql`SELECT 1 FROM scheduled_task_webhook_pending
              WHERE delivery_id = ${deliveryId} AND state = 'dispatching'`.pipe(
              NodeSqliteClient.readOnly,
            );
            if (pending.length > 0) yield* finishPendingWebhook(task, deliveryId, rendered.prompt);
          }).pipe(
            permit.withPermits(1),
            Effect.catch((cause) =>
              Effect.logWarning("Pending webhook dispatch failed", { cause }),
            ),
            // A relay-delivered webhook is traced to the relay; the run it starts is local work
            // whose spans carry workspace paths.
            withLocalTracing,
            Effect.forkIn(serviceScope),
          );
          return { _tag: "accepted" as const, deliveryId, outcome: "accepted" as const };
        }),
      );
    });

    const dispatchPending = Effect.fn("ScheduledTaskService.dispatchPendingWebhooks", {
      attributes: routineSpan,
    })(function* () {
      const now = DateTime.toEpochMillis(yield* localNow);
      if (yield* pendingWebhooks.isIdle(now)) return;
      const readVersion = yield* pendingWebhooks.version;
      yield* sql`UPDATE scheduled_task_webhook_pending SET state = 'dispatching' WHERE state = 'pending' AND due_at <= ${now}`;
      const tasks = yield* sql<{ task_id: ScheduledTaskId }>`
        SELECT DISTINCT task_id FROM scheduled_task_webhook_pending WHERE state IN ('dispatching', 'running', 'completed', 'failed')
      `.pipe(NodeSqliteClient.readOnly);
      // Workers can leave rows behind to retry, so keep polling while any are claimed.
      if (tasks.length === 0) {
        const [next] = yield* sql<{ due_at: number | null }>`
          SELECT MIN(due_at) AS due_at FROM scheduled_task_webhook_pending WHERE state = 'pending'
        `.pipe(NodeSqliteClient.readOnly);
        yield* pendingWebhooks.record(readVersion, next?.due_at ?? Infinity, now);
      }
      yield* Effect.forEach(
        tasks,
        ({ task_id: taskId }) => {
          // One worker per task waits on its permit, then drains persisted rows in order.
          // Other tasks remain independent and ticks never reload an active task's payloads.
          const dispatch = Effect.gen(function* () {
            while (true) {
              const [entry] = yield* sql<{
                delivery_id: string;
                task_json: string;
                request_json: string;
                rendered_prompt: string | null;
                state: string;
              }>`
              SELECT delivery_id, task_json, request_json, rendered_prompt, state FROM scheduled_task_webhook_pending
              WHERE task_id = ${taskId} AND state IN ('dispatching', 'running', 'completed', 'failed') ORDER BY due_at, rowid LIMIT 1
            `.pipe(NodeSqliteClient.readOnly);
              if (entry === undefined) return;
              const remove = sql`DELETE FROM scheduled_task_webhook_pending WHERE delivery_id = ${entry.delivery_id}`;
              if (entry.state === "completed" || entry.state === "failed") {
                if (entry.state === "failed") {
                  yield* markDeliveryFailed(entry.delivery_id, "The run failed to start.");
                  yield* releaseFailedDelivery(entry.delivery_id);
                }
                yield* remove;
                continue;
              }
              if (entry.rendered_prompt !== null) {
                const task = yield* decodePendingTask(entry.task_json);
                if (!(yield* finishPendingWebhook(task, entry.delivery_id, entry.rendered_prompt)))
                  return;
                continue;
              }
              const prepared = yield* Effect.gen(function* () {
                // A running row was already sent, so recovery keeps the prompt it was sent with.
                const current = entry.state === "dispatching" ? yield* findTask(taskId) : null;
                const snapshot = yield* decodePendingTask(entry.task_json);
                // The snapshot keeps the identity runTask checks; the prompt is the one saved now.
                const task =
                  current?.createdAt === snapshot.createdAt && current.prompt !== snapshot.prompt
                    ? { ...snapshot, prompt: current.prompt }
                    : snapshot;
                const request = yield* decodePendingRequest(entry.request_json);
                const frameId = Buffer.from(yield* random.randomBytes(6)).toString("hex");
                return {
                  task,
                  taskJson: task === snapshot ? null : yield* encodePendingTask(task),
                  rendered: renderWebhookPrompt(task.prompt, request, frameId),
                };
              }).pipe(Effect.exit);
              if (Exit.isFailure(prepared)) {
                if (Cause.hasInterruptsOnly(prepared.cause))
                  return yield* Effect.failCause(prepared.cause);
                yield* markDeliveryFailed(
                  entry.delivery_id,
                  "The pending webhook payload could not be prepared.",
                );
                yield* releaseFailedDelivery(entry.delivery_id);
                yield* remove;
                continue;
              }
              const { task, taskJson, rendered } = prepared.value;
              if (rendered.prompt.trim().length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
                yield* markDeliveryFailed(entry.delivery_id, PROMPT_TOO_LONG);
                yield* releaseFailedDelivery(entry.delivery_id);
              } else {
                yield* sql`UPDATE scheduled_task_webhook_pending
                  SET task_json = COALESCE(${taskJson}, task_json), rendered_prompt = ${rendered.prompt}
                  WHERE delivery_id = ${entry.delivery_id}`;
                yield* sql`UPDATE scheduled_task_webhook_deliveries SET outcome = 'accepted', error = NULL, rendered_prompt = ${loggedWebhookPrompt(rendered.prompt)}, missing_fields_json = ${encodeMissingFieldsJson(rendered.missing)} WHERE delivery_id = ${entry.delivery_id}`;
                if (!(yield* finishPendingWebhook(task, entry.delivery_id, rendered.prompt)))
                  return;
                continue;
              }
              yield* remove;
            }
          });
          // The worker owns its reservation, so an interrupt anywhere still releases it.
          return Effect.acquireUseRelease(
            Ref.modify(pendingInFlight, (active) =>
              active.has(taskId)
                ? ([false, active] as const)
                : ([true, new Set(active).add(taskId)] as const),
            ),
            (reserved) =>
              reserved
                ? webhookPermit(taskId).pipe(
                    Effect.flatMap((permit) => dispatch.pipe(permit.withPermits(1))),
                    Effect.catch((cause) =>
                      Effect.logWarning("Pending webhook dispatch failed", { cause }),
                    ),
                    Effect.withSpan("ScheduledTaskService.dispatchPendingWebhook", {
                      root: true,
                    }),
                  )
                : Effect.void,
            (reserved) =>
              reserved
                ? Ref.update(pendingInFlight, (active) => {
                    const next = new Set(active);
                    next.delete(taskId);
                    return next;
                  })
                : Effect.void,
          ).pipe(Effect.forkIn(serviceScope));
        },
        { discard: true },
      );
    });
    yield* scheduler.register("webhook-coalescing", dispatchPending());

    return ScheduledTaskService.of({
      get: Effect.fn("ScheduledTaskService.get")((input) => findTask(input.id)),
      list,
      subscribeList,
      upsert,
      setEnabled,
      delete: deleteTask,
      deleteForThread,
      moveThreadTasks,
      runNow,
      rotateWebhookToken,
      listWebhookDeliveries,
      getWebhookDelivery,
      triggerWebhook,
    });
  }),
);
