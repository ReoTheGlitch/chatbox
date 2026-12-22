/**
 * Splits every excluded field in two, for the apply step. A device-only field
 * belongs to the device holding the chat: another device's value is dropped and
 * this device's kept. The others are harmless to copy along with the content.
 *
 * A newly excluded field must be added to one side, or the tests fail.
 */
export interface ExcludedFieldSplit {
  deviceOnly: readonly string[]
  harmlessToCopy: readonly string[]
}

export const SESSION_FIELD_SPLIT: ExcludedFieldSplit = {
  deviceOnly: [
    'folderId',
    'activeThreadId',
    'storageFormat',
    'rowFormatVersion',
    'rowAuthority',
    'forkCreatedAt',
    'presentation',
    'contextReadProjection',
    'topologyFingerprint',
    'revision',
  ],
  harmlessToCopy: ['id', 'archivedAt'],
}

export const THREAD_FIELD_SPLIT: ExcludedFieldSplit = {
  deviceOnly: ['sessionPromptContextSnapshot'],
  harmlessToCopy: ['id', 'createdAt'],
}

export const SETTINGS_FIELD_SPLIT: ExcludedFieldSplit = {
  deviceOnly: [
    'sessionPromptContextSnapshot',
    'workingDirectories',
    'agentFullAccess',
    'commandApprovalMode',
    'localWorkCapabilities',
  ],
  harmlessToCopy: ['providerOptions'],
}

export const COMPACTION_POINT_FIELD_SPLIT: ExcludedFieldSplit = { deviceOnly: [], harmlessToCopy: ['createdAt'] }

/** `position` must travel with the messages: it says where the branches are stored. */
export const FORK_FIELD_SPLIT: ExcludedFieldSplit = { deviceOnly: [], harmlessToCopy: ['position', 'createdAt'] }

export const FORK_LIST_FIELD_SPLIT: ExcludedFieldSplit = { deviceOnly: [], harmlessToCopy: ['id'] }

export const MESSAGE_FIELD_SPLIT: ExcludedFieldSplit = {
  deviceOnly: [],
  harmlessToCopy: [
    'generating',
    'status',
    'timestamp',
    'updatedAt',
    'firstTokenLatency',
    'generationDuration',
    'wordCount',
    'tokenCount',
    'tokensUsed',
    'usage',
    'tokenCountMap',
    'tokenCalculatedAt',
    'tokenCountApproximate',
  ],
}

export const FILE_FIELD_SPLIT: ExcludedFieldSplit = {
  deviceOnly: [
    'localPath',
    'chatboxAIFileUUID',
    // Retrieval mode only works with this device's search index.
    'ragMode',
    'sessionAttachmentId',
    'sessionAttachmentAvailability',
    'sessionAttachmentIndexStatus',
    'sessionAttachmentBlockedReason',
    'sessionAttachmentWarningReason',
    'sessionAttachmentStatus',
    'sessionAttachmentChunkCount',
    'sessionAttachmentIndexingStage',
    'sessionAttachmentTotalChunks',
    'sessionAttachmentEmbeddedChunks',
  ],
  harmlessToCopy: ['id', 'tokenCountMap', 'tokenCalculatedAt', 'lineCount', 'byteLength'],
}

export const LINK_FIELD_SPLIT: ExcludedFieldSplit = {
  deviceOnly: ['chatboxAILinkUUID'],
  harmlessToCopy: ['id', 'tokenCountMap', 'tokenCalculatedAt', 'lineCount', 'byteLength'],
}

export const PICTURE_FIELD_SPLIT: ExcludedFieldSplit = { deviceOnly: [], harmlessToCopy: ['loading'] }

/** Fields are written as `partType.field`. */
export const PART_FIELD_SPLIT: ExcludedFieldSplit = {
  deviceOnly: [],
  harmlessToCopy: [
    'image.ocrResult',
    'reasoning.startTime',
    'reasoning.duration',
    'tool-call.startTime',
    'tool-call.duration',
  ],
}
