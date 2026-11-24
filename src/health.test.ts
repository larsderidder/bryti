import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { collectHealth } from "./health.js";
import { createWorkStore } from "./work/store.js";
import { createProjectionStore } from "./projection/store.js";
import { createCommandStore } from "./work/commands.js";
import { EffectStore } from "./work/effects.js";
import { WorkerStore } from "./workers/store.js";

const NOW = Date.parse("2026-11-23T12:00:00Z");
const AT = "2026-11-23T11:00:00.000Z";
let dir: string;

function log(rows: unknown[], suffix = ""): void {
  fs.mkdirSync(path.join(dir, "logs"), { recursive: true });
  fs.writeFileSync(path.join(dir, "logs", `diagnostics.jsonl${suffix}`), rows.map((row) => {
    return JSON.stringify(row);
  }).join("\n") + "\n");
}

describe("passive health", () => {
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "bryti-health-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("does not create missing state or report absence as healthy", () => {
    const report = collectHealth(dir, "u", NOW);
    expect(report.status).toBe("unknown");
    expect(Object.values(report.checks).every((check) => check.status === "unknown")).toBe(true);
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(() => collectHealth(dir, "../other", NOW)).toThrow(/user-id/);
  });

  it("only emits safe scoped evidence from bounded structured logs", () => {
    log([
      { user_id: "other", timestamp: AT, type: "provider_response", status: 403 },
      { user_id: "u", timestamp: AT, type: "provider_response", status: 401, message: "PRIVATE MESSAGE", provider: "PRIVATE LABEL" },
      { user_id: "u", timestamp: AT, type: "compaction_end", aborted: false, has_error: false, will_retry: false },
      { user_id: "u", timestamp: "2030-01-01", type: "provider_response", status: 503 },
    ], ".1");
    const report = collectHealth(dir, "u", NOW);
    expect(report.checks.provider.status).toBe("degraded");
    expect(report.lastAuthFailureAt).toBe(AT);
    expect(report.checks.compaction.status).toBe("healthy");
    expect(JSON.stringify(report)).not.toContain("PRIVATE");
    expect(collectHealth(dir, "u", NOW + 2 * 86400000).checks.compaction.status).toBe("unknown");
    expect(collectHealth(dir, "u", NOW + 2 * 86400000).checks.provider.status).toBe("unknown");
  });

  it("ignores evidence outside the log tail and malformed records", () => {
    log([{ user_id: "u", timestamp: AT, type: "provider_response", status: 401 }]);
    fs.appendFileSync(path.join(dir, "logs", "diagnostics.jsonl"), "x".repeat(300000) + "\nnull\n{broken\n");
    expect(collectHealth(dir, "u", NOW).lastAuthFailureAt).toBeNull();
  });

  it("reads real receipt schemas without mutations and isolates ownership", () => {
    const work = createWorkStore(dir);
    const projections = createProjectionStore("u", dir);
    const commands = createCommandStore(dir);
    const effects = new EffectStore(dir);
    const workers = new WorkerStore(dir);
    try {
      work.accept({ userId: "u", platform: "telegram", channelId: "chat", text: "PRIVATE REQUEST", workId: "failed" });
      work.claim(["failed"]);
      const owner = { userId: "u", platform: "telegram", channelId: "chat", text: "PRIVATE REQUEST", workId: "failed" };
      const effect = effects.accept(owner, "call", "file_write", {}, "implementation").receipt;
      workers.accept("identity", { task: "PRIVATE TASK", toolNames: [], timeoutMs: 1000, owner }, "test/model");
      work.accept({ ...owner, workId: "work-recovery:failed", raw: { type: "work_recovery" } });
      work.finish(["failed"], "failed", "PRIVATE ERROR");
      const projection = projections.add({ summary: "PRIVATE SUMMARY", resolution: "exact" });
      projections.markDeliveryWork(projection, "failed");
      const db = new Database(path.join(dir, "work", "receipts.db"));
      db.prepare("UPDATE work SET delivery = 'unknown' WHERE id = ?").run("failed");
      db.prepare("UPDATE effects SET record = json_set(record, '$.state', 'unknown') WHERE id = ?").run(effect.id);
      db.prepare("UPDATE work SET updated_at = ? WHERE id = ?").run(AT, "failed");
      db.close();
      const file = path.join(dir, "work", "receipts.db");
      const before = fs.readFileSync(file);
      const report = collectHealth(dir, "u", NOW);
      expect(report.status).toBe("unhealthy");
      expect(report.checks.work.counts).toMatchObject({ failedOrInterrupted: 1, unknownDelivery: 1 });
      expect(report.checks.effects.counts?.unknown).toBe(1);
      expect(report.checks.workers.counts?.queued).toBe(1);
      expect(report.checks.projections.counts?.failedHeldReceipts).toBe(1);
      expect(report.checks.projections.counts?.automaticReviews).toBe(1);
      expect(report.checks.projections.counts?.commandOrOperatorReviews).toBe(0);
      expect(report.checks.projections.status).toBe("unknown");
      const stale = collectHealth(dir, "u", NOW + 2 * 86400000);
      expect(stale.checks.work.counts?.recentFailures).toBe(0);
      expect(stale.checks.work.counts?.failedOrInterrupted).toBe(1);
      expect(JSON.stringify(report)).not.toContain("PRIVATE");
      expect(collectHealth(dir, "other", NOW).checks.work.counts?.unknownDelivery).toBe(0);
      expect(fs.readFileSync(file)).toEqual(before);
    } finally {
      workers.close();
      effects.close();
      commands.close();
      projections.close();
      work.close();
    }
  });

  it("keeps historical failures informational instead of permanently degraded", () => {
    const work = createWorkStore(dir);
    const workers = new WorkerStore(dir);
    try {
      const owner = { userId: "u", platform: "telegram", channelId: "chat", text: "task", workId: "old" };
      work.accept(owner);
      work.claim(["old"]);
      work.finish(["old"], "failed");
      const worker = workers.accept("old-worker", { task: "task", toolNames: [], timeoutMs: 1000, owner }, "test/model");
      workers.finish(worker.workerId, "failed", null);
      const db = new Database(path.join(dir, "work", "receipts.db"));
      db.prepare("UPDATE work SET updated_at = ?").run(AT);
      db.prepare("UPDATE workers SET record = json_set(record, '$.completedAt', ?)").run(AT);
      db.close();
      const fresh = collectHealth(dir, "u", NOW);
      expect(fresh.checks.work.status).toBe("degraded");
      expect(fresh.checks.workers.status).toBe("degraded");
      const stale = collectHealth(dir, "u", NOW + 2 * 86400000);
      expect(stale.checks.work.status).toBe("healthy");
      expect(stale.checks.workers.status).toBe("healthy");
      expect(stale.checks.work.counts?.failedOrInterrupted).toBe(1);
      expect(stale.checks.workers.counts?.failed).toBe(1);
    } finally {
      workers.close();
      work.close();
    }
  });
  it("does not call a skipped reflection pass successful", () => {
    fs.mkdirSync(path.join(dir, "users", "u"), { recursive: true });
    const db = new Database(path.join(dir, "users", "u", "memory.db"));
    db.exec("CREATE TABLE reflection_meta (key TEXT PRIMARY KEY, value TEXT)");
    db.prepare("INSERT INTO reflection_meta VALUES ('last_reflection', ?)").run(AT);
    db.close();
    expect(collectHealth(dir, "u", NOW).checks.reflection).toMatchObject({ status: "unknown", observedAt: AT });
  });
});
