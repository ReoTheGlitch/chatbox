import { describe, expect, it } from 'vitest'
import {
  type HubInput,
  orderCopiesFirst,
  parentChatId,
  planHubChat,
  planHubCopy,
  planImport,
  planPhoneApply,
  rootChatId,
} from './clash-plan'
import type { ChatState, ChatWrite, VersionRecord } from './version-record'

const record = (
  heads: string[],
  history: string[] = [],
  hash: string | null = `hash-${heads.join()}`,
  merged: string[] = []
): VersionRecord => ({ format: 1, heads, history, hash, merged })

const synced = (chatId: string, stored: VersionRecord): ChatState => ({ chatId, hash: stored.hash, record: stored })

const ids = () => {
  let n = 0
  return () => `v${++n}`
}

// Both sides continued from version "base".
const mine = synced('chat', record(['pc'], ['base'], 'h-pc'))
const theirs = record(['phone'], ['base'], 'h-phone')
const input = (over: Partial<HubInput> = {}): HubInput => ({ chat: mine, theirs, copies: [], newId: ids(), ...over })
const summary = (writes: ChatWrite[]) => writes.map((w) => `${w.reason} ${w.chatId.split('~')[0]} ${w.content}`)

function copyOfPhone() {
  const { writes, copyId } = planHubCopy(input())
  const write = writes[0]
  if (!copyId || write.record === null || 'reset' in write.record) throw new Error('no copy')
  return { copyId, copy: synced(copyId, write.record) }
}

describe('planHubCopy', () => {
  it('creates the copy with an id derived from the clash', () => {
    const plan = planHubCopy(input())
    expect(plan.copyId).toMatch(/^chat~[0-9a-f]{32}$/)
    expect(plan.writes).toHaveLength(1)
    expect(plan.writes[0]).toMatchObject({
      chatId: plan.copyId,
      reason: 'copy-created',
      content: 'incoming',
      expect: { hash: null, record: null },
      record: theirs,
    })
    // a repeated request cannot create a second one
    expect(planHubCopy(input()).copyId).toBe(plan.copyId)
  })

  it('commits the PC chat before deciding', () => {
    const plan = planHubCopy(input({ chat: { ...mine, hash: 'h-typed' } }))
    expect(plan.writes.map((w) => w.reason)).toEqual(['commit', 'copy-created'])
  })

  it('makes no copy without a clash, or for delete against edit', () => {
    expect(planHubCopy(input({ theirs: record(['base']) }))).toEqual({ writes: [], copyId: null })
    expect(planHubCopy(input({ theirs: record(['phone'], ['base'], null) })).copyId).toBeNull()
    expect(planHubCopy(input({ chat: synced('chat', record(['pc'], ['base'], null)) })).copyId).toBeNull()
  })

  it('reuses a copy that already holds that head', () => {
    const { copyId, copy } = copyOfPhone()
    const edited = { ...copy, hash: 'h-continued-on-pc' }
    expect(planHubCopy(input({ copies: [edited] }))).toEqual({ writes: [], copyId })
  })

  it('reuses a copy that already holds that content, even a sibling under the same root', () => {
    const sibling = synced('chat~other', record(['elsewhere'], [], 'h-phone'))
    expect(planHubCopy(input({ copies: [sibling] }))).toEqual({ writes: [], copyId: 'chat~other' })
  })

  it('moves the copy forward when the phone went on typing on a line already copied', () => {
    const { copyId, copy } = copyOfPhone()
    const later = record(['phone2'], ['base', 'phone'], 'h-phone2')
    const plan = planHubCopy(input({ theirs: later, copies: [copy] }))
    expect(plan.copyId).toBe(copyId)
    expect(plan.writes).toHaveLength(1)
    expect(plan.writes[0]).toMatchObject({
      reason: 'copy-moved-forward',
      content: 'incoming',
      saveRecovery: true,
      record: { heads: ['phone2'], history: ['base', 'phone'] },
    })
  })

  it('does not move a copy forward for a phone that has seen the PC line', () => {
    const { copyId, copy } = copyOfPhone()
    const marked = synced(copyId, { ...theirs, merged: ['old-pc'] })
    const later = record(['phone2'], ['old-pc', 'phone'], 'h-phone2')
    const plan = planHubCopy(input({ theirs: later, copies: [marked] }))
    expect(plan.copyId).not.toBe(copy.chatId)
    expect(plan.writes.map((w) => w.reason)).toEqual(['copy-created'])
  })

  it('does not reuse a copy id whose chat no longer knows the version', () => {
    const { copyId } = copyOfPhone()
    const imported: ChatState = { chatId: copyId, hash: 'h-old', record: { format: 1, reset: true } }
    expect(planHubCopy(input({ copies: [imported] })).copyId).toBe(`${copyId}.1`)
  })
})

