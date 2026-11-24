import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { IncomingMessage } from "../channels/types.js";
import { createWorkStore, type WorkStore } from "./store.js";

const message: IncomingMessage = {
  userId: "user", channelId: "chat", platform: "telegram", text: "hello", raw: null,
};

describe("durable work receipts", () => {
  let dir: string;
  let store: WorkStore;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "bryti-work-"));
    store = createWorkStore(dir);
  });

  afterEach(() => {
    store?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("retains normalized PDF input across a restart", () => {
    const documents = [{ data: Buffer.from("%PDF-1.4").toString("base64"), mimeType: "application/pdf" as const, fileName: "report.pdf" }];
    const accepted = store.accept({ ...message, documents });
    store.close();
    store = createWorkStore(dir);
    expect(store.get(accepted.record.id)?.message.documents).toEqual(documents);
  });

  it("persists accepted work and deduplicates platform message IDs", () => {
    const first = store.accept({ ...message, messageId: "42" });
    expect(first.created).toBe(true);
    store.close();
    store = createWorkStore(dir);
    const replay = store.accept({ ...message, messageId: "42" });
    expect(replay.created).toBe(false);
    expect(replay.record.id).toBe(first.record.id);
    expect(store.queued()).toHaveLength(1);
    expect(store.accept({ ...message, channelId: "other", messageId: "42" }).created).toBe(true);
  });

  it("claims a batch atomically and never claims the same work twice", () => {
    const first = store.accept(message).record;
    const second = store.accept(message).record;
    expect(store.claim([first.id])).toBe(true);
    expect(store.claim([second.id, first.id])).toBe(false);
    expect(store.get(second.id)?.execution).toBe("queued");
  });

  it("recovers queued work but marks started work interrupted without replay", () => {
    const waiting = store.accept(message).record;
    const active = store.accept(message).record;
    store.claim([active.id]);
    store.close();
    store = createWorkStore(dir);
    const recovered = store.recover();
    expect(recovered.queued.map((entry) => entry.id)).toEqual([waiting.id]);
    expect(recovered.interrupted.map((entry) => entry.id)).toEqual([active.id]);
    expect(store.get(active.id)?.execution).toBe("interrupted");
    // Keep interrupted work discoverable if a crash prevented its recovery notice.
    expect(store.recover().interrupted.map((entry) => entry.id)).toEqual([active.id]);
  });

  it("tracks execution separately from deferred delivery", () => {
    const { id } = store.accept(message).record;
    store.claim([id]);
    store.recordDelivery([id], "pending");
    store.finish([id], "completed");
    expect(store.get(id)).toMatchObject({ execution: "completed", delivery: "pending" });
    store.recordDelivery([id], "delivered");
    expect(store.get(id)).toMatchObject({ execution: "completed", delivery: "delivered" });
  });

  it("persists quiet completion without claiming delivery or overwriting a terminal reason", () => {
    const { id } = store.accept({ ...message, raw: { type: "cron" } }).record;
    store.claim([id]);
    expect(() => store.finish([id], "failed", undefined, "explicit_silent_reply")).toThrow(/completed/);
    store.finish([id], "completed", undefined, "explicit_silent_reply");
    store.finish([id], "completed");
    store.close();
    store = createWorkStore(dir);
    store.recover();
    expect(store.get(id)).toMatchObject({ execution: "completed", delivery: "none", quietCompletionReason: "explicit_silent_reply" });
    expect(store.getResponse(id)).toBeNull();
    expect(store.queued()).toEqual([]);
  });

  it("migrates old receipts without inventing quiet reasons and reopens idempotently", () => {
    store.close();
    const db = new Database(path.join(dir, "work", "receipts.db"));
    try {
      db.exec(`DROP TABLE work;
        CREATE TABLE work (id TEXT PRIMARY KEY, message TEXT NOT NULL,
          execution TEXT NOT NULL DEFAULT 'queued', delivery TEXT NOT NULL DEFAULT 'none',
          error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
      const insert = db.prepare("INSERT INTO work VALUES (?, ?, ?, ?, NULL, ?, ?)");
      for (const execution of ["queued", "completed", "failed", "interrupted"]) {
        insert.run(execution, JSON.stringify(message), execution, "none", "2026-01-01", "2026-01-01");
      }
    } finally {
      db.close();
    }
    store = createWorkStore(dir);
    store.close();
    store = createWorkStore(dir);
    for (const execution of ["queued", "completed", "failed", "interrupted"]) {
      expect(store.get(execution)).toMatchObject({ execution, delivery: "none", message });
      expect(store.get(execution)?.quietCompletionReason).toBeUndefined();
    }
    store.claim(["queued"]);
    store.finish(["queued"], "completed", undefined, "explicit_silent_reply");
    store.close();
    store = createWorkStore(dir);
    expect(store.get("queued")?.quietCompletionReason).toBe("explicit_silent_reply");
  });

  it("does not turn interrupted execution into success on a late completion", () => {
    const { id } = store.accept(message).record;
    store.claim([id]);
    store.finish([id], "interrupted");
    store.finish([id], "completed");
    expect(store.get(id)?.execution).toBe("interrupted");
  });

  it("retains read-only failure evidence without rewriting the original outcome", () => {
    const { id } = store.accept(message).record;
    store.claim([id]);
    expect(() => store.recordReadOnlyFailure([id], ["entry-1"])).toThrow(/failed|interrupted/i);
    store.finish([id], "interrupted", "Provider timed out");
    store.recordReadOnlyFailure([id], ["entry-1"]);
    store.close();
    store = createWorkStore(dir);
    expect(store.hasReadOnlyFailure(id)).toBe(true);
    expect(store.get(id)).toMatchObject({ execution: "interrupted", error: "Provider timed out" });
    expect(store.hasReadOnlyFailure("legacy")).toBe(false);
    expect(() => store.recordReadOnlyFailure([id], [])).toThrow(/evidence/i);
  });

  it("does not persist raw platform objects or untrusted receipt aliases", () => {
    const record = store.accept({ ...message, raw: { type: "message", private: "platform-data" }, workIds: ["other"] }).record;
    expect(record.message.raw).toBeNull();
    expect(record.message.workIds).toEqual([record.id]);
  });

  it("rejects identity reuse for a different owner or destination", () => {
    store.accept({ ...message, workId: "occurrence:42" });
    expect(() => store.accept({ ...message, workId: "occurrence:42", userId: "another" })).toThrow("identity");
  });

  it("retains interrupted work as visible even if its notification fails", () => {
    const { id } = store.accept(message).record;
    store.claim([id]);
    store.recover();
    expect(store.listUnresolved().map((record) => record.id)).toContain(id);
  });

  it("marks response handoff gaps unknown on restart until a delivery record confirms them", () => {
    const { id } = store.accept(message).record;
    store.claim([id]);
    store.recordDelivery([id], "pending");
    store.finish([id], "completed");
    store.recover();
    expect(store.get(id)).toMatchObject({ execution: "completed", delivery: "unknown" });
    store.recordDelivery([id], "delivered");
    expect(store.get(id)?.delivery).toBe("delivered");
  });

  it("does not let a recovered failed voice attempt overwrite a delivered text fallback", () => {
    const { id } = store.accept(message).record;
    store.recordDelivery([id], "delivered");
    store.recordDelivery([id], "failed");
    store.recordDelivery([id], "pending");
    expect(store.get(id)?.delivery).toBe("delivered");
  });
});
