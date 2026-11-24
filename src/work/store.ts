import Database from "better-sqlite3";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isInternalMessage, type IncomingMessage, type SendOpts } from "../channels/types.js";
import { DEFAULT_THREAD_ID } from "../threads.js";

export type WorkExecution = "queued" | "running" | "completed" | "failed" | "interrupted";
export type WorkDelivery = "none" | "pending" | "delivered" | "failed" | "unknown";
/** The application suppressed an explicit acknowledgement, not evidence of no changes. */
export type WorkQuietCompletionReason = "explicit_silent_reply";

export interface WorkRecord {
  id: string;
  message: IncomingMessage;
  execution: WorkExecution;
  delivery: WorkDelivery;
  quietCompletionReason?: WorkQuietCompletionReason;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CompletedResponse {
  id: string;
  message: IncomingMessage;
  text: string;
  opts: SendOpts;
  source?: { sessionFile?: string; entryIds: string[] };
  state: WorkDelivery;
}

export interface WorkStore {
  accept(message: IncomingMessage): { record: WorkRecord; created: boolean };
  get(id: string): WorkRecord | null;
  queued(): WorkRecord[];
  claim(ids: string[]): boolean;
  finish(ids: string[], execution: "completed" | "failed" | "interrupted", error?: string, quietCompletionReason?: WorkQuietCompletionReason): void;
  recordReadOnlyFailure(ids: string[], entryIds: string[]): void;
  hasReadOnlyFailure(id: string): boolean;
  recordDelivery(ids: string[], delivery: WorkDelivery, error?: string): void;
  /** A durable outbound record proves the final response was produced. */
  recordResponse(ids: string[], delivery: WorkDelivery, error?: string): void;
  stageResponse(message: IncomingMessage, text: string, opts?: SendOpts, source?: CompletedResponse["source"]): CompletedResponse;
  getResponse(workId: string): CompletedResponse | null;
  pendingResponses(): CompletedResponse[];
  recover(): { queued: WorkRecord[]; interrupted: WorkRecord[] };
  listUnresolved(userId?: string): WorkRecord[];
  close(): void;
}

interface WorkRow {
  id: string;
  message: string;
  execution: WorkExecution;
  delivery: WorkDelivery;
  quiet_completion_reason: WorkQuietCompletionReason | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

function decode(row: WorkRow): WorkRecord {
  return {
    id: row.id,
    message: JSON.parse(row.message) as IncomingMessage,
    execution: row.execution,
    delivery: row.delivery,
    quietCompletionReason: row.quiet_completion_reason ?? undefined,
    error: row.error ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function identity(message: IncomingMessage): string {
  if (message.workId) {
    if (message.workId.length > 512) {
      throw new Error("Work identity is too long");
    }
    return message.workId;
  }
  if (message.messageId) {
    const source = JSON.stringify([message.platform, message.userId, message.channelId, message.messageId]);
    return crypto.createHash("sha256").update(source).digest("hex");
  }
  return crypto.randomUUID();
}

/** Store only normalized input, never the platform's raw object or auth metadata. */
function durableMessage(message: IncomingMessage, id: string): IncomingMessage {
  let raw: unknown = null;
  if (isInternalMessage(message)) {
    const type = (message.raw as { type: string }).type;
    raw = { type };
  }
  return {
    userId: message.userId,
    channelId: message.channelId,
    platform: message.platform,
    threadId: message.threadId,
    channelThreadId: message.channelThreadId,
    messageId: message.messageId,
    workId: id,
    workIds: [id],
    text: message.text,
    images: message.images,
    audio: message.audio,
    documents: message.documents,
    replyMode: message.replyMode,
    raw,
  };
}

/** Durable acceptance and execution receipts. Only queued work may be replayed. */
export function createWorkStore(dataDir: string): WorkStore {
  const directory = path.join(dataDir, "work");
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.chmodSync(directory, 0o700);
  const databasePath = path.join(directory, "receipts.db");
  const db = new Database(databasePath);
  fs.chmodSync(databasePath, 0o600);
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = FULL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS work (
      id TEXT PRIMARY KEY,
      message TEXT NOT NULL,
      execution TEXT NOT NULL DEFAULT 'queued',
      delivery TEXT NOT NULL DEFAULT 'none',
      error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS work_execution ON work(execution, created_at);
    CREATE TABLE IF NOT EXISTS completed_responses (
      id TEXT PRIMARY KEY, identity TEXT NOT NULL UNIQUE, record TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS read_only_failures (
      work_id TEXT PRIMARY KEY, entry_ids TEXT NOT NULL
    );
  `);
  const columns = db.pragma("table_info(work)") as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "quiet_completion_reason")) {
    db.exec("ALTER TABLE work ADD COLUMN quiet_completion_reason TEXT");
  }
  const select = db.prepare("SELECT * FROM work WHERE id = ?");
  const selectQueued = db.prepare("SELECT * FROM work WHERE execution = 'queued' ORDER BY created_at, rowid");
  const insert = db.prepare("INSERT INTO work(id, message, created_at, updated_at) VALUES (?, ?, ?, ?)");
  const get = (id: string): WorkRecord | null => {
    const row = select.get(id) as WorkRow | undefined;
    if (!row) {
      return null;
    }
    return decode(row);
  };
  const queued = (): WorkRecord[] => (selectQueued.all() as WorkRow[]).map(decode);

  return {
    accept: db.transaction((message: IncomingMessage) => {
      const id = identity(message);
      const existing = get(id);
      if (existing) {
        const prior = existing.message;
        if (prior.userId !== message.userId || prior.platform !== message.platform
          || prior.channelId !== message.channelId || prior.channelThreadId !== message.channelThreadId) {
          throw new Error("Work identity belongs to a different destination");
        }
        return { record: existing, created: false };
      }
      const now = new Date().toISOString();
      const normalized = durableMessage(message, id);
      insert.run(id, JSON.stringify(normalized), now, now);
      return { record: get(id)!, created: true };
    }),
    get,
    queued,
    claim: db.transaction((ids: string[]) => {
      const unique = [...new Set(ids)];
      if (unique.length === 0 || unique.some((id) => get(id)?.execution !== "queued")) {
        return false;
      }
      const update = db.prepare("UPDATE work SET execution = 'running', updated_at = ?, message = json_set(message, '$.workIds', json(?)) WHERE id = ?");
      for (const id of unique) {
        update.run(new Date().toISOString(), JSON.stringify(unique), id);
      }
      return true;
    }),
    finish: db.transaction((ids: string[], execution: "completed" | "failed" | "interrupted", error?: string, quietCompletionReason?: WorkQuietCompletionReason) => {
      if (quietCompletionReason !== undefined && (execution !== "completed" || quietCompletionReason !== "explicit_silent_reply")) {
        throw new Error("Quiet completion requires completed execution and a supported reason");
      }
      const update = db.prepare("UPDATE work SET execution = ?, quiet_completion_reason = ?, error = COALESCE(?, error), updated_at = ? WHERE id = ? AND execution = 'running'");
      for (const id of ids) {
        update.run(execution, quietCompletionReason ?? null, error ?? null, new Date().toISOString(), id);
      }
    }),
    recordReadOnlyFailure: db.transaction((ids: string[], entryIds: string[]) => {
      if (entryIds.length === 0 || entryIds.some((id) => !id)) {
        throw new Error("Canonical turn evidence is required");
      }
      if (ids.length === 0 || ids.some((id) => !["failed", "interrupted"].includes(get(id)?.execution ?? ""))) {
        throw new Error("Only failed or interrupted work can record read-only evidence");
      }
      for (const id of ids) {
        db.prepare("INSERT OR IGNORE INTO read_only_failures(work_id, entry_ids) VALUES (?, ?)")
          .run(id, JSON.stringify(entryIds));
      }
    }),
    hasReadOnlyFailure(id) {
      return Boolean(db.prepare("SELECT 1 FROM read_only_failures WHERE work_id = ?").get(id));
    },
    stageResponse: db.transaction((message: IncomingMessage, text: string, opts: SendOpts = {}, source?: CompletedResponse["source"]) => {
      const ids = [...new Set(message.workIds ?? [])].sort();
      if (ids.length === 0 || ids.some((id) => {
        const parent = get(id);
        return !parent || parent.message.userId !== message.userId
          || parent.message.platform !== message.platform || parent.message.channelId !== message.channelId
          || parent.message.channelThreadId !== message.channelThreadId
          || (parent.message.threadId ?? DEFAULT_THREAD_ID) !== (message.threadId ?? DEFAULT_THREAD_ID);
      })) {
        throw new Error("An owning work receipt is required to stage a response");
      }
      const key = crypto.createHash("sha256").update(JSON.stringify(ids)).digest("hex");
      const existing = db.prepare("SELECT record FROM completed_responses WHERE identity = ?").get(key) as { record: string } | undefined;
      if (existing) {
        const response = JSON.parse(existing.record) as CompletedResponse;
        if (response.text !== text || response.opts.parseMode !== opts.parseMode) {
          throw new Error("Completed response identity was reused with different content");
        }
        return response;
      }
      if (ids.some((id) => get(id)?.execution !== "running")) {
        throw new Error("Only running work can stage a new response");
      }
      const response: CompletedResponse = { id: crypto.randomUUID(),
        message: { userId: message.userId, platform: message.platform, channelId: message.channelId,
          threadId: message.threadId, channelThreadId: message.channelThreadId, text: "", raw: null,
          workId: ids[0], workIds: ids, replyMode: "text" },
        text, opts: { channelThreadId: message.channelThreadId, parseMode: opts.parseMode, workIds: ids },
        source, state: "pending" };
      db.prepare("INSERT INTO completed_responses(id, identity, record) VALUES (?, ?, ?)")
        .run(response.id, key, JSON.stringify(response));
      const update = db.prepare("UPDATE work SET execution = 'completed', delivery = 'pending', updated_at = ? WHERE id = ?");
      for (const id of ids) {
        update.run(new Date().toISOString(), id);
      }
      return response;
    }),
    getResponse(workId) {
      const row = db.prepare(`SELECT record FROM completed_responses WHERE EXISTS (
        SELECT 1 FROM json_each(record, '$.message.workIds') WHERE value = ?
      ) LIMIT 1`).get(workId) as { record: string } | undefined;
      if (!row) {
        return null;
      }
      return JSON.parse(row.record) as CompletedResponse;
    },
    pendingResponses() {
      const rows = db.prepare("SELECT record FROM completed_responses WHERE json_extract(record, '$.state') = 'pending' ORDER BY rowid").all() as Array<{ record: string }>;
      return rows.map((row) => JSON.parse(row.record) as CompletedResponse);
    },
    recordResponse: db.transaction((ids: string[], delivery: WorkDelivery, error?: string) => {
      const update = db.prepare(`UPDATE work SET
        execution = CASE WHEN execution IN ('running', 'interrupted') THEN 'completed' ELSE execution END,
        delivery = CASE WHEN delivery = 'delivered' THEN delivery ELSE ? END,
        error = CASE WHEN execution = 'failed' OR delivery = 'delivered' THEN error ELSE ? END, updated_at = ? WHERE id = ?`);
      for (const id of ids) {
        update.run(delivery, error ?? null, new Date().toISOString(), id);
        db.prepare("UPDATE completed_responses SET record = json_set(record, '$.state', ?) WHERE EXISTS (SELECT 1 FROM json_each(json_extract(record, '$.message.workIds')) WHERE value = ?) AND json_extract(record, '$.state') != 'delivered'").run(delivery, id);
      }
    }),
    recordDelivery: db.transaction((ids: string[], delivery: WorkDelivery, error?: string) => {
      const update = db.prepare("UPDATE work SET delivery = ?, error = COALESCE(?, error), updated_at = ? WHERE id = ? AND delivery != 'delivered'");
      for (const id of ids) {
        update.run(delivery, error ?? null, new Date().toISOString(), id);
      }
    }),
    recover: db.transaction(() => {
      db.prepare("UPDATE work SET execution = 'interrupted', error = 'Process stopped during execution; not replayed', updated_at = ? WHERE execution = 'running'").run(new Date().toISOString());
      db.prepare("UPDATE work SET delivery = 'unknown', error = COALESCE(error, 'Response delivery awaiting outbound recovery'), updated_at = ? WHERE delivery = 'pending'").run(new Date().toISOString());
      const interrupted = db.prepare("SELECT * FROM work WHERE execution = 'interrupted'").all() as WorkRow[];
      return { queued: queued(), interrupted: interrupted.map(decode) };
    }),
    listUnresolved(userId?: string) {
      const rows = db.prepare(`SELECT * FROM work
        WHERE (execution IN ('failed', 'interrupted') OR delivery IN ('pending', 'failed', 'unknown'))
          AND (? IS NULL OR json_extract(message, '$.userId') = ?)
        ORDER BY created_at DESC LIMIT 100`).all(userId ?? null, userId ?? null) as WorkRow[];
      return rows.map(decode);
    },
    close() {
      db.close();
    },
  };
}
