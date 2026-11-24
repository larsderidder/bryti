import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { assertMutationPath, listMutationHistory, rollbackMutation } from "./mutation-history.js";
import { createMemoryStore } from "./memory/store.js";

/** Inspect revision metadata or explicitly restore an unchanged target, without model calls. */
export function cmdHistory(dataDir: string, kind: string, action: string, revision?: string, userId?: string): void {
  if (!["files", "facts"].includes(kind) || !["list", "rollback"].includes(action)) {
    throw new Error("Use: history files|facts list|rollback [--revision <id>] [--user-id <id>]");
  }
  if (action === "rollback" && !revision) {
    throw new Error("history rollback requires --revision");
  }
  if (kind === "files") {
    if (action === "rollback") {
      rollbackMutation(dataDir, revision!);
      console.log(JSON.stringify({ restored: revision }));
    } else {
      // Sources can contain private URLs; listing never prints arbitrary provenance or contents.
      const revisions = listMutationHistory(dataDir).map(({ id, target, timestamp }) => ({ id, target, timestamp }));
      console.log(JSON.stringify({ revisions }, null, 2));
    }
    return;
  }
  if (!userId || !/^[a-zA-Z0-9_@.+-]{1,200}$/.test(userId) || userId === "." || userId === "..") {
    throw new Error("history facts requires a valid explicit --user-id");
  }
  const file = path.join(dataDir, "users", userId, "memory.db");
  assertMutationPath(file);
  if (action === "list") {
    let db: Database.Database | undefined;
    try {
      let revisions: unknown[] = [];
      if (fs.existsSync(file)) {
        db = new Database(file, { readonly: true, fileMustExist: true });
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'fact_history'").get()) {
          const owner = JSON.stringify([path.resolve(file), userId]);
          revisions = db.prepare("SELECT id, fact_id AS factId, timestamp FROM fact_history WHERE owner = ? ORDER BY sequence DESC").all(owner);
        }
      }
      console.log(JSON.stringify({ revisions }, null, 2));
    } finally {
      db?.close();
    }
    return;
  }
  if (!fs.existsSync(file)) {
    throw new Error("No archival memory database for this user");
  }
  const store = createMemoryStore(userId, dataDir);
  try {
    store.rollbackFactRevision(revision!);
    console.log(JSON.stringify({ restored: revision }));
  } finally {
    store.close();
  }
}
