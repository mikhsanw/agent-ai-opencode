/**
 * Recall sesi lama: indeks FTS5 (trigram) atas riwayat sesi OpenCode, untuk `/recall <kata>`.
 *
 * Indeks ini cache: bisa dibangun ulang kapan saja dari OpenCode, jadi disimpan di file sendiri
 * (`recall.db`), terpisah dari database memori yang di-backup. Yang diindeks hanya pesan pengguna,
 * teks jawaban agen, dan judul sesi (bukan output tool). Tag <private> dan bagian yang terlihat
 * seperti rahasia disamarkan sebelum disimpan.
 */
import Database from "better-sqlite3";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { stripPrivate } from "./privacy.js";
import { redactSecrets } from "./secrets.js";
import { normalize } from "./text.js";

/** Ubah angka ini bila skema berubah: indeks lama dibuang dan dibangun ulang (isinya cache). */
const SCHEMA_VERSION = 1;
const SCHEMA = `
  CREATE TABLE recall_sessions (
    id TEXT PRIMARY KEY,
    root_id TEXT NOT NULL,
    title TEXT NOT NULL,
    directory TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE recall_chunks (
    id INTEGER PRIMARY KEY,
    session_id TEXT NOT NULL,
    role TEXT NOT NULL,
    ts INTEGER NOT NULL,
    text TEXT NOT NULL
  );
  CREATE INDEX recall_chunks_session ON recall_chunks(session_id);
  CREATE VIRTUAL TABLE recall_fts USING fts5(text, content='recall_chunks', content_rowid='id', tokenize='trigram');
  CREATE TRIGGER recall_chunks_ai AFTER INSERT ON recall_chunks BEGIN
    INSERT INTO recall_fts(rowid, text) VALUES (new.id, new.text);
  END;
  CREATE TRIGGER recall_chunks_ad AFTER DELETE ON recall_chunks BEGIN
    INSERT INTO recall_fts(recall_fts, rowid, text) VALUES ('delete', old.id, old.text);
  END;
`;

/** Potongan teks per baris indeks: cukup pendek agar cuplikan dan pencarian "semua kata" tetap relevan. */
const CHUNK_CHARS = 1_200;
/** Batas teks per sesi agar satu sesi raksasa tidak membengkakkan indeks. */
const MAX_SESSION_CHARS = 300_000;
const MAX_TERMS = 8;
const CANDIDATE_ROWS = 300;

export interface RecallSession {
  id: string;
  parentID?: string | null;
  title: string;
  directory: string;
  created: number;
  updated: number;
  /** Sesi yang sedang berjalan dilewati; diindeks setelah idle. */
  busy: boolean;
}

export interface RecallMessage {
  role: "user" | "assistant";
  time: number;
  text: string;
}

export interface RecallHit {
  /** Sesi root (sesi subagen dihitung ke sesi induknya). */
  sessionId: string;
  title: string;
  directory: string;
  /** Waktu pesan yang cocok. */
  time: number;
  role: string;
  snippet: string;
  /** Jumlah potongan yang cocok di sesi ini. */
  matches: number;
}

export interface RecallSearchResult {
  hits: RecallHit[];
  /** Kata pencarian yang dipakai (>= 3 huruf, syarat tokenizer trigram). */
  terms: string[];
  /** "all": semua kata ada di satu potongan; "any": dilonggarkan ke salah satu kata. */
  mode: "all" | "any" | "none";
}

/** Kata pencarian dari input bebas: dinormalisasi, >= 3 huruf, unik. */
export function recallTerms(input: string): string[] {
  return [...new Set(normalize(input).split(" ").filter((w) => w.length >= 3))].slice(0, MAX_TERMS);
}

function ftsQuery(terms: string[], mode: "all" | "any"): string {
  return terms.map((t) => `"${t.replace(/"/g, '""')}"`).join(mode === "all" ? " " : " OR ");
}

/** Teks siap indeks: <private> dan rahasia disamarkan, spasi dirapikan. */
export function cleanForRecall(text: string): string {
  return redactSecrets(stripPrivate(text)).replace(/\s+/g, " ").trim();
}

