// A comment may hold other macros; the alternatives cannot overlap, so an unclosed one is not rescanned.
const MACRO =
  /\{\{\s*(char|user)\s*\}\}|<(bot|user)>|\{\{\s*(?:\/\/|comment\s*:)(?:[^{}]|\{(?!\{)|\}(?!\})|\{\{[^{}]*\}\})*\}\}/gi

export function applyMacros(text: string, names: { char: string; user?: string }): string {
  return text.replace(MACRO, (_match, macro?: string, tag?: string) => {
    const name = (macro ?? tag)?.toLowerCase()
    if (!name) return ''
    return name === 'user' ? names.user || 'User' : names.char
  })
}
