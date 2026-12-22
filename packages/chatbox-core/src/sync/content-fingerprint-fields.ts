/**
 * What the content fingerprint leaves out. These are exclude lists on purpose: a
 * field nobody has classified, including one added by a newer version of the
 * app, is part of the content. The evidence for each entry is in
 * docs/technical/lan-sync-fingerprint.md.
 *
 * Changing any list changes fingerprints, so it needs a new version prefix.
 */
export const EXCLUDED_SESSION_FIELDS: ReadonlySet<string> = new Set([
  'id',
  'folderId',
  'archivedAt',
  // Row storage bookkeeping, should a stored record be passed instead of a session.
  'activeThreadId',
  'storageFormat',
  'rowFormatVersion',
  'rowAuthority',
  'forkCreatedAt',
  'presentation',
  'contextReadProjection',
  'topologyFingerprint',
  'revision',
])

export const EXCLUDED_THREAD_FIELDS: ReadonlySet<string> = new Set(['id', 'createdAt', 'sessionPromptContextSnapshot'])

export const EXCLUDED_SETTINGS_FIELDS: ReadonlySet<string> = new Set([
  'sessionPromptContextSnapshot',
  'providerOptions',
  'workingDirectories',
  // Permissions: granted on one device, never carried to another.
  'agentFullAccess',
  'commandApprovalMode',
  'localWorkCapabilities',
])

export const EXCLUDED_COMPACTION_POINT_FIELDS: ReadonlySet<string> = new Set(['createdAt'])

/** `position` is the selected branch. It is read to rebuild the branches, never hashed. */
export const EXCLUDED_FORK_FIELDS: ReadonlySet<string> = new Set(['position', 'createdAt'])

export const EXCLUDED_FORK_LIST_FIELDS: ReadonlySet<string> = new Set(['id'])

export const EXCLUDED_MESSAGE_FIELDS: ReadonlySet<string> = new Set([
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
])

export const EXCLUDED_FILE_FIELDS: ReadonlySet<string> = new Set([
  'id',
  'localPath',
  'chatboxAIFileUUID',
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
  'tokenCountMap',
  'tokenCalculatedAt',
  'lineCount',
  'byteLength',
])

export const EXCLUDED_LINK_FIELDS: ReadonlySet<string> = new Set([
  'id',
  'chatboxAILinkUUID',
  'tokenCountMap',
  'tokenCalculatedAt',
  'lineCount',
  'byteLength',
])

/** Legacy `message.pictures` entries. */
export const EXCLUDED_PICTURE_FIELDS: ReadonlySet<string> = new Set(['loading'])

/** By content part type. An unknown type has no exclusions. */
export const EXCLUDED_PART_FIELDS: Readonly<Record<string, ReadonlySet<string>>> = {
  image: new Set(['ocrResult']),
  reasoning: new Set(['startTime', 'duration']),
  'tool-call': new Set(['startTime', 'duration']),
}

/** Fields holding a local blob key, which is replaced by the hash of the blob's content. */
export const STORAGE_KEY_FIELDS: ReadonlySet<string> = new Set([
  'storageKey',
  'rawStorageKey',
  'resultStorageKey',
  'resultImageStorageKey',
])

/** Flags where `false` means the same as absent. */
export const FALSE_IS_ABSENT_FIELDS: ReadonlySet<string> = new Set([
  'starred',
  'hidden',
  'isSummary',
  'isForkMarker',
  'steered',
])
