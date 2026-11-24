import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

export type HealthStatus = "healthy" | "degraded" | "unhealthy" | "unknown";
export interface HealthCheck {
  status: HealthStatus;
  observedAt: string | null;
  detail: string;
  counts?: Record<string, number>;
}

const WINDOW_MS = 24 * 60 * 60 * 1000;
const LOG_BYTES = 256 * 1024;

/** Reject path traversal before opening per-user state. */
function validateUser(userId: string): void {
  if (!/^[a-zA-Z0-9_@.+-]{1,200}$/.test(userId) || userId === "." || userId === "..") {
    throw new Error("health requires a valid explicit --user-id");
  }
}

/** Never open stores that migrate, initialize, or recover state. */
function inspectDatabase(file: string, inspect: (db: Database.Database) => HealthCheck): HealthCheck {
  let db: Database.Database | undefined;
  try {
    db = new Database(file, { readonly: true, fileMustExist: true, timeout: 1000 });
    return inspect(db);
  } catch {
    return { status: "unknown", observedAt: null, detail: "Database missing, unreadable, or schema unavailable" };
  } finally {
    db?.close();
  }
}

/** Normalize only valid nonfuture timestamps; never return untrusted labels or messages. */
function timestamp(value: unknown, now: number): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || ms > now) {
    return null;
  }
  return new Date(ms).toISOString();
}

/** Inspect bounded tails of private structured diagnostics, not arbitrary application text. */
function diagnostics(dataDir: string, userId: string, now: number) {
  let lastResponse: string | null = null;
  let lastFailure: string | null = null;
  let lastAuthFailure: string | null = null;
  let lastCompaction: string | null = null;
  for (const suffix of [".1", ""]) {
    let fd: number | undefined;
    try {
      fd = fs.openSync(path.join(dataDir, "logs", `diagnostics.jsonl${suffix}`),
        fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) {
        continue;
      }
      const start = Math.max(0, stat.size - LOG_BYTES);
      const buffer = Buffer.alloc(Math.min(stat.size, LOG_BYTES));
      const length = fs.readSync(fd, buffer, 0, buffer.length, start);
      let lines = buffer.subarray(0, length).toString("utf8").split("\n");
      if (start > 0) {
        lines = lines.slice(1);
      }
      for (const line of lines) {
        try {
          const row = JSON.parse(line);
          const at = timestamp(row.timestamp, now);
          if (row.user_id !== userId || !at) {
            continue;
          }
          if (row.type === "provider_response" && Number.isInteger(row.status) && row.status >= 100 && row.status <= 599) {
            if (!lastResponse || at > lastResponse) {
              lastResponse = at;
            }
            if (row.status >= 400 && (!lastFailure || at > lastFailure)) {
              lastFailure = at;
            }
            if ([401, 403].includes(row.status) && (!lastAuthFailure || at > lastAuthFailure)) {
              lastAuthFailure = at;
            }
          }
          if (row.type === "model_response" && row.stop_reason === "error" && (!lastFailure || at > lastFailure)) {
            lastFailure = at;
          }
          if (row.type === "compaction_end" && row.aborted === false && row.has_error === false &&
              row.will_retry === false && (!lastCompaction || at > lastCompaction)) {
            lastCompaction = at;
          }
        } catch {
          // Partial, malformed, and oversized-tail records provide no evidence.
        }
      }
    } catch {
      // Missing logs are unknown, not evidence of successful operation.
    } finally {
      if (fd !== undefined) {
        fs.closeSync(fd);
      }
    }
  }
  return { lastResponse, lastFailure, lastAuthFailure, lastCompaction };
}

