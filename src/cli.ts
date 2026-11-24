#!/usr/bin/env node
// Load .env from cwd or data dir (whichever exists)
import { existsSync } from "node:fs";
try {
  if (process.argv[2] === "health") {
    // Passive inspection never loads credentials from environment files.
  } else if (existsSync(".env")) {
    process.loadEnvFile(".env");
  } else {
    // Defer full resolution until after imports, but try common locations
    const xdg = process.env.XDG_CONFIG_HOME || (process.env.HOME + "/.config");
    const dataEnv = process.env.BRYTI_DATA_DIR
      ? process.env.BRYTI_DATA_DIR + "/.env"
      : xdg + "/bryti/.env";
    if (existsSync(dataEnv)) {
      process.loadEnvFile(dataEnv);
    }
  }
} catch { /* not present, fine */ }

/**
 * Bryti CLI. Starts the server or runs management commands.
 *
 * `bryti` (no args) or `bryti serve` starts the server.
 * `bryti <command>` runs a management command. Management commands bypass
 * the running application and read/write SQLite directly (safe to run
 * while the server is running, thanks to WAL mode).
 *
 * See `bryti help` for full command listing.
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { loadConfig, resolveDataDir as defaultDataDir, type Config } from "./config.js";
import { runReflection } from "./projection/index.js";
import { createInviteStore } from "./web-e2ee/invite-store.js";
import { createGoogleAccountStore, startGoogleLogin } from "./integrations/google-auth.js";
import { googleClient } from "./integrations/google-tools.js";
import { createProjectionStore } from "./projection/store.js";
import { createWorkStore } from "./work/store.js";
import { inspectWorkRecovery, reconcileWorkAsOperator } from "./work/recovery.js";
import { collectHealth } from "./health.js";
import { cmdHistory } from "./mutation-cli.js";

/** Explicit user scope prevents silently inspecting a configured default user. */
export function cmdHealth(dataDir: string, userId: string | undefined, json = false): void {
  if (!userId || userId.startsWith("--")) {
    throw new Error("health requires an explicit --user-id");
  }
  const report = collectHealth(dataDir, userId);
  if (json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  console.log(`Health: ${report.status} (passive, ${report.observedAt})`);
  console.log(`Provider failure: ${report.lastProviderFailureAt ?? "unknown"}; auth failure: ${report.lastAuthFailureAt ?? "unknown"}`);
  for (const [name, check] of Object.entries(report.checks)) {
    let counts = "";
    if (check.counts) {
      counts = ` ${JSON.stringify(check.counts)}`;
    }
    console.log(`${name}: ${check.status}, ${check.observedAt ?? "unknown"}. ${check.detail}${counts}`);
  }
}

// ---------------------------------------------------------------------------
// Version
// ---------------------------------------------------------------------------

const VERSION = JSON.parse(
  fs.readFileSync(new URL("../package.json", import.meta.url), "utf-8"),
).version as string;

// ---------------------------------------------------------------------------
// Arg parsing helpers
// ---------------------------------------------------------------------------

const argv = process.argv.slice(2);

function flag(name: string): boolean {
  return argv.includes(name);
}

function opt(name: string, fallback?: string): string | undefined {
  const idx = argv.indexOf(name);
  return idx !== -1 ? argv[idx + 1] : fallback;
}

function positional(afterFlags: number): string | undefined {
  const nonFlags = argv.filter((a) => !a.startsWith("--"));
  return nonFlags[afterFlags];
}

// ---------------------------------------------------------------------------
// Config / environment
// ---------------------------------------------------------------------------

function resolveDataDir(): string {
  return opt("--data-dir") ?? defaultDataDir();
}

function resolveUserId(_dataDir: string): string {
  if (opt("--user-id")) return opt("--user-id")!;
  if (process.env.BRYTI_USER_ID) return process.env.BRYTI_USER_ID;
  try {
    const config = loadConfig();
    const first = config.telegram.allowed_users[0];
    if (first) return String(first);
  } catch {
    // Config may not exist yet
  }
  return "default-user";
}

// ---------------------------------------------------------------------------
// Display helpers
// ---------------------------------------------------------------------------

function hr(char = "─", width = 60): string {
  return char.repeat(width);
}

function section(title: string): void {
  console.log("\n" + hr());
  console.log(`  ${title}`);
  console.log(hr());
}

function truncate(text: string, max = 200): string {
  return text.length > max ? text.slice(0, max) + "…" : text;
}

// ---------------------------------------------------------------------------
// Command: memory core
// ---------------------------------------------------------------------------

function cmdMemoryCore(dataDir: string): void {
  section("CORE MEMORY");
  const corePath = path.join(dataDir, "core-memory.md");
  if (!fs.existsSync(corePath)) {
    console.log("  (no core-memory.md)");
    return;
  }
  const content = fs.readFileSync(corePath, "utf-8").trim();
  console.log(content || "  (empty)");
}

// ---------------------------------------------------------------------------
// Command: memory projections
// ---------------------------------------------------------------------------

function cmdMemoryProjections(dataDir: string, userId: string, showAll: boolean): void {
  section("PROJECTIONS");

  const dbPath = path.join(dataDir, "users", userId, "memory.db");
  if (!fs.existsSync(dbPath)) {
    console.log("  (no memory.db)");
    return;
  }

  const db = new Database(dbPath, { readonly: true });
  const where = showAll ? "" : "WHERE status = 'pending'";
  const rows = db.prepare(
    `SELECT id, summary, raw_when, resolved_when, resolution, context, status, created_at
     FROM projections ${where}
     ORDER BY
       CASE status WHEN 'pending' THEN 0 ELSE 1 END,
       CASE WHEN resolved_when IS NULL THEN 1 ELSE 0 END,
       resolved_when ASC`,
  ).all() as Array<Record<string, string>>;
  db.close();

  if (rows.length === 0) {
    console.log("  (no projections)");
    return;
  }

  const statusIcon: Record<string, string> = {
    pending: "⏳",
    done: "✅",
    cancelled: "❌",
    passed: "🔕",
  };

  for (const row of rows) {
    const icon = statusIcon[row.status] ?? "?";
    const when = row.resolved_when ?? row.raw_when ?? "someday";
    console.log(`\n${icon} ${row.summary}`);
    console.log(`   when:    ${when} [${row.resolution}]`);
    if (row.context) {
      console.log(`   context: ${truncate(row.context, 120)}`);
    }
    console.log(`   id:      ${row.id}`);
    console.log(`   created: ${row.created_at}`);
  }

  const pending = rows.filter((r) => r.status === "pending").length;
  console.log(`\n  ${pending} pending, ${rows.length} total`);
}

// ---------------------------------------------------------------------------
// Command: memory archival
// ---------------------------------------------------------------------------

function cmdMemoryArchival(dataDir: string, userId: string, query: string | undefined, limit: number): void {
  section(query ? `ARCHIVAL MEMORY — search: "${query}"` : "ARCHIVAL MEMORY (recent)");

  const dbPath = path.join(dataDir, "users", userId, "memory.db");
  if (!fs.existsSync(dbPath)) {
    console.log("  (no memory.db)");
    return;
  }

  const db = new Database(dbPath, { readonly: true });
  let rows: Array<Record<string, unknown>>;

  if (query) {
    try {
      rows = db.prepare(
        `SELECT f.id, f.content, f.source, f.timestamp
         FROM facts f
         JOIN facts_fts fts ON f.rowid = fts.rowid
         WHERE facts_fts MATCH ?
         ORDER BY rank
         LIMIT ?`,
      ).all(query, limit) as Array<Record<string, unknown>>;
    } catch {
      rows = db.prepare(
        `SELECT id, content, source, timestamp FROM facts
         WHERE content LIKE ? ORDER BY timestamp DESC LIMIT ?`,
      ).all(`%${query}%`, limit) as Array<Record<string, unknown>>;
    }
  } else {
    rows = db.prepare(
      `SELECT id, content, source, timestamp FROM facts ORDER BY timestamp DESC LIMIT ?`,
    ).all(limit) as Array<Record<string, unknown>>;
  }

  db.close();

  if (rows.length === 0) {
    console.log("  (no results)");
    return;
  }

  for (const row of rows) {
    const date = new Date(Number(row.timestamp)).toISOString().slice(0, 10);
    console.log(`\n[${date}] ${row.source}`);
    console.log(truncate(String(row.content), 300));
    console.log(`  id: ${row.id}`);
  }

  console.log(`\n  ${rows.length} result(s)`);
}

// ---------------------------------------------------------------------------
// Command: reflect
// ---------------------------------------------------------------------------

async function cmdReflect(dataDir: string, userId: string, windowMinutes: number): Promise<void> {
  console.log(`Running reflection pass (window: ${windowMinutes} min, user: ${userId})...`);

  let config;
  try {
    config = loadConfig(path.join(dataDir, "config.yml"));
  } catch (err) {
    console.error(`Failed to load config: ${(err as Error).message}`);
    process.exit(1);
  }

  config.data_dir = dataDir;

  const result = await runReflection(config, userId, windowMinutes);

  if (result.skipped) {
    console.log(`Skipped: ${result.skipReason}`);
  } else if (result.projectionsAdded === 0) {
    console.log("No new projections found.");
  } else {
    console.log(`Added ${result.projectionsAdded} projection(s):`);
    for (const c of result.candidates) {
      console.log(`  + ${c.summary}${c.when ? ` [${c.when}]` : ""}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Command: archive-fact
// ---------------------------------------------------------------------------

async function cmdArchiveFact(dataDir: string, userId: string, content: string): Promise<void> {
  console.log(`Archiving fact for user ${userId}...`);
  console.log(`Content: "${content}"\n`);

  const { configureEmbeddings, embed } = await import("./memory/embeddings.js");
  const { createMemoryStore } = await import("./memory/store.js");
  const { createProjectionStore } = await import("./projection/index.js");

  const config = loadConfig(path.join(dataDir, "config.yml"));
  configureEmbeddings(config.memory.embeddings);
  const modelsDir = path.join(dataDir, ".models");
  const memoryStore = createMemoryStore(userId, dataDir);
  const projStore = createProjectionStore(userId, dataDir);

  try {
    const embedding = await embed(content, modelsDir);
    memoryStore.addFact(content, "cli", embedding);
    console.log("Fact archived.");

    const triggered = await projStore.checkTriggers(
      content,
      (text) => embed(text, modelsDir),
    );

    if (triggered.length > 0) {
      console.log(`\nTriggered ${triggered.length} projection(s):`);
      for (const p of triggered) {
        console.log(`  ✅ ${p.summary} (id: ${p.id})`);
      }
      console.log("\nThese projections are now active (resolution=exact, resolved_when=now).");
      console.log("The scheduler will fire them on the next 5-minute tick.");
    } else {
      console.log("\nNo triggers matched.");
    }
  } finally {
    memoryStore.close();
    projStore.close();
  }
}

// ---------------------------------------------------------------------------
// Command: web-e2ee invite
// ---------------------------------------------------------------------------

export async function cmdWebE2EEInvite(dataDir: string): Promise<{ code: string; expiresAt: string }> {
  const config = loadConfig(path.join(dataDir, "config.yml"));
  config.data_dir = dataDir;

  const ttlMinutes = config.web_e2ee.pairing.invite_ttl_minutes;
  const created = await createInviteStore(dataDir).create(ttlMinutes);

  console.log(`web_e2ee invite code: ${created.code}`);
  console.log(`expires at: ${created.expiresAt}`);

  return created;
}

// ---------------------------------------------------------------------------
// Command: models status
// ---------------------------------------------------------------------------

function providerForModel(modelRef: string): string {
  return modelRef.includes("/") ? modelRef.split("/", 2)[0] : modelRef;
}

function configuredAuthLabel(config: Config, providerName: string): string {
  const provider = config.models.providers.find((p) => p.name === providerName);
  if (!provider) return "missing provider";
  if (provider.api_key) return "configured api_key";
  return "no api_key in config, OAuth or external auth may be used";
}

async function cmdModelsStatus(dataDir: string): Promise<void> {
  const config = loadConfig(path.join(dataDir, "config.yml"));
  config.data_dir = dataDir;
  const { createModelInfra, resolveModel } = await import("./model-infra.js");
  const infra = await createModelInfra(config);
  const candidates = [config.agent.model, ...(config.agent.fallback_models ?? [])];

  section("MODELS");
  console.log(`Primary:   ${config.agent.model}`);
  console.log(`Thinking:  ${config.agent.thinking_level}`);
  if (config.agent.fallback_models.length > 0) {
    console.log("Fallbacks:");
    config.agent.fallback_models.forEach((model, index) => {
      console.log(`  ${index + 1}. ${model}`);
    });
  } else {
    console.log("Fallbacks: (none)");
  }

  console.log(`\nEmbedding provider: ${config.memory.embeddings.provider}`);
  if (config.memory.embeddings.provider === "openai-compatible") {
    console.log(`Embedding model:    ${config.memory.embeddings.model ?? "(missing)"}`);
    console.log(`Embedding base URL: ${config.memory.embeddings.base_url ?? "(missing)"}`);
  }

  section("RESOLUTION");
  for (const modelRef of candidates) {
    const resolved = resolveModel(modelRef, infra.modelRegistry);
    const providerName = providerForModel(modelRef);
    const provider = config.models.providers.find((p) => p.name === providerName);
    const status = resolved ? "ok" : "not found in registry";
    console.log(`- ${modelRef}: ${status}`);
    console.log(`  provider api: ${provider?.api || "openai-completions"}`);
    console.log(`  context:      ${resolved?.contextWindow ?? "unknown"}`);
    console.log(`  auth:         ${configuredAuthLabel(config, providerName)}`);
  }
}

// ---------------------------------------------------------------------------
// Help
// ---------------------------------------------------------------------------
/** Authenticate Google only from an operator terminal, with exact-port forwarding for headless hosts. */
export async function cmdGoogle(dataDir: string, userId: string, action: string, account: string, options: { port?: number; email?: string } = {}): Promise<void> {
  const config = loadConfig(path.join(dataDir, "config.yml"));
  const client = googleClient(config);
  const store = createGoogleAccountStore(dataDir, userId, client);
  if (action === "accounts") {
    console.log(JSON.stringify({ userId, accounts: store.list() }));
    return;
  }
  if (action !== "login") {
    throw new Error("Use: google login --account <alias> or google accounts");
  }
  if (!client.clientId || !client.clientSecret) {
    throw new Error("Configure GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET before Google sign-in");
  }
  const port = options.port ?? 19847;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Google callback port must be between 1 and 65535");
  }
  const flow = await startGoogleLogin(store, account, client, { ...options, port });
  const cancel = () => { void flow.close(); };
  process.once("SIGINT", cancel);
  try {
    console.log(`Callback: ${flow.redirectUri}`);
    console.log(`On a headless host, forward the same port: ssh -L ${port}:127.0.0.1:${port} <host>`);
    console.log("Open this URL in your browser. Never paste codes or callback URLs into chat:");
    console.log(flow.authUrl);
    await flow.wait;
    console.log(`Connected Google account ${account} for user ${userId}. Existing accounts were not changed.`);
  } finally {
    process.removeListener("SIGINT", cancel);
    await flow.close();
  }
}

/** Inspect scheduling holds or explicitly reconcile one reviewed occurrence without a model call. */
export function cmdWork(dataDir: string, userId: string, action: string, workId?: string, evidence?: string): void {
  if (action === "list") {
    const projections = createProjectionStore(userId, dataDir);
    try {
      const schedules = projections.getUpcoming(365).filter((projection) => projection.delivery_work_id)
        .map((projection) => ({ id: projection.id, summary: projection.summary,
          scheduled_when: projection.resolved_when, recurrence: projection.recurrence,
          runtime: inspectWorkRecovery(dataDir, projection.delivery_work_id!) }));
      console.log(JSON.stringify({ schedules }, null, 2));
    } finally {
      projections.close();
    }
    return;
  }
  if (!workId || !["inspect", "reconcile"].includes(action)) {
    throw new Error("Use work list, work inspect --work-id <id>, or work reconcile --work-id <id> --evidence <review>");
  }
  const work = createWorkStore(dataDir);
  try {
    if (work.get(workId)?.message.userId !== userId) {
      throw new Error("Work not found for the specified user");
    }
  } finally {
    work.close();
  }
  if (action === "reconcile") {
    const reviewId = reconcileWorkAsOperator(dataDir, userId, workId, evidence ?? "");
    console.log(JSON.stringify({ work_id: workId, review_id: reviewId,
      message: "Review recorded. The scheduler may resume future occurrences on its next check. No old actions were replayed." }, null, 2));
    return;
  }
  console.log(JSON.stringify(inspectWorkRecovery(dataDir, workId), null, 2));
}


function showHelp(): void {
  const dataDir = resolveDataDir();
  console.log(`
bryti ${VERSION} — AI colleague in your messaging apps

Usage:
  bryti                Start the server (Telegram/WhatsApp bridges, scheduler)
  bryti serve          Same as above (explicit)
  bryti <command>      Run a management command (safe while server is running)

Commands:
  hail [<path>]
    Interactive first-run setup. Walks you through creating a config.yml.
    Alias: init

  init --template <name> --data-dir <path>
    Scaffold a new agent data directory from a built-in template.
    Non-interactive: writes agent.yml and core-memory.md, then prints next steps.
    Use --force to overwrite existing files.
    Use --template list to see available templates.

  serve
    Start the bryti server.

  memory [core|projections|archival|all]
    Inspect memory tiers. No subcommand shows all tiers.

  memory projections [--all]
    Show pending projections. --all includes resolved ones.

  memory archival [--query <text>] [--limit <n>]
    Show recent archival facts, or search by keyword. Default limit: 20.

  work list --user-id <id>
    List accepted projection occurrences and their actual execution/recovery state as JSON.

  work inspect --user-id <id> --work-id <id>
    Inspect command, worker, effect, delivery and review blockers without running models.

  work reconcile --user-id <id> --work-id <id> --evidence "<verified outcome>"
    Explicit operator recovery after inspecting the whole task. Resumes future scheduling,
    never replays the old run. Rejects active work, unknown effects and unresolved delivery.
  reflect [--window <minutes>]
    Run the reflection pass on demand. Default window: 30 minutes.

  archive-fact "<content>"
    Insert a fact into archival memory and check trigger-based projections.

  web-e2ee invite
    Create a one-time web_e2ee pairing invite using the configured default TTL.
    Examples:
      npm run cli -- web-e2ee invite
      node dist/cli.js web-e2ee invite

  models status
    Show resolved primary/fallback models, provider API modes, auth hints, and embeddings config.

  health --user-id <id> [--json]
    Inspect passive local evidence without probes or recovery actions.

  history files list|rollback [--revision <id>]
    Inspect or undo skill and core-memory revisions.

  history facts list|rollback --user-id <id> [--revision <id>]
    Inspect or undo archival fact revisions.

  google login --account <alias> [--email <address>] [--port <port>]
    Connect a private Google account from the operator terminal. Supports SSH forwarding.

  google accounts
    List connected account aliases for --user-id. Does not print tokens.
  version
    Show version number.

  help
    Show this help text.

Global options:
  --user-id <id>     User ID (default: first entry in telegram.allowed_users)
  --data-dir <path>  Data directory (default: ${dataDir})
`);
}

// ---------------------------------------------------------------------------
// Main dispatcher
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  // Flags that work without a command
  if (flag("--version") || flag("-v")) {
    console.log(VERSION);
    return;
  }

  if (flag("--help") || flag("-h")) {
    showHelp();
    return;
  }

  const command = positional(0);

  // No args or "serve": start the server (or suggest hail if no config)
  if (!command || command === "serve") {
    const configPath = path.join(resolveDataDir(), "config.yml");
    if (!fs.existsSync(configPath)) {
      console.log(`\n  No config found at ${configPath}`);
      console.log(`  Run 'bryti hail' to set up your steward.\n`);
      return;
    }
    const { startServer } = await import("./index.js");
    await startServer();
    return;
  }

  if (command === "version") {
    console.log(VERSION);
    return;
  }

  if (command === "help") {
    showHelp();
    return;
  }

  if (command === "hail" || command === "init") {
    // `bryti init --template <name>` scaffolds from a template (non-interactive)
    const templateId = opt("--template");
    if (templateId) {
      const { runInitTemplate, listTemplates } = await import("./init-template.js");
      if (templateId === "list" || templateId === "help") {
        listTemplates();
        return;
      }
      const targetDir = opt("--data-dir") ?? positional(1);
      if (!targetDir) {
        console.error("Usage: bryti init --template <name> --data-dir <path>");
        console.error("       bryti init --template list   (show available templates)");
        process.exit(1);
      }
      await runInitTemplate({
        templateId,
        dataDir: targetDir,
        force: flag("--force"),
      });
      return;
    }
    // No --template: fall through to interactive hail setup
    const { runSetup } = await import("./setup.js");
    await runSetup(positional(1));
    return;
  }

  const dataDir = resolveDataDir();
  if (command === "health") {
    if (argv.includes("--data-dir") && (!opt("--data-dir") || opt("--data-dir")!.startsWith("--"))) {
      throw new Error("--data-dir requires a path");
    }
    cmdHealth(dataDir, opt("--user-id"), flag("--json"));
    return;
  }
  const userId = resolveUserId(dataDir);

  switch (command) {
    case "history": {
      cmdHistory(dataDir, positional(1) ?? "", positional(2) ?? "list", opt("--revision"), opt("--user-id"));
      break;
    }
    case "work": {
      const owner = opt("--user-id");
      if (!owner) {
        throw new Error("work commands require an explicit --user-id");
      }
      cmdWork(dataDir, owner, positional(1) ?? "list", opt("--work-id"), opt("--evidence"));
      break;
    }
    case "google": {
      await cmdGoogle(dataDir, userId, positional(1) ?? "accounts", opt("--account", "personal")!, {
        port: Number(opt("--port", "19847")), email: opt("--email"),
      });
      break;
    }
    case "memory": {
      const sub = positional(1);
      const showAll = flag("--all");
      const query = opt("--query");
      const limit = Number(opt("--limit", "20"));

      if (!sub || sub === "all") {
        cmdMemoryCore(dataDir);
        cmdMemoryProjections(dataDir, userId, showAll);
        cmdMemoryArchival(dataDir, userId, query, limit);
      } else if (sub === "core") {
        cmdMemoryCore(dataDir);
      } else if (sub === "projections") {
        cmdMemoryProjections(dataDir, userId, showAll);
      } else if (sub === "archival") {
        cmdMemoryArchival(dataDir, userId, query, limit);
      } else {
        console.error(`Unknown memory subcommand: ${sub}`);
        console.error("Use: memory [core|projections|archival|all]");
        process.exit(1);
      }
      break;
    }

    case "reflect": {
      const window = Number(opt("--window", "30"));
      await cmdReflect(dataDir, userId, window);
      break;
    }

    case "archive-fact": {
      const content = positional(1);
      if (!content) {
        console.error('Usage: archive-fact "<content>"');
        process.exit(1);
      }
      await cmdArchiveFact(dataDir, userId, content);
      break;
    }

    case "web-e2ee": {
      const sub = positional(1);
      if (sub !== "invite") {
        console.error("Usage: web-e2ee invite");
        process.exit(1);
      }
      await cmdWebE2EEInvite(dataDir);
      break;
    }

    case "models": {
      const sub = positional(1) ?? "status";
      if (sub !== "status") {
        console.error(`Unknown models subcommand: ${sub}`);
        console.error("Use: models status");
        process.exit(1);
      }
      await cmdModelsStatus(dataDir);
      break;
    }

    default:
      console.error(`Unknown command: ${command}`);
      console.error("Run 'bryti help' for usage.");
      process.exit(1);
  }

  console.log("");
}

const entryArg = process.argv[1];
const isDirectEntry = entryArg
  ? import.meta.url === pathToFileURL(path.resolve(entryArg)).href
  : false;
if (isDirectEntry) {
  main().catch((err) => {
    console.error("Fatal:", (err as Error).message);
    process.exit(1);
  });
}
