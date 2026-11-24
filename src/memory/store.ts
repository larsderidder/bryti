/**
 * Per-user memory store backed by SQLite with FTS5 for keyword search and
 * binary Float32Array blobs for embeddings. Vector search uses the sqlite-vec
 * extension (vec0 virtual table with cosine distance) when available, falling
 * back to an in-memory full table scan for compatibility.
 *
 * Embedding dimensions: 768 (embeddinggemma-300M-Q8_0 output size).
 * vec0 uses cosine distance, matching the previous cosine similarity ranking.
 * Distance 0 = identical; distance 2 = opposite. Results are re-expressed as
 * similarity scores (1 - distance / 2) so callers see the same 0..1 range as
 * before.
 */

import Database from "better-sqlite3";
import * as sqliteVec from "sqlite-vec";
import { cosineSimilarity } from "../util/math.js";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { assertMutationPath } from "../mutation-history.js";

export interface FactRevision {
  id: string;
  factId: string;
  timestamp: number;
  source: string;
}

export interface FactHistory {
  /** List revision metadata for this user and database. */
  listFactHistory(): FactRevision[];
  /** Restore a revision only when the full current fact matches. */
  rollbackFactRevision(id: string): void;
}

export interface ScoredResult {
  id: string;
  content: string;
  source: string;
  timestamp: number;
  score: number;
}

export interface MemoryStore {
  /** Add a fact to the store. Returns the fact ID. Embedding is optional;
   *  when null, the fact is stored without a vector (keyword search only). */
  addFact(content: string, source: string, embedding: number[] | null): string;

  /** Remove a fact by ID. */
  removeFact(id: string): void;

  /** Search using keyword (FTS5). */
  searchKeyword(query: string, limit: number): ScoredResult[];

  /** Search using vector similarity. Uses the vec0 ANN index when available,
   *  falls back to an in-memory cosine similarity scan otherwise. */
  searchVector(embedding: number[], limit: number): ScoredResult[];

  /** Close the database connection. */
  close(): void;
}

/**
 * Embedding dimension produced by embeddinggemma-300M.
 * Must match the vec0 table definition — change both together.
 */
const EMBEDDING_DIM = 768;

/**
 * Serialize an embedding vector to a raw binary buffer.
 * Stored as Float32Array bytes (4 bytes per dimension) rather than JSON,
 * which avoids the significant parse/stringify overhead for ~768-dim vectors
 * and halves the storage footprint compared to text representation.
 */
function serializeEmbedding(embedding: number[]): Buffer {
  return Buffer.from(new Float32Array(embedding).buffer);
}

/**
 * Deserialize a raw binary buffer back to a number array.
 * Inverse of serializeEmbedding: reads raw Float32 bytes from the blob column.
 */
function deserializeEmbedding(buffer: Buffer): number[] {
  const array = new Float32Array(buffer.buffer, buffer.byteOffset, buffer.byteLength / 4);
  return Array.from(array);
}

/**
 * Create a per-user memory store.
 *
 * @param userId User ID for isolation
 * @param dataDir Base data directory
 */
