import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { createCoreMemory, type CoreMemory } from "./core-memory.js";
import { listMutationHistory, rollbackMutation } from "../mutation-history.js";

describe("CoreMemory", () => {
  let tempDir: string;
  let coreMemory: CoreMemory;

  beforeEach(() => {
    tempDir = fs.mkdtempSync("/tmp/bryti-core-memory-");
    coreMemory = createCoreMemory(tempDir);
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("records append and replace revisions that survive reopening", () => {
    coreMemory.append("Preferences", "coffee");
    coreMemory.replace("Preferences", "coffee", "tea");
    const revisions = listMutationHistory(tempDir);
    expect(revisions).toHaveLength(2);
    rollbackMutation(tempDir, revisions[1].id);
    expect(createCoreMemory(tempDir).read()).toBe("## Preferences\ncoffee");
  });

  it("returns a failed update without changing memory when revision history is corrupt", () => {
    expect(coreMemory.append("Preferences", "coffee")).toEqual({ ok: true });
    fs.writeFileSync(path.join(tempDir, ".mutation-history", "revisions.json"), "broken history");

    expect(coreMemory.append("Preferences", "tea")).toMatchObject({ ok: false });
    expect(coreMemory.replace("Preferences", "coffee", "tea")).toMatchObject({ ok: false });
    expect(coreMemory.read()).toBe("## Preferences\ncoffee");
  });
  it("returns empty string for fresh file", () => {
    expect(coreMemory.read()).toBe("");
  });

  it("appends to empty file and creates section", () => {
    const result = coreMemory.append("Preferences", "Likes coffee");
    expect(result).toEqual({ ok: true });
    expect(coreMemory.read()).toBe("## Preferences\nLikes coffee");
  });

  it("appends to existing section without overwriting", () => {
    coreMemory.append("Preferences", "Likes coffee");
    coreMemory.append("Preferences", "Hates tea");

    const content = coreMemory.read();
    expect(content).toContain("## Preferences");
    expect(content).toContain("Likes coffee");
    expect(content).toContain("Hates tea");
  });

  it("creates new section when missing", () => {
    coreMemory.append("New Section", "content");
    expect(coreMemory.read()).toContain("## New Section");
  });

  it("replaces text within a section", () => {
    coreMemory.append("Preferences", "Likes coffee");

    const result = coreMemory.replace("Preferences", "coffee", "tea");
    expect(result).toEqual({ ok: true });
    expect(coreMemory.read()).toContain("Likes tea");
  });

  it("returns error when text not found", () => {
    coreMemory.append("Preferences", "Likes coffee");
    const before = coreMemory.read();

    const result = coreMemory.replace("Preferences", "nonexistent", "new");

    expect(result).toEqual({ ok: false, error: "Text not found in section 'Preferences'" });
    expect(coreMemory.read()).toBe(before);
  });

  it("returns error when section is missing", () => {
    const result = coreMemory.replace("Missing", "a", "b");
    expect(result).toEqual({ ok: false, error: "Section 'Missing' not found" });
  });

  it("returns error when append exceeds size limit", () => {
    const bigContent = "a".repeat(4097);
    const result = coreMemory.append("Preferences", bigContent);

    expect(result).toEqual({
      ok: false,
      error:
        "Core memory is full (4KB limit). Move less important information to archival memory using memory_archival_insert.",
    });
    expect(coreMemory.read()).toBe("");
  });

  it("allows replace to reach the exact byte limit with multibyte text", () => {
    coreMemory.append("Preferences", "x");
    const heading = "## Preferences\n";
    const suffix = "é";
    const fillerBytes = 4096 - Buffer.byteLength(heading, "utf8") - Buffer.byteLength(suffix, "utf8");
    const replacement = `${"a".repeat(fillerBytes)}${suffix}`;

    const result = coreMemory.replace("Preferences", "x", replacement);

    expect(result).toEqual({ ok: true });
    expect(Buffer.byteLength(coreMemory.read(), "utf8")).toBe(4096);
    expect(coreMemory.read().endsWith(suffix)).toBe(true);
  });

  it("rejects replace above the byte limit without changing existing data", () => {
    coreMemory.append("Preferences", "x");
    const before = coreMemory.read();
    const heading = "## Preferences\n";
    const suffix = "é";
    const fillerBytes = 4096 - Buffer.byteLength(heading, "utf8") - Buffer.byteLength(suffix, "utf8");
    const replacement = `${"a".repeat(fillerBytes)}${suffix}a`;

    const result = coreMemory.replace("Preferences", "x", replacement);

    expect(result).toEqual({
      ok: false,
      error:
        "Core memory is full (4KB limit). Move less important information to archival memory using memory_archival_insert.",
    });
    expect(coreMemory.read()).toBe(before);
  });

  it("persists content across instances", () => {
    coreMemory.append("Preferences", "Likes coffee");

    const newInstance = createCoreMemory(tempDir);
    expect(newInstance.read()).toBe("## Preferences\nLikes coffee");
  });

  it("operations on one section do not affect others", () => {
    coreMemory.append("Preferences", "Likes coffee");
    coreMemory.append("Projects", "Bryti");

    coreMemory.replace("Preferences", "coffee", "tea");

    const content = coreMemory.read();
    expect(content).toContain("## Preferences");
    expect(content).toContain("Likes tea");
    expect(content).toContain("## Projects");
    expect(content).toContain("Bryti");
  });

  it("stores file in the data directory", () => {
    expect(coreMemory.filePath).toBe(path.join(tempDir, "core-memory.md"));
  });
});
