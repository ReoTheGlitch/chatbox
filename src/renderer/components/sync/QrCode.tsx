import qrcode from 'qrcode-generator'
import { useMemo } from 'react'

/** Modules of white around the code, which scanners need. */
const QUIET_ZONE = 4

export function QrCode({ text, label, testId }: { text: string; label: string; testId?: string }) {
  const { path, size } = useMemo(() => {
    const code = qrcode(0, 'M')
    code.addData(text)
    code.make()
    const count = code.getModuleCount()
    let drawn = ''
    for (let row = 0; row < count; row++) {
      for (let column = 0; column < count; column++) {
        if (code.isDark(row, column)) drawn += `M${column + QUIET_ZONE} ${row + QUIET_ZONE}h1v1h-1z`
      }
    }
    return { path: drawn, size: count + QUIET_ZONE * 2 }
  }, [text])

  // Always dark on light, in both themes: many cameras cannot read an inverted code.
  return (
    <svg
      role="img"
      aria-label={label}
      data-testid={testId}
      viewBox={`0 0 ${size} ${size}`}
      shapeRendering="crispEdges"
      className="w-full max-w-[280px] self-center rounded-md"
    >
      <rect width={size} height={size} fill="white" />
      <path d={path} fill="black" />
    </svg>
  )
}
