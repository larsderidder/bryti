import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import lockfile from "proper-lockfile";
import { writeJsonAtomic } from "./durable-file.js";

export type MutationTarget = { kind: "core" } | { kind: "skill"; name: string };
export interface SnapshotFile {
  name: string;
  data: string;
  mode: number;
}
export type MutationSnapshot = SnapshotFile[] | null;
export interface MutationRevision {
  id: string;
  owner: string;
  target: MutationTarget;
  source: string;
  timestamp: number;
  before: MutationSnapshot;
  after: MutationSnapshot;
  state: "prepared" | "applied" | "rolled_back";
}
const MAX_SNAPSHOT = 1024 * 1024;
const MAX_HISTORY = 16 * 1024 * 1024;

/** Reject links in every existing path component, including ancestors. */
export function assertMutationPath(file: string): void {
  const absolute = path.resolve(file);
  let current = path.parse(absolute).root;
  for (const part of absolute.slice(current.length).split(path.sep)) {
    current = path.join(current, part);
    try {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) {
        throw new Error("Unsafe mutation path");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
  }
}

function targetPath(root: string, target: MutationTarget): string {
  if (target.kind === "core") {
    return path.join(root, "core-memory.md");
  }
  if (target.kind !== "skill" || !/^[a-z0-9_-]+$/.test(target.name)) {
    throw new Error("Invalid mutation target");
  }
  return path.join(root, "skills", target.name);
}

/** Capture all regular files and empty directories, with bounded binary contents. */
export function captureMutationSnapshot(file: string): MutationSnapshot {
  assertMutationPath(file);
  if (!fs.existsSync(file)) {
    return null;
  }
  const files: SnapshotFile[] = [];
  let bytes = 0;
  function visit(current: string, name: string): void {
    assertMutationPath(current);
    const stat = fs.lstatSync(current);
    if (files.length >= 128) {
      throw new Error("Mutation snapshot exceeds 128 entries");
    }
    if (stat.isDirectory()) {
      files.push({ name: `${name}/`, data: "", mode: stat.mode & 0o777 });
      for (const entry of fs.readdirSync(current).sort()) {
        visit(path.join(current, entry), path.posix.join(name, entry));
      }
    } else {
      bytes += stat.size;
      if (bytes > MAX_SNAPSHOT) {
        throw new Error("Mutation snapshot exceeds 1 MiB");
      }
      files.push({ name, data: fs.readFileSync(current).toString("base64"), mode: stat.mode & 0o777 });
    }
  }
  visit(file, "");
  return files;
}

function validateSnapshot(snapshot: MutationSnapshot, target: MutationTarget): void {
  if (snapshot === null) {
    return;
  }
  if (!Array.isArray(snapshot) || snapshot.length > 128 || JSON.stringify(snapshot).length > MAX_SNAPSHOT * 2) {
    throw new Error("Invalid mutation snapshot");
  }
  const names = new Set<string>();
  let bytes = 0;
  for (const entry of snapshot) {
    if (typeof entry.name !== "string" || typeof entry.data !== "string" ||
        !Number.isInteger(entry.mode) || entry.mode < 0 || entry.mode > 0o777 ||
        entry.name.includes("\\") || entry.name.startsWith("/") && entry.name !== "/" ||
        entry.name.split("/").some((part) => part === "." || part === "..") || names.has(entry.name) ||
        Buffer.from(entry.data, "base64").toString("base64") !== entry.data) {
      throw new Error("Invalid mutation snapshot entry");
    }
    names.add(entry.name);
    bytes += Buffer.from(entry.data, "base64").length;
    if (bytes > MAX_SNAPSHOT || entry.name.includes("\0") ||
        entry.name !== "" && entry.name !== "/" && path.posix.normalize(entry.name) !== entry.name ||
        entry.name.endsWith("/") && entry.data !== "") {
      throw new Error("Invalid mutation snapshot bounds or path");
    }
  }
  if (target.kind === "core" && (snapshot.length !== 1 || snapshot[0].name !== "")) {
    throw new Error("Invalid core snapshot");
  }
  if (target.kind === "skill" && !names.has("/")) {
    throw new Error("Invalid skill snapshot");
  }
  if (target.kind === "skill") {
    for (const entry of snapshot) {
      if (entry.name === "/") {
        continue;
      }
      const clean = entry.name.replace(/\/$/, "");
      if (!clean || names.has(clean) && names.has(`${clean}/`)) {
        throw new Error("Conflicting skill snapshot paths");
      }
      const parent = path.posix.dirname(clean);
      if (parent !== "." && !names.has(`${parent}/`)) {
        throw new Error("Missing skill snapshot directory");
      }
    }
  }
}

function historyPath(root: string): string {
  return path.join(root, ".mutation-history", "revisions.json");
}

function load(root: string): MutationRevision[] {
  const file = historyPath(root);
  assertMutationPath(file);
  if (!fs.existsSync(file)) {
    return [];
  }
  if (fs.statSync(file).size > MAX_HISTORY) {
    throw new Error("Mutation history exceeds limit");
  }
  const envelope = JSON.parse(fs.readFileSync(file, "utf8"));
  if (typeof envelope.payload !== "string" || checksum(envelope.payload) !== envelope.hash) {
    throw new Error("Corrupt mutation history");
  }
  const rows: MutationRevision[] = JSON.parse(envelope.payload);
  if (!Array.isArray(rows) || rows.length > 20) {
    throw new Error("Invalid mutation history");
  }
  for (const row of rows) {
    if (row.owner !== root || typeof row.id !== "string" || !row.target ||
        !["prepared", "applied", "rolled_back"].includes(row.state)) {
      throw new Error("Mutation owner mismatch");
    }
    targetPath(root, row.target);
    validateSnapshot(row.before, row.target);
    validateSnapshot(row.after, row.target);
  }
  return rows;
}

function checksum(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function snapshotHash(snapshot: MutationSnapshot): string {
  if (snapshot === null) {
    return checksum("null");
  }
  const ordered = [...snapshot].sort(compareSnapshotFiles);
  return checksum(JSON.stringify(ordered.map(({ name, data, mode }) => [name, data, mode])));
}

function compareSnapshotFiles(a: SnapshotFile, b: SnapshotFile): number {
  if (a.name < b.name) {
    return -1;
  }
  if (a.name > b.name) {
    return 1;
  }
  return 0;
}

function save(root: string, rows: MutationRevision[]): void {
  while (rows.length > 20 || JSON.stringify(rows).length > MAX_HISTORY / 2) {
    rows.shift();
  }
  const payload = JSON.stringify(rows);
  const file = historyPath(root);
  writeJsonAtomic(file, { payload, hash: checksum(payload) });
}

function locked<T>(root: string, action: () => T): T {
  assertMutationPath(root);
  const dir = path.dirname(historyPath(root));
  assertMutationPath(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const release = lockfile.lockSync(dir, { stale: 60_000, realpath: false });
  try {
    return action();
  } finally {
    release();
  }
}

function apply(file: string, snapshot: MutationSnapshot): void {
  assertMutationPath(file);
  // Stage first. If replacement fails, the original remains available for restoration.
  const temporary = `${file}.mutation-stage`;
  const backup = `${file}.mutation-backup`;
  assertMutationPath(temporary);
  assertMutationPath(backup);
  if (fs.existsSync(temporary) || fs.existsSync(backup)) {
    throw new Error("Unsettled mutation staging files");
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let moved = false;
  try {
    if (snapshot !== null) {
      for (const entry of snapshot) {
        const destination = path.join(temporary, entry.name);
        if (entry.name.endsWith("/")) {
          fs.mkdirSync(destination, { recursive: true, mode: 0o700 });
        } else {
          const fd = fs.openSync(destination, "wx", entry.mode);
          try {
            fs.writeFileSync(fd, Buffer.from(entry.data, "base64"));
            fs.fchmodSync(fd, entry.mode);
            fs.fsyncSync(fd);
          } finally {
            fs.closeSync(fd);
          }
        }
      }
      for (const entry of [...snapshot].reverse()) {
        if (entry.name.endsWith("/")) {
          const fd = fs.openSync(path.join(temporary, entry.name), "r");
          try {
            fs.fchmodSync(fd, entry.mode);
            fs.fsyncSync(fd);
          } finally {
            fs.closeSync(fd);
          }
        }
      }
    }
    if (fs.existsSync(file)) {
      fs.renameSync(file, backup);
      moved = true;
    }
    if (snapshot !== null) {
      fs.renameSync(temporary, file);
    }
  } catch (error) {
    if (moved) {
      fs.renameSync(backup, file);
    }
    throw error;
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
  fs.rmSync(backup, { recursive: true, force: true });
  const directory = fs.openSync(path.dirname(file), "r");
  try {
    fs.fsyncSync(directory);
  } finally {
    fs.closeSync(directory);
  }
}

function recordMutation(root: string, target: MutationTarget,
  update: (before: MutationSnapshot) => MutationSnapshot, source: string): string {
  root = path.resolve(root);
  return locked(root, () => {
    const file = targetPath(root, target);
    const rows = load(root);
    if (rows.some((row) => row.state === "prepared")) {
      throw new Error("Unsettled mutation requires operator review");
    }
    const before = captureMutationSnapshot(file);
    validateSnapshot(before, target);
    const after = update(before);
    validateSnapshot(after, target);
    const id = randomUUID();
    const row: MutationRevision = { id, owner: root, target, source: source.slice(0, 1024), timestamp: Date.now(), before, after, state: "prepared" };
    rows.push(row);
    save(root, rows);
    apply(file, after);
    row.state = "applied";
    save(root, rows);
    return id;
  });
}

/** List bounded provenance without exposing saved file contents. */
export function listMutationHistory(root: string): Omit<MutationRevision, "before" | "after">[] {
  root = path.resolve(root);
  return load(root).map(({ before: _before, after: _after, ...metadata }) => metadata);
}

/** Restore the before image only when the current complete state still matches. */
export function rollbackMutation(root: string, id: string): void {
  root = path.resolve(root);
  locked(root, () => {
    const rows = load(root);
    const row = rows.find((entry) => entry.id === id);
    if (!row) {
      throw new Error("Mutation revision not found");
    }
    const file = targetPath(root, row.target);
    const current = captureMutationSnapshot(file);
    if (row.state === "prepared" && snapshotHash(current) === snapshotHash(row.before)) {
      row.state = "rolled_back";
      save(root, rows);
      return;
    }
    if (row.state === "rolled_back" || snapshotHash(current) !== snapshotHash(row.after)) {
      throw new Error("Mutation target has intervening changes");
    }
    const undo: MutationRevision = {
      id: randomUUID(), owner: root, target: row.target, source: `rollback:${id}`,
      timestamp: Date.now(), before: current, after: row.before, state: "prepared",
    };
    rows.push(undo);
    save(root, rows);
    apply(file, row.before);
    row.state = "rolled_back";
    undo.state = "applied";
    save(root, rows);
  });
}

/** Save a bounded core revision, retaining the existing file permissions. */
export function reviseCoreMemory(root: string, content: string, expected?: string): string {
  return recordMutation(root, { kind: "core" }, (previous) => {
    let current = "";
    if (previous) {
      current = Buffer.from(previous[0].data, "base64").toString("utf8");
    }
    if (expected !== undefined && current !== expected) {
      throw new Error("Core memory has intervening changes");
    }
    let mode = 0o600;
    if (previous) {
      mode = previous[0].mode;
    }
    return [{ name: "", data: Buffer.from(content).toString("base64"), mode }];
  }, "core-memory");
}

/** Install files while preserving unrelated existing skill files. */
export function reviseSkill(root: string, name: string, files: SnapshotFile[], source: string): string {
  const target: MutationTarget = { kind: "skill", name };
  return recordMutation(root, target, (previous) => {
    const merged = new Map((previous ?? []).map((entry) => [entry.name, entry]));
    for (const entry of files) {
      merged.set(entry.name, entry);
    }
    return [...merged.values()].sort(compareSnapshotFiles);
  }, source);
}
