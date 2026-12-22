import { registerPlugin } from '@capacitor/core'

/** The Android `LanSync` plugin (`android/app/src/main/java/org/chatboxce/lan/sync/`). */

export type LanSyncErrorCode =
  | 'BAD_TEXT'
  | 'BAD_CODE'
  | 'EXPIRED'
  | 'UNREACHABLE'
  | 'WRONG_CERTIFICATE'
  | 'TIMEOUT'
  | 'NOT_PAIRED'
  | 'CAMERA_DENIED'
  | 'FAILED'

export interface LanSyncState {
  paired: boolean
  hostId?: string
  hostName?: string
  lastAddress?: string
}

export interface LanSyncResponse {
  status: number
  body: string
}

/** Rejections carry one of {@link LanSyncErrorCode} in `code`. */
export interface AndroidLanSyncPlugin {
  isSupported(): Promise<{ supported: boolean }>
  getState(): Promise<LanSyncState>
  /** Camera. `text` is null if the user went back. */
  scan(): Promise<{ text: string | null }>
  pair(options: { text: string; deviceName: string }): Promise<LanSyncState>
  /** Sends one sync message. Requests run one after another and are never repeated here. */
  request(options: { body: string }): Promise<LanSyncResponse>
  /** Stops the running request and those waiting; they reject with `FAILED`. */
  cancel(): Promise<void>
  unpair(): Promise<void>
}

/** What the native side offers: large texts cross the bridge in pieces. */
export interface NativeLanSyncPlugin extends Omit<AndroidLanSyncPlugin, 'request'> {
  appendBody(options: { bodyId: string; first: boolean; chunk: string }): Promise<void>
  request(options: { body: string } | { bodyId: string }): Promise<{ status: number; body?: string; answerId?: string }>
  readAnswer(options: { answerId: string; offset: number }): Promise<{ chunk: string; next: number; done: boolean }>
}

/** UTF-16 units per piece, and the size up to which a body is sent in one call. */
export const LAN_SYNC_PIECE = 512 * 1024

/** Splits between characters: half of a surrogate pair would reach the PC as a question mark. */
function* pieces(text: string): Generator<string> {
  let from = 0
  while (from < text.length) {
    let to = Math.min(from + LAN_SYNC_PIECE, text.length)
    const last = text.charCodeAt(to - 1)
    if (to < text.length && last >= 0xd800 && last <= 0xdbff) to -= 1
    yield text.slice(from, to)
    from = to
  }
}

function failed(message: string): Error {
  return Object.assign(new Error(message), { code: 'FAILED' satisfies LanSyncErrorCode })
}

export function createAndroidLanSync(native: NativeLanSyncPlugin): AndroidLanSyncPlugin {
  let queue: Promise<unknown> = Promise.resolve()
  let cancellations = 0
  let uploads = 0

  async function send(body: string, startedAt: number): Promise<LanSyncResponse> {
    const stopIfCancelled = () => {
      if (cancellations !== startedAt) throw failed('Cancelled')
    }
    stopIfCancelled()
    let request: { body: string } | { bodyId: string } = { body }
    if (body.length > LAN_SYNC_PIECE) {
      const bodyId = `body-${++uploads}`
      let first = true
      for (const chunk of pieces(body)) {
        await native.appendBody({ bodyId, first, chunk })
        first = false
        stopIfCancelled()
      }
      request = { bodyId }
    }
    const answer = await native.request(request)
    if (answer.body !== undefined) return { status: answer.status, body: answer.body }
    if (answer.answerId === undefined) throw failed('The answer is missing')
    const chunks: string[] = []
    let offset = 0
    for (;;) {
      stopIfCancelled()
      const piece = await native.readAnswer({ answerId: answer.answerId, offset })
      chunks.push(piece.chunk)
      if (piece.done) break
      offset = piece.next
    }
    return { status: answer.status, body: chunks.join('') }
  }

  return {
    async isSupported() {
      try {
        return await native.isSupported()
      } catch {
        // Other platforms have no such plugin.
        return { supported: false }
      }
    },
    getState: () => native.getState(),
    scan: () => native.scan(),
    pair: (options) => native.pair(options),
    request({ body }) {
      const startedAt = cancellations
      const result = queue.then(() => send(body, startedAt))
      queue = result.catch(() => undefined)
      return result
    },
    cancel() {
      cancellations += 1
      return native.cancel()
    },
    unpair() {
      cancellations += 1
      return native.unpair()
    },
  }
}

export const AndroidLanSync = createAndroidLanSync(registerPlugin<NativeLanSyncPlugin>('LanSync'))
