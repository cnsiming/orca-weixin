export interface BridgeClock {
  now(): number
  wallTime(): number
  after(ms: number, fn: () => void): () => void
}

export const bridgeClock: BridgeClock = {
  now: () => performance.now(),
  wallTime: () => Date.now(),
  after(ms, fn) {
    const timer = setTimeout(fn, ms)
    return () => clearTimeout(timer)
  }
}

export interface InboundTiming {
  textMs: number
  attachmentMs: number
  maxMs: number
}

interface Batch<T> {
  items: T[]
  deadline: number
  limit: number
  cancel: () => void
  done: Promise<void>
  settle: () => void
}

export class InboundBatches<T> {
  private readonly waiting = new Map<string, Batch<T>>()
  private readonly dispatching = new Set<Promise<void>>()

  constructor(
    private readonly clock: BridgeClock,
    private readonly timing: InboundTiming,
    private readonly dispatch: (items: T[]) => Promise<void>,
    private readonly onError: (err: unknown) => void
  ) {}

  add(key: string, item: T, hasAttachment: boolean): Promise<void> {
    const now = this.clock.now()
    let batch = this.waiting.get(key)
    if (batch && now >= batch.deadline) {
      this.finish(key, batch)
      batch = undefined
    }
    if (!batch) {
      let settle!: () => void
      const done = new Promise<void>((resolve) => { settle = resolve })
      batch = { items: [], deadline: now, limit: now + this.timing.maxMs, cancel: () => {}, done, settle }
      this.waiting.set(key, batch)
    }
    const current = batch
    current.items.push(item)
    current.deadline = Math.min(current.limit, Math.max(current.deadline,
      now + (hasAttachment ? this.timing.attachmentMs : this.timing.textMs)))
    current.cancel()
    current.cancel = this.clock.after(current.deadline - now, () => this.finish(key, current))
    return current.done
  }

  private finish(key: string, batch: Batch<T>): void {
    if (this.waiting.get(key) !== batch) return
    batch.cancel()
    this.waiting.delete(key)
    this.dispatching.add(batch.done)
    void this.dispatch(batch.items).catch(this.onError).finally(() => {
      this.dispatching.delete(batch.done)
      batch.settle()
    })
  }

  async flush(): Promise<void> {
    for (const [key, batch] of this.waiting) this.finish(key, batch)
    await Promise.all(this.dispatching)
  }
}
