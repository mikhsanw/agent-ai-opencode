import path from "node:path";
import { InlineKeyboard } from "grammy";
import {
  RecallIndex,
  syncRecall,
  syncRecallSession,
  type RecallMessage,
  type RecallSearchResult,
  type RecallSession,
  type RecallSource,
  type RecallSyncResult,
} from "@aao/memory";
import { getLocale } from "../i18n/index.js";
import { logger } from "../utils/logger.js";
import { at } from "./i18n.js";

/** Same page size the bot's V2 client uses for message lists. */
const PAGE_SIZE = 200;
/** Pause between sessions while indexing, so the first backfill stays gentle on a small VPS. */
const BACKFILL_PAUSE_MS = 50;
/** First full sync shortly after start, not during it. */
const FIRST_SYNC_DELAY_MS = 20_000;
/** How long /recall waits for a running sync before answering from the current index. */
const FRESHNESS_WAIT_MS = 3_000;
const MAX_RESULTS = 5;
const TITLE_BUTTON_CHARS = 40;

type GetJson = (pathname: string, query?: Record<string, string>) => Promise<unknown>;

interface RawSession {
  id?: unknown;
  parentID?: unknown;
  title?: unknown;
  location?: { directory?: unknown };
  time?: { created?: unknown; updated?: unknown; busy?: unknown; idle?: unknown };
}

interface RawMessage {
  type?: unknown;
  text?: unknown;
  time?: { created?: unknown };
  content?: Array<{ type?: unknown; text?: unknown }>;
}

const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const str = (value: unknown): string => (typeof value === "string" ? value : "");

/** V2 session → recall session. A session is busy while its last `busy` is newer than its last `idle`. */
export function toRecallSession(raw: RawSession): RecallSession | null {
  const id = str(raw.id);
  const directory = str(raw.location?.directory);
  if (!id || !directory) return null;
  const busyAt = num(raw.time?.busy);
  const idleAt = num(raw.time?.idle);
  return {
    id,
    parentID: str(raw.parentID) || null,
    title: str(raw.title),
    directory,
    created: num(raw.time?.created),
    updated: num(raw.time?.updated),
    busy: busyAt > 0 && idleAt < busyAt,
  };
}

/** User text and the text parts of assistant replies; tool output and other entry kinds are skipped. */
export function toRecallMessages(raw: RawMessage[]): RecallMessage[] {
  const out: RecallMessage[] = [];
  for (const message of raw) {
    const time = num(message.time?.created);
    if (message.type === "user") {
      const text = str(message.text);
      if (text.trim()) out.push({ role: "user", time, text });
    } else if (message.type === "assistant") {
      const text = (message.content ?? [])
        .filter((part) => part.type === "text")
        .map((part) => str(part.text))
        .join("\n");
      if (text.trim()) out.push({ role: "assistant", time, text });
    }
  }
  return out;
}

function page<T>(body: unknown): { data: T[]; next?: string } {
  const value = body as { data?: unknown; cursor?: { next?: unknown } } | null;
  const data = Array.isArray(value?.data) ? (value.data as T[]) : [];
  const next = str(value?.cursor?.next);
  // The server returns a next cursor on every page; a short page is the last one.
  return data.length >= PAGE_SIZE && next ? { data, next } : { data };
}

/** Session history over the OpenCode V2 REST API (a cursor carries its own order: never send both). */
export function createRecallSource(getJson: GetJson): RecallSource {
  const query = (cursor: string | undefined, order: "asc" | "desc") =>
    cursor ? { limit: String(PAGE_SIZE), cursor } : { limit: String(PAGE_SIZE), order };
  return {
    async listSessions(cursor) {
      const { data, next } = page<RawSession>(await getJson("/api/session", query(cursor, "desc")));
      const sessions = data.map(toRecallSession).filter((s): s is RecallSession => s !== null);
      return next ? { sessions, next } : { sessions };
    },
    async getSession(sessionId) {
      return toRecallSession((await getJson(`/api/session/${encodeURIComponent(sessionId)}`)) as RawSession);
    },
    async listMessages(sessionId, cursor) {
      const { data, next } = page<RawMessage>(
        await getJson(`/api/session/${encodeURIComponent(sessionId)}/message`, query(cursor, "asc")),
      );
      const messages = toRecallMessages(data);
      return next ? { messages, next } : { messages };
    },
  };
}

/**
 * Owns the recall index and keeps it fresh: a full incremental sync at start and every interval,
 * plus the session that just went idle. All index work runs one at a time, in order.
 */
export class RecallController {
  private chain: Promise<unknown> = Promise.resolve();
  private fullSync: Promise<RecallSyncResult | null> | null = null;
  private timers: NodeJS.Timeout[] = [];
  private firstSyncDone = false;

