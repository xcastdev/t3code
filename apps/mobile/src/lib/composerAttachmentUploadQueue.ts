import { EnvironmentId, type ComposerContextRecord, type ServerConfig } from "@t3tools/contracts";
import { clampFileAttachmentUploadBytes } from "@t3tools/client-runtime/state/attachments";
import type { AttachmentUploadStatus } from "@t3tools/client-runtime/state/attachment-uploads";
import { msg } from "gt-react-native";
import { m, type MessageResolver } from "../i18n/messages";

import { parseLegacyNewTaskDraftKey } from "../state/new-task-draft-key";
import type { DraftComposerAttachment } from "./composerImages";

export interface ComposerAttachmentUploadRequest {
  readonly environmentId: EnvironmentId;
  readonly attachment: DraftComposerAttachment;
}

export type ComposerAttachmentUploadState =
  | AttachmentUploadStatus
  | { readonly status: "outcome-unknown"; readonly reason: string };

export function composerAttachmentUploadKey(
  environmentId: EnvironmentId,
  attachmentId: string,
): string {
  return `${environmentId}:${attachmentId}`;
}

/** Environment and thread ids may both contain colons, so a thread draft key resolves to the longest known environment it starts with. */
export function composerDraftEnvironmentId(
  draftKey: string,
  environmentIds: Iterable<EnvironmentId>,
  queuedMessages: ReadonlyArray<{
    readonly messageId: string;
    readonly environmentId: EnvironmentId;
  }>,
  draft?: { readonly project?: { readonly environmentId: EnvironmentId } },
): EnvironmentId | null {
  if (draftKey.startsWith("pending-task:")) {
    return (
      queuedMessages.find((message) => `pending-task:${message.messageId}` === draftKey)
        ?.environmentId ?? null
    );
  }
  if (draftKey.startsWith("new-task:")) {
    if (draft?.project) {
      return draft.project.environmentId;
    }
    const legacy = parseLegacyNewTaskDraftKey(draftKey);
    return legacy === null ? null : EnvironmentId.make(legacy.environmentId);
  }
  let match: EnvironmentId | null = null;
  for (const environmentId of environmentIds) {
    if (
      draftKey.startsWith(`${environmentId}:`) &&
      (match === null || environmentId.length > match.length)
    ) {
      match = environmentId;
    }
  }
  return match;
}

type UploadServerConfig = {
  readonly environment: {
    readonly capabilities: Pick<ServerConfig["environment"]["capabilities"], "fileAttachments">;
  };
};

export function canUploadComposerAttachment(
  attachment: DraftComposerAttachment,
  config: UploadServerConfig | null | undefined,
): boolean {
  const capabilities = config?.environment.capabilities;
  return (
    capabilities !== undefined &&
    (attachment.type === "image" ||
      (capabilities.fileAttachments !== undefined &&
        attachment.sizeBytes <=
          clampFileAttachmentUploadBytes(capabilities.fileAttachments.maxUploadBytes)))
  );
}

/** Render callers pass `useMessages()` so the reason follows a language switch. */
export function composerAttachmentUploadBlockReason(
  input: {
    readonly environmentId: EnvironmentId;
    readonly attachments: ReadonlyArray<DraftComposerAttachment>;
    readonly connected: boolean;
    readonly serverConfig: UploadServerConfig | null;
    readonly states: Readonly<Record<string, ComposerAttachmentUploadState>>;
    readonly formatUnknownUpload?: (filename: string) => string;
  },
  resolve: MessageResolver = m,
): string | null {
  for (const attachment of input.attachments) {
    const state = input.states[composerAttachmentUploadKey(input.environmentId, attachment.id)];
    if (state?.status === "outcome-unknown") {
      return input.formatUnknownUpload?.(attachment.name) ?? state.reason;
    }
    if (
      input.connected &&
      state?.status === "failed" &&
      canUploadComposerAttachment(attachment, input.serverConfig)
    ) {
      return resolve(msg("Retry or remove the failed attachment"));
    }
  }
  return null;
}

export function composerAttachmentsStillUploading(input: {
  readonly environmentId: EnvironmentId;
  readonly attachments: ReadonlyArray<DraftComposerAttachment>;
  readonly serverConfig: UploadServerConfig | null;
  readonly states: Readonly<Record<string, ComposerAttachmentUploadState>>;
}): boolean {
  return input.attachments.some((attachment) => {
    if (!canUploadComposerAttachment(attachment, input.serverConfig)) return false;
    const state = input.states[composerAttachmentUploadKey(input.environmentId, attachment.id)];
    return (
      state?.status !== "ready" && state?.status !== "failed" && state?.status !== "outcome-unknown"
    );
  });
}

/** Context ids of attachment chips whose upload failed or ended without a confirmed outcome. */
export function composerContextFailedUploads(input: {
  readonly environmentId: EnvironmentId | undefined;
  readonly records: ReadonlyArray<ComposerContextRecord> | undefined;
  readonly states: Readonly<Record<string, ComposerAttachmentUploadState>>;
}): ReadonlyMap<string, "failed" | "outcome-unknown"> {
  const failed = new Map<string, "failed" | "outcome-unknown">();
  if (input.environmentId === undefined) return failed;
  for (const record of input.records ?? []) {
    if (!("attachmentId" in record)) continue;
    const status =
      input.states[composerAttachmentUploadKey(input.environmentId, record.attachmentId)]?.status;
    if (status === "failed" || status === "outcome-unknown") failed.set(record.contextId, status);
  }
  return failed;
}
