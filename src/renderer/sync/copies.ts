import { COPY_SEPARATOR } from '@chatbox/core/sync/clash-plan'

/** True for the second chat that sync made when both devices had changed one. The title is not changed. */
export const isConflictCopy = (sessionId: string): boolean => sessionId.includes(COPY_SEPARATOR)