function chunks(text: string): string[] {
  const out: string[] = [];
  for (let start = 0; start < text.length; ) {
    let end = Math.min(start + CHUNK_CHARS, text.length);
    if (end < text.length) {
      const space = text.lastIndexOf(" ", end);
      if (space > start + CHUNK_CHARS / 2) end = space;
    }
    out.push(text.slice(start, end).trim());
    start = end;
  }
  return out.filter(Boolean);
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Cuplikan di sekitar kecocokan pertama, kata yang dicari diberi «…». */
export function makeSnippet(text: string, terms: string[], width = 200): string {
  const lower = text.toLowerCase();
  let first = -1;
  for (const term of terms) {
    const at = lower.indexOf(term);
    if (at >= 0 && (first < 0 || at < first)) first = at;
  }
  let start = Math.max(0, (first < 0 ? 0 : first) - Math.floor(width / 3));
  let end = Math.min(text.length, start + width);
  if (start > 0) {
    const space = text.indexOf(" ", start);
    if (space >= 0 && space < start + 20) start = space + 1;
  }
  if (end < text.length) {
    const space = text.lastIndexOf(" ", end);
    if (space > end - 20) end = space;
  }
  let snippet = text.slice(start, end);
  if (terms.length > 0) {
    snippet = snippet.replace(new RegExp(`(${terms.map(escapeRegExp).join("|")})`, "gi"), "«$1»");
  }
  return `${start > 0 ? "…" : ""}${snippet}${end < text.length ? "…" : ""}`;
}

interface CandidateRow {
  session_id: string;
  root_id: string;
  role: string;
  ts: number;
  text: string;
  title: string;
  directory: string;
}

export class RecallIndex {
  private readonly db: Database.Database;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const isNew = path === ":memory:" || !existsSync(path);
    this.db = new Database(path);
    if (isNew && path !== ":memory:") chmodSync(path, 0o600);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("busy_timeout = 5000");
    if (this.db.pragma("user_version", { simple: true }) !== SCHEMA_VERSION) {
      this.db.exec("DROP TABLE IF EXISTS recall_fts; DROP TABLE IF EXISTS recall_chunks; DROP TABLE IF EXISTS recall_sessions;");
      this.db.exec(SCHEMA);
      this.db.pragma(`user_version = ${SCHEMA_VERSION}`);
    }
  }

  /** `updated` yang terakhir diindeks untuk sesi ini (undefined = belum pernah). */
  indexedUpdate(sessionId: string): number | undefined {
    const row = this.db.prepare("SELECT updated_at FROM recall_sessions WHERE id = ?").get(sessionId) as { updated_at: number } | undefined;
    return row?.updated_at;
  }

  /** Ganti seluruh isi indeks satu sesi (dalam satu transaksi). */
  replaceSession(session: RecallSession, messages: RecallMessage[]): void {
    const insertChunk = this.db.prepare("INSERT INTO recall_chunks (session_id, role, ts, text) VALUES (?, ?, ?, ?)");
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM recall_chunks WHERE session_id = ?").run(session.id);
      this.db
        .prepare(
          `INSERT INTO recall_sessions (id, root_id, title, directory, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET root_id = excluded.root_id, title = excluded.title, directory = excluded.directory,
             created_at = excluded.created_at, updated_at = excluded.updated_at`,
        )
        .run(session.id, session.parentID || session.id, session.title, session.directory, session.created, session.updated);
      const title = cleanForRecall(session.title);
      if (title) insertChunk.run(session.id, "title", session.created, title);
      let budget = MAX_SESSION_CHARS;
      for (const message of messages) {
        if (budget <= 0) break;
        const text = cleanForRecall(message.text).slice(0, budget);
        budget -= text.length;
        for (const part of chunks(text)) insertChunk.run(session.id, message.role, message.time, part);
      }
    })();
  }

  /** Hapus sesi yang sudah tidak ada di OpenCode; kembalikan jumlahnya. */
  removeMissing(keep: Set<string>): number {
    const ids = (this.db.prepare("SELECT id FROM recall_sessions").all() as { id: string }[]).map((r) => r.id).filter((id) => !keep.has(id));
    this.db.transaction(() => {
      for (const id of ids) {
        this.db.prepare("DELETE FROM recall_chunks WHERE session_id = ?").run(id);
        this.db.prepare("DELETE FROM recall_sessions WHERE id = ?").run(id);
      }
    })();
    return ids.length;
  }

  search(input: string, limit = 5): RecallSearchResult {
    const terms = recallTerms(input);
    if (terms.length === 0) return { hits: [], terms, mode: "none" };
    const stmt = this.db.prepare(
      `SELECT c.session_id, s.root_id, c.role, c.ts, c.text,
              COALESCE(r.title, s.title) AS title, COALESCE(r.directory, s.directory) AS directory
       FROM recall_fts
       JOIN recall_chunks c ON c.id = recall_fts.rowid
       JOIN recall_sessions s ON s.id = c.session_id
       LEFT JOIN recall_sessions r ON r.id = s.root_id
       WHERE recall_fts MATCH ?
       ORDER BY bm25(recall_fts), c.ts DESC
       LIMIT ${CANDIDATE_ROWS}`,
    );
    for (const mode of ["all", "any"] as const) {
      if (mode === "any" && terms.length === 1) break;
      const rows = stmt.all(ftsQuery(terms, mode)) as CandidateRow[];
      if (rows.length === 0) continue;
      const bySession = new Map<string, RecallHit>();
      for (const row of rows) {
        const hit = bySession.get(row.root_id);
        if (hit) {
          hit.matches++;
          continue;
        }
        bySession.set(row.root_id, {
          sessionId: row.root_id,
          title: row.title,
          directory: row.directory,
          time: row.ts,
          role: row.role,
          snippet: makeSnippet(row.text, terms),
          matches: 1,
        });
      }
      return { hits: [...bySession.values()].slice(0, limit), terms, mode };
    }
    return { hits: [], terms, mode: "none" };
  }

  stats(): { sessions: number; chunks: number } {
    const sessions = (this.db.prepare("SELECT COUNT(*) AS n FROM recall_sessions").get() as { n: number }).n;
    const chunkCount = (this.db.prepare("SELECT COUNT(*) AS n FROM recall_chunks").get() as { n: number }).n;
    return { sessions, chunks: chunkCount };
  }

  close(): void {
    this.db.close();
  }
}

