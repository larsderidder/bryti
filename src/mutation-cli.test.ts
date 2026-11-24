import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cmdHistory } from "./mutation-cli.js";
import { reviseCoreMemory, listMutationHistory } from "./mutation-history.js";
import { createMemoryStore } from "./memory/store.js";

describe("operator revision history", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "bryti-history-cli-"));
    vi.spyOn(console, "log").mockImplementation(() => {
      // Keep operator output local to the assertions.
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("lists empty file and fact history without creating state", () => {
    cmdHistory(dir, "files", "list");
    cmdHistory(dir, "facts", "list", undefined, "u");
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(console.log).toHaveBeenLastCalledWith(JSON.stringify({ revisions: [] }, null, 2));
  });

  it("lists file metadata without content and rolls back the exact revision", () => {
    reviseCoreMemory(dir, "private memory contents");
    const revision = listMutationHistory(dir)[0];
    cmdHistory(dir, "files", "list");
    const output = vi.mocked(console.log).mock.calls.at(-1)![0];
    expect(output).toContain(revision.id);
    expect(output).not.toContain("private memory contents");
    cmdHistory(dir, "files", "rollback", revision.id);
    expect(fs.existsSync(path.join(dir, "core-memory.md"))).toBe(false);
  });

  it("lists and restores only the explicit fact owner", () => {
    const store = createMemoryStore("u", dir);
    const fact = store.addFact("private fact", "test", null);
    expect(store.searchKeyword("private fact", 10)).toMatchObject([{ id: fact }]);
    const revision = store.listFactHistory()[0].id;
    store.close();
    cmdHistory(dir, "facts", "list", undefined, "u");
    const output = vi.mocked(console.log).mock.calls.at(-1)![0];
    expect(output).toContain(revision);
    expect(output).not.toContain("private fact");
    expect(() => cmdHistory(dir, "facts", "rollback", revision, "other")).toThrow(/database/);
    cmdHistory(dir, "facts", "rollback", revision, "u");
    const restored = createMemoryStore("u", dir);
    try {
      expect(restored.searchKeyword("private fact", 10)).toEqual([]);
    } finally {
      restored.close();
    }
  });

  it("rejects absent revisions, invalid commands, and unsafe owners", () => {
    expect(() => cmdHistory(dir, "files", "rollback")).toThrow(/revision/);
    expect(() => cmdHistory(dir, "anything", "list")).toThrow(/Use:/);
    expect(() => cmdHistory(dir, "facts", "list")).toThrow(/explicit/);
    expect(() => cmdHistory(dir, "facts", "list", undefined, "../u")).toThrow(/explicit/);
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});