/** Passive local snapshot. No config, credentials, models, probes, or recovery actions. */
export function collectHealth(dataDir: string, userId: string, now = Date.now()) {
  validateUser(userId);
  const observedAt = new Date(now).toISOString();
  const logs = diagnostics(dataDir, userId, now);
  const recent = (at: string | null): boolean => {
    return at !== null && now - Date.parse(at) <= WINDOW_MS;
  };
  const checks: Record<string, HealthCheck> = {};
  checks.provider = { status: "unknown", observedAt: logs.lastResponse,
    detail: "Bounded diagnostics cannot establish current provider or authentication health" };
  if (recent(logs.lastFailure)) {
    checks.provider = { status: "degraded", observedAt: logs.lastFailure, detail: "Provider failure observed within 24 hours" };
  }
  checks.compaction = { status: "unknown", observedAt: logs.lastCompaction, detail: "No recent successful compaction metadata" };
  if (recent(logs.lastCompaction)) {
    checks.compaction = { status: "healthy", observedAt: logs.lastCompaction, detail: "Successful compaction observed within 24 hours" };
  }
  const receipts = path.join(dataDir, "work", "receipts.db");
  checks.work = inspectDatabase(receipts, (db) => {
    const counts = db.prepare(`SELECT
      COUNT(CASE WHEN execution IN ('failed', 'interrupted') THEN 1 END) AS failedOrInterrupted,
      COUNT(CASE WHEN execution IN ('failed', 'interrupted') AND julianday(updated_at) BETWEEN julianday(?) AND julianday(?) THEN 1 END) AS recentFailures,
      COUNT(CASE WHEN delivery = 'unknown' THEN 1 END) AS unknownDelivery,
      COUNT(CASE WHEN execution = 'queued' THEN 1 END) AS queued
      FROM work WHERE json_extract(message, '$.userId') = ?`).get(new Date(now - WINDOW_MS).toISOString(), observedAt, userId) as Record<string, number>;
    let status: HealthStatus = "healthy";
    if (counts.recentFailures > 0) {
      status = "degraded";
    }
    if (counts.unknownDelivery > 0) {
      status = "unhealthy";
    }
    return { status, observedAt, detail: "Failures affect severity for 24 hours; retained failures are informational", counts };
  });
  checks.effects = inspectDatabase(receipts, (db) => {
    const counts = db.prepare(`SELECT
      COUNT(CASE WHEN json_extract(record, '$.state') = 'unknown' THEN 1 END) AS unknown,
      COUNT(CASE WHEN json_extract(record, '$.state') = 'running' THEN 1 END) AS running
      FROM effects WHERE json_extract(record, '$.owner.userId') = ?`).get(userId) as Record<string, number>;
    let status: HealthStatus = "healthy";
    if (counts.unknown > 0) {
      status = "unhealthy";
    } else if (counts.running > 0) {
      status = "unknown";
    }
    return { status, observedAt, detail: "Persisted effect states, running does not prove liveness", counts };
  });
  checks.workers = inspectDatabase(receipts, (db) => {
    const counts = db.prepare(`SELECT
      COUNT(CASE WHEN json_extract(record, '$.status') = 'queued' THEN 1 END) AS queued,
      COUNT(CASE WHEN json_extract(record, '$.status') IN ('running', 'stopping') THEN 1 END) AS active,
      COUNT(CASE WHEN json_extract(record, '$.status') IN ('failed', 'timeout', 'interrupted') THEN 1 END) AS failed,
      COUNT(CASE WHEN json_extract(record, '$.status') IN ('failed', 'timeout', 'interrupted') AND
        julianday(json_extract(record, '$.completedAt')) BETWEEN julianday(?) AND julianday(?) THEN 1 END) AS recentFailures
      FROM workers WHERE json_extract(record, '$.spec.owner.userId') = ?`).get(new Date(now - WINDOW_MS).toISOString(), observedAt, userId) as Record<string, number>;
    let status: HealthStatus = "healthy";
    if (counts.recentFailures > 0) {
      status = "degraded";
    } else if (counts.active > 0 || counts.queued > 0) {
      status = "unknown";
    }
    return { status, observedAt, detail: "Persisted worker queue, not process liveness", counts };
  });
  const memory = path.join(dataDir, "users", userId, "memory.db");
  checks.projections = inspectDatabase(memory, (db) => {
    const counts = db.prepare(`SELECT COUNT(*) AS pending,
      COUNT(delivery_work_id) AS awaitingSettlement FROM projections WHERE status = 'pending'`).get() as Record<string, number>;
    const held = db.prepare("SELECT delivery_work_id AS id FROM projections WHERE status = 'pending' AND delivery_work_id IS NOT NULL LIMIT 1001").all() as Array<{ id: string }>;
    if (held.length > 1000) {
      return { status: "unknown", observedAt, detail: "Held occurrence inspection limit exceeded", counts };
    }
    if (held.length === 0) {
      return { status: "healthy", observedAt, detail: "No held occurrences", counts };
    }
    return inspectDatabase(receipts, (work) => {
      counts.failedHeldReceipts = 0;
      counts.commandOrOperatorReviews = 0;
      counts.automaticReviews = 0;
      for (const { id } of held) {
        const row = work.prepare(`SELECT execution FROM work WHERE id = ? AND json_extract(message, '$.userId') = ?`).get(id, userId) as { execution: string } | undefined;
        if (row && ["failed", "interrupted"].includes(row.execution)) {
          counts.failedHeldReceipts++;
        }
        const review = work.prepare("SELECT 1 FROM command_reviews WHERE work_id = ?").get(id);
        if (review) {
          counts.commandOrOperatorReviews++;
        }
        for (const prefix of ["work-recovery:", "work-recovery-2:", "work-recovery-3:", "recovery:"]) {
          const automatic = work.prepare(`SELECT 1 FROM work WHERE id = ? AND json_extract(message, '$.userId') = ?
            AND json_extract(message, '$.raw.type') = 'work_recovery'`).get(prefix + id, userId);
          if (automatic) {
            counts.automaticReviews++;
          }
        }
      }
      return { status: "unknown", observedAt, detail: "Held occurrences may be active, paused, or reconciled; counts do not establish recovery state", counts };
    });
  });
  checks.reflection = inspectDatabase(memory, (db) => {
    const row = db.prepare("SELECT value FROM reflection_meta WHERE key = 'last_reflection'").get() as { value: string } | undefined;
    return { status: "unknown", observedAt: timestamp(row?.value, now),
      detail: "Last processed reflection window, also advances on skipped passes; not proof of successful reflection" };
  });
  let status: HealthStatus = "healthy";
  for (const candidate of ["unknown", "degraded", "unhealthy"] as const) {
    if (Object.values(checks).some((check) => check.status === candidate)) {
      status = candidate;
    }
  }
  return { status, observedAt, mode: "passive" as const, evidenceWindowHours: 24,
    diagnosticTailBytesPerFile: LOG_BYTES, lastProviderFailureAt: logs.lastFailure,
    lastAuthFailureAt: logs.lastAuthFailure, checks };
}