describe('planHubChat', () => {
  it('keeps the PC content, records both lines and marks the copy first', () => {
    const { copyId, copy } = copyOfPhone()
    const plan = planHubChat({ ...input({ copies: [copy] }), copyId })
    expect(summary(plan.writes)).toEqual(['copy-merged chat keep', 'clash-settled chat keep'])
    expect(plan.writes[0]).toMatchObject({ chatId: copyId, record: { merged: ['pc'] } })
    expect(plan.writes[1]).toMatchObject({
      chatId: 'chat',
      saveRecovery: false,
      expect: { hash: 'h-pc', record: mine.record },
      record: record(['pc'], ['base', 'phone'], 'h-pc'),
    })
  })

  it('compares again and repeats write 1 if the PC user typed in between', () => {
    // at write 1 the phone was simply ahead, so there was no copy
    const before = synced('chat', record(['base'], [], 'h-base'))
    expect(planHubCopy(input({ chat: before })).copyId).toBeNull()
    const plan = planHubChat({ ...input({ chat: { ...before, hash: 'h-typed' } }), copyId: null })
    expect(plan.relation).toBe('clash')
    expect(summary(plan.writes)).toEqual([
      'commit chat keep',
      'copy-created chat incoming',
      'copy-merged chat keep',
      'clash-settled chat keep',
    ])
    // the write that replaces the record expects the chat as the commit left it
    expect(plan.writes[3].expect).toEqual({ hash: 'h-typed', record: plan.writes[0].record })
  })

  it('lets an edit on the phone beat a delete on the PC, without a copy', () => {
    const deleted = synced('chat', record(['pc'], ['base'], null))
    const plan = planHubChat({ ...input({ chat: deleted }), copyId: null })
    expect(summary(plan.writes)).toEqual(['clash-settled chat incoming'])
    expect(plan.writes[0].record).toEqual(record(['phone'], ['base', 'pc'], 'h-phone'))
  })

  it('lets an edit on the PC beat a delete on the phone, without a copy', () => {
    const plan = planHubChat({ ...input({ theirs: record(['phone'], ['base'], null) }), copyId: null })
    expect(summary(plan.writes)).toEqual(['clash-settled chat keep'])
    expect(plan.writes[0].record).toEqual(record(['pc'], ['base', 'phone'], 'h-pc'))
  })

  it('takes or unites when there is no clash', () => {
    const ahead = planHubChat({ ...input({ theirs: record(['next'], ['pc'], 'h-next') }), copyId: null })
    expect(summary(ahead.writes)).toEqual(['take chat incoming'])
    const same = planHubChat({ ...input({ theirs: record(['phone'], ['base'], 'h-pc') }), copyId: null })
    expect(summary(same.writes)).toEqual(['unite chat keep'])
  })
})

describe('planPhoneApply', () => {
  it('never resolves a clash', () => {
    expect(planPhoneApply(mine, theirs, ids())).toEqual({ relation: 'clash', write: null })
    const typed = planPhoneApply({ ...mine, hash: 'h-typed' }, theirs, ids())
    expect(typed.write).toMatchObject({ reason: 'commit', content: 'keep' })
  })

  it('commits, compares and takes in one write', () => {
    const behind = record(['next'], ['pc'], 'h-next')
    expect(planPhoneApply(mine, behind, ids()).write).toMatchObject({
      reason: 'take',
      content: 'incoming',
      saveRecovery: true,
      expect: { hash: 'h-pc', record: mine.record },
    })
  })

  it('applies copies before the chat they came from', () => {
    expect(orderCopiesFirst(['b', 'a', 'a~x~y', 'a~x'])).toEqual(['a~x~y', 'a~x', 'a', 'b'])
    expect(parentChatId('a~x~y')).toBe('a~x')
    expect(parentChatId('a')).toBeNull()
    expect(rootChatId('a~x~y')).toBe('a')
  })
})

describe('planImport', () => {
  it('forgets heads and history, so an old backup does not look like the newest edit', () => {
    const [write] = planImport({ chat: mine, parent: null })
    expect(write).toMatchObject({
      reason: 'import-reset',
      record: { format: 1, reset: true },
      content: 'incoming',
      saveRecovery: true,
    })
  })

  it('makes the parent forget the version of a copy that is imported over', () => {
    const copy = synced('chat~x', record(['phone'], ['base'], 'h-phone'))
    const parent = synced('chat', record(['pc'], ['base', 'phone'], 'h-pc'))
    const writes = planImport({ chat: copy, parent })
    expect(writes.map((w) => w.reason)).toEqual(['import-parent', 'import-reset'])
    expect(writes[0]).toMatchObject({ chatId: 'chat', content: 'keep', record: { history: ['base'] } })
  })
})
