import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { captureMutationSnapshot, listMutationHistory, reviseCoreMemory, reviseSkill, rollbackMutation } from "./mutation-history.js";

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "mutation-history-"));
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("file mutation revisions", () => {
  it("restores a missing core file and exact previous bytes", () => {
    const first = reviseCoreMemory(root, "first");
    const second = reviseCoreMemory(root, "second");
    rollbackMutation(root, second);
    expect(fs.readFileSync(path.join(root, "core-memory.md"), "utf8")).toBe("first");
    rollbackMutation(root, first);
    expect(fs.existsSync(path.join(root, "core-memory.md"))).toBe(false);
    expect(listMutationHistory(root).filter((row) => row.state === "rolled_back")).toHaveLength(2);
    const undo = listMutationHistory(root).at(-1)!;
    expect(undo.source).toBe(`rollback:${first}`);
    rollbackMutation(root, undo.id);
    expect(fs.readFileSync(path.join(root, "core-memory.md"), "utf8")).toBe("first");
  });

  it("restores whole skill trees including binary files and unrelated retained files", () => {
    const source = path.join(root, "source");
    fs.mkdirSync(path.join(source, "Z-dir"), { recursive: true });
    fs.writeFileSync(path.join(source, "Z-dir", "x"), Buffer.from([0, 255]));
    fs.writeFileSync(path.join(source, "a-file"), "before");
    const first = reviseSkill(root, "sample", captureMutationSnapshot(source)!, "local");
    const second = reviseSkill(root, "sample", [
      { name: "/", data: "", mode: 0o755 },
      { name: "a-file", data: Buffer.from("after").toString("base64"), mode: 0o644 },
    ], "local");
    expect(fs.readFileSync(path.join(root, "skills/sample/Z-dir/x"))).toEqual(Buffer.from([0, 255]));
    rollbackMutation(root, second);
    expect(fs.readFileSync(path.join(root, "skills/sample/a-file"), "utf8")).toBe("before");
    rollbackMutation(root, first);
    expect(fs.existsSync(path.join(root, "skills/sample"))).toBe(false);
  });

  it("rejects intervening files, links, corrupt history and copied ownership", () => {
    const id = reviseCoreMemory(root, "original");
    const file = path.join(root, "core-memory.md");
    fs.writeFileSync(file, "external edit");
    expect(() => rollbackMutation(root, id)).toThrow("intervening");
    fs.unlinkSync(file);
    fs.symlinkSync(path.join(root, "outside"), file);
    expect(() => rollbackMutation(root, id)).toThrow("Unsafe");
    const other = path.join(root, "other");
    fs.mkdirSync(path.join(other, ".mutation-history"), { recursive: true });
    const history = path.join(root, ".mutation-history/revisions.json");
    fs.copyFileSync(history, path.join(other, ".mutation-history/revisions.json"));
    expect(() => listMutationHistory(other)).toThrow("owner");
    fs.writeFileSync(history, "{}");
    expect(() => listMutationHistory(root)).toThrow("Corrupt");
  });

  it("bounds revision count and rejects oversized captures without changing targets", () => {
    for (let index = 0; index < 25; index++) {
      reviseCoreMemory(root, String(index));
    }
    expect(listMutationHistory(root)).toHaveLength(20);
    expect(fs.statSync(path.join(root, ".mutation-history/revisions.json")).mode & 0o777).toBe(0o600);
    expect(() => reviseCoreMemory(root, "x".repeat(2 * 1024 * 1024))).toThrow("snapshot");
    expect(fs.readFileSync(path.join(root, "core-memory.md"), "utf8")).toBe("24");
  });

  it("rejects live locks and recovers stale process locks", () => {
    reviseCoreMemory(root, "before");
    const lock = path.join(root, ".mutation-history.lock");
    fs.mkdirSync(lock);
    expect(() => reviseCoreMemory(root, "blocked")).toThrow();
    const past = new Date(Date.now() - 120_000);
    fs.utimesSync(lock, past, past);
    reviseCoreMemory(root, "after");
    expect(fs.readFileSync(path.join(root, "core-memory.md"), "utf8")).toBe("after");
    expect(fs.existsSync(lock)).toBe(false);
  });

  it("checks the expected core contents under the mutation lock", () => {
    reviseCoreMemory(root, "external");
    expect(() => reviseCoreMemory(root, "overwrite", "stale")).toThrow("intervening");
    expect(listMutationHistory(root)).toHaveLength(1);
  });
  it("keeps before images on failed replacement and does not report success", () => {
    reviseCoreMemory(root, "before");
    const rename = fs.renameSync;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(from).endsWith(".mutation-stage")) {
        throw new Error("injected replacement failure");
      }
      rename(from, to);
    });
    expect(() => reviseCoreMemory(root, "after")).toThrow("injected");
    expect(fs.readFileSync(path.join(root, "core-memory.md"), "utf8")).toBe("before");
    expect(listMutationHistory(root).at(-1)?.state).toBe("prepared");
    vi.restoreAllMocks();
    const failed = listMutationHistory(root).at(-1)!;
    expect(() => reviseCoreMemory(root, "another")).toThrow("Unsettled");
    rollbackMutation(root, failed.id);
    reviseCoreMemory(root, "settled");
    expect(fs.readFileSync(path.join(root, "core-memory.md"), "utf8")).toBe("settled");
  });
});
