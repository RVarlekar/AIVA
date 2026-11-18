/**
 * Remembers webhook-id values so retried deliveries are processed once.
 * OpenAI retries for up to 72 hours, so that is the default memory window.
 * In-memory only: a restart forgets ids, and the call store's own
 * "call already exists" check is the second line of defence.
 */
export class SeenIds {
  private readonly seen = new Map<string, number>();

  constructor(
    private readonly ttlMs = 72 * 60 * 60 * 1000,
    private readonly maxEntries = 10_000,
  ) {}

  /** Returns true the first time an id is seen, false for repeats. */
  markIfNew(id: string, nowMs: number = Date.now()): boolean {
    this.prune(nowMs);
    if (this.seen.has(id)) return false;
    this.seen.set(id, nowMs);
    if (this.seen.size > this.maxEntries) {
      const oldest = this.seen.keys().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    return true;
  }

  private prune(nowMs: number): void {
    // Map keeps insertion order, which is also time order here.
    for (const [id, at] of this.seen) {
      if (nowMs - at <= this.ttlMs) break;
      this.seen.delete(id);
    }
  }
}