export function createMemoryStore(userId: string, dataDir: string): MemoryStore & FactHistory {
  // Schema overview:
  //   facts               — main table; one row per stored fact
  //                         (id TEXT PK, content, source, timestamp, hash)
  //   facts_fts           — FTS5 virtual table shadowing facts.content for
  //                         BM25 keyword search
  //   fact_embeddings     — binary blob table keyed by the same TEXT id as
  //                         facts; used as fallback when sqlite-vec is absent
  //   fact_embeddings_vec — vec0 virtual table for ANN (approximate nearest
  //                         neighbour) search; keyed by facts.rowid (integer)
  //
  // Three triggers (facts_ai, facts_ad, facts_au) keep facts_fts in sync with
  // facts automatically on insert, delete, and update.
  if (!userId || userId === "." || userId === ".." || /[/\\\\]/.test(userId)) {
    throw new Error("Invalid memory owner");
  }
  const userDir = path.join(dataDir, "users", userId);
  assertMutationPath(userDir);
  fs.mkdirSync(userDir, { recursive: true, mode: 0o700 });

  const dbPath = path.join(userDir, "memory.db");
  assertMutationPath(dbPath);
  assertMutationPath(`${dbPath}-wal`);
  assertMutationPath(`${dbPath}-shm`);
  const db = new Database(dbPath);
  fs.chmodSync(dbPath, 0o600);

  // Load the sqlite-vec extension. This is a no-op if the shared library is
  // missing; we catch the error and fall back to the full-scan path.
  let vecAvailable = false;
  try {
    sqliteVec.load(db);
    vecAvailable = true;
  } catch (err) {
    console.warn("[memory] sqlite-vec not available, using full-scan vector search:", err);
  }

  // Enable WAL mode for concurrent reads
  db.pragma("journal_mode = WAL");

  // Create tables
  db.exec(`
    -- Main facts table
    CREATE TABLE IF NOT EXISTS facts (
      id TEXT PRIMARY KEY,
      content TEXT NOT NULL,
      source TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      hash TEXT NOT NULL
    );

    -- Unique index on hash so duplicate content is detected in O(log n).
    -- Added after the table creation so existing DBs gain it automatically.
    CREATE UNIQUE INDEX IF NOT EXISTS facts_hash_unique ON facts(hash);

    -- FTS5 virtual table for keyword search
    CREATE VIRTUAL TABLE IF NOT EXISTS facts_fts USING fts5(
      content,
      content='facts',
      content_rowid='rowid'
    );

    -- Triggers to keep FTS in sync
    CREATE TRIGGER IF NOT EXISTS facts_ai AFTER INSERT ON facts BEGIN
      INSERT INTO facts_fts(rowid, content) VALUES (NEW.rowid, NEW.content);
    END;

    CREATE TRIGGER IF NOT EXISTS facts_ad AFTER DELETE ON facts BEGIN
      INSERT INTO facts_fts(facts_fts, rowid, content) VALUES('delete', OLD.rowid, OLD.content);
    END;

    CREATE TRIGGER IF NOT EXISTS facts_au AFTER UPDATE ON facts BEGIN
      INSERT INTO facts_fts(facts_fts, rowid, content) VALUES('delete', OLD.rowid, OLD.content);
      INSERT INTO facts_fts(rowid, content) VALUES (NEW.rowid, NEW.content);
    END;

    -- Blob table to store embeddings (binary Float32Array).
    -- Retained as the data source for backfill and as a fallback when
    -- sqlite-vec is not available.
    CREATE TABLE IF NOT EXISTS fact_embeddings (
      id TEXT PRIMARY KEY,
      embedding BLOB NOT NULL,
      FOREIGN KEY (id) REFERENCES facts(id) ON DELETE CASCADE
    );
  `);

  db.exec(`CREATE TABLE IF NOT EXISTS fact_history (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    owner TEXT NOT NULL,
    fact_id TEXT NOT NULL,
    timestamp INTEGER NOT NULL,
    source TEXT NOT NULL,
    checksum TEXT NOT NULL,
    before_json TEXT NOT NULL,
    after_json TEXT NOT NULL
  )`);
  const historyOwner = JSON.stringify([path.resolve(dbPath), userId]);
  type FactImage = { id: string; content: string; source: string; timestamp: number; hash: string; embedding: string | null };
  function factImage(id: string): string {
    const row = db.prepare(`SELECT f.id, f.content, f.source, f.timestamp, f.hash, fe.embedding
      FROM facts f LEFT JOIN fact_embeddings fe ON fe.id = f.id WHERE f.id = ?`).get(id) as
      (Omit<FactImage, "embedding"> & { embedding: Buffer | null }) | undefined;
    if (!row) {
      return "null";
    }
    let embedding: string | null = null;
    if (row.embedding) {
      embedding = row.embedding.toString("base64");
    }
    return JSON.stringify({ ...row, embedding });
  }
  function recordFact(id: string, before: string, after: string, source = "mutation"): void {
    if (Buffer.byteLength(before) + Buffer.byteLength(after) > 1024 * 1024) {
      throw new Error("Fact history revision exceeds 1 MiB");
    }
    const checksum = crypto.createHash("sha256").update(JSON.stringify([historyOwner, id, before, after, source])).digest("hex");
    db.prepare(`INSERT INTO fact_history(id, owner, fact_id, timestamp, before_json, after_json, source, checksum)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(crypto.randomUUID(), historyOwner, id, Date.now(), before, after, source, checksum);
    db.prepare(`DELETE FROM fact_history WHERE sequence NOT IN
      (SELECT sequence FROM fact_history ORDER BY sequence DESC LIMIT 100)`).run();
    while ((db.prepare("SELECT COALESCE(SUM(length(before_json) + length(after_json)), 0) AS bytes FROM fact_history").get() as { bytes: number }).bytes > 8 * 1024 * 1024) {
      db.prepare("DELETE FROM fact_history WHERE sequence = (SELECT MIN(sequence) FROM fact_history)").run();
    }
  }

  // Create the vec0 ANN index when sqlite-vec loaded successfully.
  // Uses cosine distance to match the previous ranking behaviour.
  // Keyed by facts.rowid (integer) so we can join back to facts without
  // a separate id-to-rowid lookup table.
  if (vecAvailable) {
    try {
      // Migration: detect dimension mismatch in existing vec0 table.
      // Safe to drop because fact_embeddings is the source of truth;
      // the backfill below repopulates the ANN index on every startup.
      try {
        const testBuf = Buffer.from(new Float32Array(EMBEDDING_DIM).buffer);
        db.prepare(
          "INSERT INTO fact_embeddings_vec(rowid, embedding) VALUES (-1, ?)",
        ).run(testBuf);
        db.prepare("DELETE FROM fact_embeddings_vec WHERE rowid = -1").run();
      } catch (err) {
        if (err instanceof Error && err.message.includes("Dimension mismatch")) {
          console.log(`[memory] Recreating vec0 index with ${EMBEDDING_DIM} dimensions for user ${userId}`);
          db.exec("DROP TABLE IF EXISTS fact_embeddings_vec");
        }
        // If the table doesn't exist yet, CREATE below handles it
      }

      db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS fact_embeddings_vec
        USING vec0(embedding float[${EMBEDDING_DIM}] distance_metric=cosine);
      `);

      // One-time backfill: populate vec0 from any embeddings already stored in
      // fact_embeddings that are not yet in the ANN index. This runs on every
      // startup but is a no-op once all rows are indexed.
      const unindexed = db.prepare(`
        SELECT f.rowid AS rowid, fe.embedding
        FROM fact_embeddings fe
        JOIN facts f ON f.id = fe.id
        WHERE NOT EXISTS (
          SELECT 1 FROM fact_embeddings_vec v WHERE v.rowid = f.rowid
        )
      `).all() as Array<{ rowid: number; embedding: Buffer }>;

      if (unindexed.length > 0) {
        const insVec = db.prepare(
          "INSERT INTO fact_embeddings_vec(rowid, embedding) VALUES (?, ?)",
        );
        const backfill = db.transaction(() => {
          for (const row of unindexed) {
            insVec.run(BigInt(row.rowid), row.embedding);
          }
        });
        backfill();
        console.log(`[memory] Backfilled ${unindexed.length} embedding(s) into vec0 index for user ${userId}`);
      }
    } catch (err) {
      console.error(`[memory] vec0 index setup failed for user ${userId}, falling back to full-scan vector search:`, err);
      vecAvailable = false;
    }
  }

  // Prepared statements for efficiency

  // Duplicate detection: look up an existing fact by content hash.
  // Returns the existing id when the same content was already stored.
  const selectByHash = db.prepare<[string], { id: string }>(
    "SELECT id FROM facts WHERE hash = ?",
  );

  const insertFact = db.prepare(`
    INSERT INTO facts (id, content, source, timestamp, hash)
    VALUES (?, ?, ?, ?, ?)
  `);

  const insertEmbedding = db.prepare(`
    INSERT INTO fact_embeddings (id, embedding) VALUES (?, ?)
  `);

  const insertEmbeddingVec = vecAvailable
    ? db.prepare("INSERT INTO fact_embeddings_vec(rowid, embedding) VALUES (?, ?)")
    : null;

  const deleteFact = db.prepare(`
    DELETE FROM facts WHERE id = ?
  `);

  const deleteEmbedding = db.prepare(`
    DELETE FROM fact_embeddings WHERE id = ?
  `);

  // Look up the integer rowid for a fact UUID. Used when deleting from vec0.
  const selectRowid = db.prepare<[string], { rowid: number }>(
    "SELECT rowid FROM facts WHERE id = ?",
  );

  const deleteEmbeddingVec = vecAvailable
    ? db.prepare("DELETE FROM fact_embeddings_vec WHERE rowid = ?")
    : null;

  // Full-scan fallback: load all embeddings from fact_embeddings into memory.
  const selectEmbeddings = db.prepare(`
    SELECT f.id, f.content, f.source, f.timestamp, fe.embedding
    FROM facts f
    JOIN fact_embeddings fe ON f.id = fe.id
  `);

  return {
    listFactHistory(): FactRevision[] {
      return db.prepare(`SELECT id, fact_id AS factId, timestamp, source FROM fact_history
        WHERE owner = ? ORDER BY sequence DESC`).all(historyOwner) as FactRevision[];
    },

    rollbackFactRevision(id: string): void {
      db.transaction(() => {
        const row = db.prepare("SELECT * FROM fact_history WHERE id = ? AND owner = ?").get(id, historyOwner) as
          { fact_id: string; before_json: string; after_json: string; source: string; checksum: string } | undefined;
        if (!row || factImage(row.fact_id) !== row.after_json) {
          throw new Error("Fact revision missing or has intervening changes");
        }
        const checksum = crypto.createHash("sha256").update(JSON.stringify([historyOwner, row.fact_id, row.before_json, row.after_json, row.source])).digest("hex");
        if (row.checksum !== checksum) {
          throw new Error("Corrupt fact history");
        }
        const before: FactImage | null = JSON.parse(row.before_json);
        if (before !== null && (before.id !== row.fact_id || typeof before.content !== "string" ||
            typeof before.source !== "string" || !Number.isFinite(before.timestamp) ||
            crypto.createHash("sha256").update(before.content).digest("hex").slice(0, 16) !== before.hash ||
            before.embedding !== null && (typeof before.embedding !== "string" ||
              Buffer.from(before.embedding, "base64").toString("base64") !== before.embedding))) {
          throw new Error("Corrupt fact history");
        }
        const current = selectRowid.get(row.fact_id);
        if (current && deleteEmbeddingVec) {
          deleteEmbeddingVec.run(BigInt(current.rowid));
        }
        deleteEmbedding.run(row.fact_id);
        deleteFact.run(row.fact_id);
        if (before) {
          const inserted = insertFact.run(before.id, before.content, before.source, before.timestamp, before.hash);
          if (before.embedding !== null) {
            const blob = Buffer.from(before.embedding, "base64");
            insertEmbedding.run(before.id, blob);
            if (insertEmbeddingVec) {
              insertEmbeddingVec.run(BigInt(inserted.lastInsertRowid), blob);
            }
          }
        }
        recordFact(row.fact_id, row.after_json, factImage(row.fact_id), `rollback:${id}`);
      })();
    },
    /**
     * Add a fact to the store and return its ID.
     *
     * @param content  The fact text to store and index.
     * @param source   Provenance label (e.g. "reflection", "user").
     * @param embedding Pre-computed embedding vector for this content.
     *
     * Deduplication: a truncated SHA-256 of the content is checked against
     * the `facts_hash_unique` index before inserting. Exact-duplicate content
     * (same bytes) returns the existing fact's ID immediately without writing
     * anything. The 16-hex-char (64-bit) hash has negligible collision
     * probability at the fact counts this store will realistically handle.
     */
    addFact(content: string, source: string, embedding: number[] | null): string {
      return db.transaction(() => {
        const hash = crypto.createHash("sha256").update(content).digest("hex").slice(0, 16);
        const existing = selectByHash.get(hash);
        if (existing) {
          return existing.id;
        }
        const id = crypto.randomUUID();
        const info = insertFact.run(id, content, source, Date.now(), hash);
        if (embedding !== null) {
          const blob = serializeEmbedding(embedding);
          insertEmbedding.run(id, blob);
          if (insertEmbeddingVec !== null) {
            try {
              insertEmbeddingVec.run(BigInt(info.lastInsertRowid), blob);
            } catch (vecErr) {
              console.error("[memory] vec0 insert failed, skipping ANN index:", vecErr);
            }
          }
        }
        recordFact(id, "null", factImage(id), source);
        return id;
      })();
    },

    removeFact(id: string): void {
      db.transaction(() => {
        const before = factImage(id);
        if (before === "null") {
          return;
        }
        if (deleteEmbeddingVec !== null) {
          const row = selectRowid.get(id);
          if (row) {
            deleteEmbeddingVec.run(BigInt(row.rowid));
          }
        }
        deleteEmbedding.run(id);
        deleteFact.run(id);
        recordFact(id, before, "null");
      })();
    },

    /**
     * Search facts by keyword using SQLite FTS5.
     *
     * Scoring uses FTS5's built-in BM25 implementation (via the `bm25()`
     * function), which ranks results by term frequency and inverse document
     * frequency. Returns at most `limit` results ordered by relevance.
     */
    searchKeyword(query: string, limit: number): ScoredResult[] {
      if (!query.trim()) {
        return [];
      }

      // Use FTS5 match with BM25 ranking.
      // Wrapping the query in double quotes makes it a phrase query, which
      // neutralises FTS5 operators (OR, AND, NOT, NEAR, *, etc.).
      // Double quotes inside the phrase would break out, so we escape them
      // by doubling ("" is the FTS5 escape for a literal double quote).
      // Single quotes are stripped to avoid tokenizer surprises.
      const escapedQuery = query.replace(/'/g, "").replace(/"/g, '""');

      const stmt = db.prepare(`
        SELECT f.id, f.content, f.source, f.timestamp,
               bm25(facts_fts) as score
        FROM facts_fts
        JOIN facts f ON facts_fts.rowid = f.rowid
        WHERE facts_fts MATCH ?
        ORDER BY bm25(facts_fts)
        LIMIT ?
      `);

      const results = stmt.all(`"${escapedQuery}"`, limit) as Array<{
        id: string;
        content: string;
        source: string;
        timestamp: number;
        score: number;
      }>;

      return results.map((row) => ({
        id: row.id,
        content: row.content,
        source: row.source,
        timestamp: row.timestamp,
        score: row.score,
      }));
    },

    /**
     * Search facts by vector similarity.
     *
     * When sqlite-vec is available, uses the vec0 ANN index (cosine distance)
     * for sub-linear lookup. The cosine distance score (0 = identical, 2 =
     * opposite) is converted back to a 0..1 similarity score so callers see
     * the same value range as the previous full-scan implementation.
     *
     * Falls back to a full table scan when sqlite-vec is not loaded. The scan
     * loads all embeddings into memory and computes cosine similarity for each
     * one. Acceptable up to roughly 100K facts; beyond that the ANN path is
     * required for reasonable latency.
     */
    searchVector(embedding: number[], limit: number): ScoredResult[] {
      const blob = serializeEmbedding(embedding);

      if (vecAvailable) {
        // ANN path: vec0 KNN query returns the nearest neighbours without a
        // full scan. The join to facts retrieves content and metadata.
        const rows = db.prepare(`
          SELECT f.id, f.content, f.source, f.timestamp, v.distance
          FROM fact_embeddings_vec v
          JOIN facts f ON f.rowid = v.rowid
          WHERE v.embedding MATCH ?
            AND k = ?
          ORDER BY v.distance
        `).all(blob, limit) as Array<{
          id: string;
          content: string;
          source: string;
          timestamp: number;
          distance: number;
        }>;

        return rows.map((row) => ({
          id: row.id,
          content: row.content,
          source: row.source,
          timestamp: row.timestamp,
          // Convert cosine distance [0, 2] to similarity [1, -1], clamped to [0, 1].
          score: Math.max(0, 1 - row.distance),
        }));
      }

      // Fallback: full table scan with in-memory cosine similarity.
      const rows = selectEmbeddings.all() as Array<{
        id: string;
        content: string;
        source: string;
        timestamp: number;
        embedding: Buffer;
      }>;

      if (rows.length === 0) {
        return [];
      }

      const scored = rows
        .map((row) => ({
          ...row,
          similarity: cosineSimilarity(embedding, deserializeEmbedding(row.embedding)),
        }))
        .sort((a, b) => b.similarity - a.similarity)
        .slice(0, limit);

      return scored.map((row) => ({
        id: row.id,
        content: row.content,
        source: row.source,
        timestamp: row.timestamp,
        score: row.similarity,
      }));
    },

    close(): void {
      db.close();
    },
  };
}
