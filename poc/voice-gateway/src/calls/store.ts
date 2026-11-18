import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { emptyUsage, TERMINAL_STATUSES, type CallRecord } from "./types.js";

export type NewCall = Pick<
  CallRecord,
  "id" | "status" | "from" | "to" | "diversions" | "hops" | "bounced" | "bounceReason"
>;

const SAFE_ID = /^[A-Za-z0-9_.-]{1,128}$/;

function fileNameFor(id: string): string {
  const safe = SAFE_ID.test(id) && !id.startsWith(".") ? id : createHash("sha256").update(id).digest("hex");
  return `${safe}.json`;
}

/**
 * Call records, kept in memory and mirrored to one JSON file per call
 * (DATA_DIR/calls/<id>.json). Emits "updated" with a copy of the record after
 * every change, which feeds the live viewer. Phase 1 replaces this with PostgreSQL.
 */
export class CallStore extends EventEmitter {
  private readonly calls = new Map<string, CallRecord>();
  private readonly dir: string | null;

  constructor(dataDir: string | null, now: () => Date = () => new Date()) {
    super();
    this.setMaxListeners(100);
    this.dir = dataDir === null ? null : join(dataDir, "calls");
    if (this.dir) {
      mkdirSync(this.dir, { recursive: true });
      this.load(now);
    }
  }

  get(id: string): CallRecord | undefined {
    const record = this.calls.get(id);
    return record ? structuredClone(record) : undefined;
  }

  has(id: string): boolean {
    return this.calls.has(id);
  }

  list(): CallRecord[] {
    return [...this.calls.values()]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((r) => structuredClone(r));
  }

  create(init: NewCall, now: Date = new Date()): CallRecord {
    if (this.calls.has(init.id)) throw new Error(`Call ${init.id} already exists.`);
    const record: CallRecord = {
      ...init,
      createdAt: now.toISOString(),
      connectedAt: null,
      endedAt: null,
      endReason: null,
      transcript: [],
      tasks: [],
      transferRequests: [],
      usage: emptyUsage(),
      cost: null,
      summary: null,
      summaryError: null,
      errors: [],
    };
    this.calls.set(record.id, record);
    this.changed(record);
    return structuredClone(record);
  }

  /** Applies a change to the stored record. Returns the updated copy, or undefined if unknown. */
  update(id: string, mutate: (record: CallRecord) => void): CallRecord | undefined {
    const record = this.calls.get(id);
    if (!record) return undefined;
    mutate(record);
    this.changed(record);
    return structuredClone(record);
  }

  private changed(record: CallRecord): void {
    this.persist(record);
    this.emit("updated", structuredClone(record));
  }

  private persist(record: CallRecord): void {
    if (!this.dir) return;
    const file = join(this.dir, fileNameFor(record.id));
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(record, null, 2));
    renameSync(tmp, file);
  }

  private load(now: () => Date): void {
    if (!this.dir) return;
    for (const name of readdirSync(this.dir)) {
      if (!name.endsWith(".json")) continue;
      try {
        const record = JSON.parse(readFileSync(join(this.dir, name), "utf8")) as CallRecord;
        if (!TERMINAL_STATUSES.has(record.status)) {
          // The gateway stopped mid-call; the live connection is gone.
          record.status = "FAILED";
          record.endedAt ??= now().toISOString();
          record.endReason ??= "gateway restarted during the call";
        }
        this.calls.set(record.id, record);
      } catch {
        // Skip unreadable files rather than refuse to start.
      }
    }
  }
}
