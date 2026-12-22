/** Counts events per key inside a sliding window. */
export class RateLimiter {
  private readonly events = new Map<string, number[]>()

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
    private readonly now: () => number
  ) {}

  /** Records one event. Returns false when the key is over its limit; refused events are not recorded. */
  take(key: string): boolean {
    const cutoff = this.now() - this.windowMs
    if (this.events.size > 256) {
      for (const [other, times] of this.events) {
        if (times[times.length - 1] <= cutoff) this.events.delete(other)
      }
    }
    const times = (this.events.get(key) ?? []).filter((time) => time > cutoff)
    const allowed = times.length < this.max
    if (allowed) times.push(this.now())
    this.events.set(key, times)
    return allowed
  }
}

/** Lets one holder in at a time; others wait for a limited time. */
export class Gate {
  private busy = false
  private readonly waiters: ((release: () => void) => void)[] = []

  /** Resolves with a release function, or null when the wait ran out or was aborted. */
  acquire(waitMs: number, signal: AbortSignal): Promise<(() => void) | null> {
    if (signal.aborted) return Promise.resolve(null)
    if (!this.busy) {
      this.busy = true
      return Promise.resolve(this.releaser())
    }
    return new Promise((resolve) => {
      const give = (release: () => void) => {
        clearTimeout(timer)
        signal.removeEventListener('abort', leave)
        resolve(release)
      }
      const leave = () => {
        const index = this.waiters.indexOf(give)
        if (index >= 0) this.waiters.splice(index, 1)
        clearTimeout(timer)
        signal.removeEventListener('abort', leave)
        resolve(null)
      }
      const timer = setTimeout(leave, waitMs)
      signal.addEventListener('abort', leave)
      this.waiters.push(give)
    })
  }

  private releaser(): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      const next = this.waiters.shift()
      if (next) next(this.releaser())
      else this.busy = false
    }
  }
}
