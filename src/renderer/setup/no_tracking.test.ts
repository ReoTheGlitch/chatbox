import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const root = path.resolve(__dirname, '../../..')
const trackingHosts = /google-analytics\.com|googletagmanager\.com|plausible\.midway\.run/i
const sentryHost = /sentry\.midway\.run/i
const sentrySdk = /(?:from|import|require\(|mock\()\s*\(?\s*['"]@sentry\//
const copilotUsage = /record_usage|recordCopilotUsage/
const skippedDirectories = new Set(['node_modules', 'dist', 'build', 'out', 'coverage'])

function filesUnder(directory: string): string[] {
  return readdirSync(path.join(root, directory)).flatMap((name) => {
    const file = `${directory}/${name}`
    if (skippedDirectories.has(name)) return []
    return statSync(path.join(root, file)).isDirectory() ? filesUnder(file) : [file]
  })
}

describe('no usage tracking or error reporting', () => {
  const files = [...filesUnder('src'), ...filesUnder('packages')].filter(
    (file) => file !== 'src/renderer/setup/no_tracking.test.ts'
  )

  it('names no tracking host anywhere in the sources', () => {
    expect(files).toContain('src/renderer/index.html')
    expect(files.filter((file) => trackingHosts.test(readFileSync(path.join(root, file), 'utf8')))).toEqual([])
  })

  it('sends nothing to Sentry and loads none of its SDKs', () => {
    const sources = files.map((file) => ({ file, text: readFileSync(path.join(root, file), 'utf8') }))

    expect(sources.filter(({ text }) => sentryHost.test(text) || sentrySdk.test(text)).map(({ file }) => file)).toEqual(
      []
    )
    expect(readFileSync(path.join(root, 'package.json'), 'utf8')).not.toMatch(/"@sentry\//)
  })

  it('loads no remote scripts from the pages', () => {
    const pages = files.filter((file) => /^src\/renderer\/index[^/]*\.(html|ejs)$/.test(file))

    expect(pages.length).toBeGreaterThan(0)
    for (const page of pages) {
      expect(readFileSync(path.join(root, page), 'utf8'), page).not.toMatch(/<script\b[^>]*\bsrc=["']https?:/)
    }
  })

  it('reports no copilot usage', () => {
    expect(files.filter((file) => copilotUsage.test(readFileSync(path.join(root, file), 'utf8')))).toEqual([])
  })

  // The one behaviour event left is the rating the user presses a button to send.
  it('records behaviour events only from message feedback', () => {
    const senders = files
      .filter((file) => !/\.test\.tsx?$/.test(file))
      .flatMap((file) => {
        const parts = readFileSync(path.join(root, file), 'utf8').split('behavior_events')
        return parts.slice(0, -1).map((_, index) => {
          const before = parts.slice(0, index + 1).join('behavior_events')
          return `${file}:${[...before.matchAll(/function (\w+)/g)].at(-1)?.[1]}`
        })
      })

    expect(senders).toEqual(['src/renderer/packages/remote.ts:recordMessageFeedback'])
  })
})