/** Sumber riwayat sesi (REST V2 OpenCode di bot; tiruan di test). `next` kosong = halaman terakhir. */
export interface RecallSource {
  listSessions(cursor?: string): Promise<{ sessions: RecallSession[]; next?: string }>;
  getSession(sessionId: string): Promise<RecallSession | null>;
  listMessages(sessionId: string, cursor?: string): Promise<{ messages: RecallMessage[]; next?: string }>;
}

export interface RecallSyncResult {
  /** Sesi yang terlihat di OpenCode. */
  sessions: number;
  /** Sesi yang diindeks (baru atau berubah). */
  indexed: number;
  /** Sesi yang dihapus dari indeks karena sudah tidak ada. */
  removed: number;
  /** Sesi yang dilewati karena masih berjalan. */
  busy: number;
  /** false bila daftar sesi terpotong batas halaman (sesi hilang tidak dihapus). */
  complete: boolean;
}

export interface RecallSyncOptions {
  maxSessionPages?: number;
  maxMessagePages?: number;
  /** Jeda antar sesi yang diindeks, agar backfill awal tidak membebani OpenCode/VPS. */
  pauseMs?: number;
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function allMessages(source: RecallSource, sessionId: string, maxPages: number): Promise<RecallMessage[]> {
  const out: RecallMessage[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const { messages, next } = await source.listMessages(sessionId, cursor);
    out.push(...messages);
    if (!next) break;
    cursor = next;
  }
  return out;
}

/** Indeks ulang satu sesi bila sudah idle dan berubah sejak diindeks. Kembalikan true bila diindeks. */
export async function syncRecallSession(
  index: RecallIndex,
  source: RecallSource,
  session: RecallSession,
  maxMessagePages = 50,
): Promise<boolean> {
  if (session.busy || index.indexedUpdate(session.id) === session.updated) return false;
  index.replaceSession(session, await allMessages(source, session.id, maxMessagePages));
  return true;
}

/**
 * Sinkronisasi inkremental: telusuri daftar sesi lewat cursor, indeks hanya yang baru/berubah,
 * lewati yang masih berjalan, dan hapus sesi yang sudah tidak ada (hanya bila daftar lengkap).
 */
export async function syncRecall(index: RecallIndex, source: RecallSource, options: RecallSyncOptions = {}): Promise<RecallSyncResult> {
  const { maxSessionPages = 200, maxMessagePages = 50, pauseMs = 0 } = options;
  const seen = new Set<string>();
  const result: RecallSyncResult = { sessions: 0, indexed: 0, removed: 0, busy: 0, complete: false };
  let cursor: string | undefined;
  for (let page = 0; page < maxSessionPages; page++) {
    const { sessions, next } = await source.listSessions(cursor);
    for (const session of sessions) {
      seen.add(session.id);
      if (session.busy) {
        result.busy++;
        continue;
      }
      if (await syncRecallSession(index, source, session, maxMessagePages)) {
        result.indexed++;
        if (pauseMs > 0) await pause(pauseMs);
      }
    }
    if (!next) {
      result.complete = true;
      break;
    }
    cursor = next;
  }
  result.sessions = seen.size;
  if (result.complete) result.removed = index.removeMissing(seen);
  return result;
}