  constructor(
    readonly index: RecallIndex,
    private readonly source: RecallSource,
  ) {}

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const next = this.chain.then(work, work);
    this.chain = next.catch(() => undefined);
    return next;
  }

  /** Full incremental sync; a call while one is queued or running joins it. */
  syncAll(): Promise<RecallSyncResult | null> {
    if (this.fullSync) return this.fullSync;
    this.fullSync = this.enqueue(async () => {
      try {
        const result = await syncRecall(this.index, this.source, { pauseMs: BACKFILL_PAUSE_MS });
        this.firstSyncDone = this.firstSyncDone || result.complete;
        if (result.indexed > 0 || result.removed > 0) {
          logger.info(
            `[AAO] Recall sync: ${result.indexed} indexed, ${result.removed} removed, ${result.busy} busy, ${result.sessions} sessions`,
          );
        }
        return result;
      } catch (error) {
        logger.warn("[AAO] Recall sync failed", error);
        return null;
      } finally {
        this.fullSync = null;
      }
    });
    return this.fullSync;
  }

  /** Index the session that just went idle. Never throws. */
  onIdle(sessionId: string): Promise<void> {
    return this.enqueue(async () => {
      try {
        const session = await this.source.getSession(sessionId);
        // The idle event can arrive before the session's own idle timestamp is written.
        if (session) await syncRecallSession(this.index, this.source, { ...session, busy: false });
      } catch (error) {
        logger.warn(`[AAO] Recall indexing failed: session=${sessionId}`, error);
      }
    });
  }

  /** Searches after giving a running sync a moment to finish. */
  async search(query: string): Promise<{ result: RecallSearchResult; indexing: boolean; sessions: number }> {
    await Promise.race([this.syncAll(), new Promise((resolve) => setTimeout(resolve, FRESHNESS_WAIT_MS).unref?.())]);
    const result = this.index.search(query, MAX_RESULTS);
    return { result, indexing: !this.firstSyncDone, sessions: this.index.stats().sessions };
  }

  start(intervalMs: number): void {
    const first = setTimeout(() => void this.syncAll(), FIRST_SYNC_DELAY_MS);
    const every = setInterval(() => void this.syncAll(), intervalMs);
    first.unref?.();
    every.unref?.();
    this.timers.push(first, every);
  }

  stop(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers = [];
    this.index.close();
  }
}

export interface RecallView {
  text: string;
  keyboard: InlineKeyboard | null;
  sessionIds: string[];
  directories: string[];
}

function formatDate(time: number): string {
  if (!time) return "?";
  return new Date(time).toLocaleDateString(getLocale() === "id" ? "id-ID" : "en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

const shorten = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/**
 * Text and buttons for /recall. Buttons use the upstream /recent callbacks ("recent:<index>"),
 * so opening a result switches project and session exactly like /recent does.
 */
export function buildRecallView(
  query: string,
  search: { result: RecallSearchResult; indexing: boolean; sessions: number },
  withButtons: boolean,
): RecallView {
  const { result, indexing, sessions } = search;
  const note = indexing ? `\n\n${at("recall.indexing", { sessions })}` : "";
  if (result.mode === "none" && result.terms.length === 0) {
    return { text: at("recall.too_short"), keyboard: null, sessionIds: [], directories: [] };
  }
  if (result.hits.length === 0) {
    return { text: `${at("recall.none", { query })}${note}`, keyboard: null, sessionIds: [], directories: [] };
  }
  const heading = at(result.mode === "all" ? "recall.heading" : "recall.heading_any", { count: result.hits.length, query });
  const items = result.hits.map((hit, i) =>
    at("recall.item", {
      n: i + 1,
      title: hit.title || at("recall.untitled"),
      project: path.basename(hit.directory),
      date: formatDate(hit.time),
      snippet: hit.snippet,
    }),
  );
  const hint = withButtons ? `\n\n${at("recall.hint")}` : `\n\n${at("recall.busy_hint")}`;
  let keyboard: InlineKeyboard | null = null;
  if (withButtons) {
    keyboard = new InlineKeyboard();
    result.hits.forEach((hit, i) => {
      keyboard!.text(`${i + 1}. ${shorten(hit.title || at("recall.untitled"), TITLE_BUTTON_CHARS)}`, `recent:${i}`).row();
    });
  }
  return {
    text: `${heading}\n\n${items.join("\n\n")}${hint}${note}`,
    keyboard,
    sessionIds: result.hits.map((hit) => hit.sessionId),
    directories: result.hits.map((hit) => hit.directory),
  };
}

/** Text after the command name, e.g. "/recall@bot nginx staging" → "nginx staging". */
export function recallQuery(messageText: string | undefined): string {
  return (messageText ?? "").replace(/^\/recall(?:@\w+)?\s*/i, "").trim();
}

export function createRecallController(dbPath: string, getJson: GetJson): RecallController {
  return new RecallController(new RecallIndex(dbPath), createRecallSource(getJson));
}
