import { describe, it, expect, beforeEach } from "vitest";
import { RecallIndex, syncRecall, makeSnippet, recallTerms, cleanForRecall, type RecallMessage, type RecallSession, type RecallSource } from "../src/recall.js";
import { redactSecrets } from "../src/secrets.js";

const session = (id: string, extra: Partial<RecallSession> = {}): RecallSession => ({
  id,
  title: `Sesi ${id}`,
  directory: "/srv/workspace/app",
  created: 1_000,
  updated: 2_000,
  busy: false,
  ...extra,
});
const user = (text: string, time = 1_500): RecallMessage => ({ role: "user", time, text });
const agent = (text: string, time = 1_600): RecallMessage => ({ role: "assistant", time, text });

let index: RecallIndex;
beforeEach(() => {
  index = new RecallIndex(":memory:");
});

describe("redactSecrets / cleanForRecall", () => {
  it("menyamarkan token tapi menyisakan teks lain", () => {
    const out = redactSecrets("pakai key sk-proj-abcdefghijklmnopqrstuvwxyz123456 untuk deploy");
    expect(out).toBe("pakai key [RAHASIA] untuk deploy");
  });
  it("menyamarkan blok private key seluruhnya", () => {
    const out = redactSecrets("ini kuncinya:\n-----BEGIN OPENSSH PRIVATE KEY-----\nAAAAB3Nza\nQQQ\n-----END OPENSSH PRIVATE KEY-----\nselesai");
    expect(out).not.toContain("AAAAB3Nza");
    expect(out).toContain("selesai");
  });
  it("menyamarkan <private> dan password", () => {
    expect(cleanForRecall("server <private>10.0.0.5</private> password: rahasia123")).toBe("server [REDACTED] [RAHASIA]");
  });
});

describe("recallTerms / makeSnippet", () => {
  it("membuang kata < 3 huruf dan duplikat", () => {
    expect(recallTerms("di Nginx, nginx ke VPS")).toEqual(["nginx", "vps"]);
  });
  it("cuplikan berpusat di kecocokan dan menandai kata", () => {
    const text = `${"awal ".repeat(60)}konfigurasi nginx untuk staging ${"akhir ".repeat(60)}`;
    const snippet = makeSnippet(text, ["nginx"]);
    expect(snippet).toContain("«nginx»");
    expect(snippet.startsWith("…")).toBe(true);
    expect(snippet.endsWith("…")).toBe(true);
    expect(snippet.length).toBeLessThan(240);
  });
});

describe("RecallIndex.search", () => {
  it("menemukan sesi lama dari kata di pesan, jawaban, atau judul", () => {
    index.replaceSession(session("a", { title: "Pasang nginx" }), [user("tolong pasang nginx di staging"), agent("nginx sudah terpasang di port 8080")]);
    index.replaceSession(session("b", { title: "Migrasi Laravel" }), [user("migrasi database laravel gagal"), agent("kolom email duplikat")]);
    const r = index.search("laravel");
    expect(r.mode).toBe("all");
    expect(r.hits.map((h) => h.sessionId)).toEqual(["b"]);
    expect(r.hits[0]).toMatchObject({ title: "Migrasi Laravel", directory: "/srv/workspace/app" });
    expect(index.search("8080").hits[0]?.snippet).toContain("«8080»");
  });

  it("semua kata dulu, lalu dilonggarkan ke salah satu kata", () => {
    index.replaceSession(session("a"), [user("nginx staging")]);
    index.replaceSession(session("b"), [user("nginx produksi")]);
    expect(index.search("nginx staging").hits.map((h) => h.sessionId)).toEqual(["a"]);
    const loose = index.search("staging redis");
    expect(loose.mode).toBe("any");
    expect(loose.hits.map((h) => h.sessionId)).toEqual(["a"]);
  });

  it("kata pendek saja → tidak ada pencarian", () => {
    expect(index.search("ok di")).toEqual({ hits: [], terms: [], mode: "none" });
  });

  it("sesi subagen dihitung ke sesi induk, satu hasil per sesi", () => {
    index.replaceSession(session("root", { title: "Induk" }), [user("perbaiki deploy docker")]);
    index.replaceSession(session("child", { parentID: "root", title: "Subagen" }), [agent("docker compose up gagal"), agent("docker image terlalu besar")]);
    const r = index.search("docker");
    expect(r.hits).toHaveLength(1);
    expect(r.hits[0]).toMatchObject({ sessionId: "root", title: "Induk" });
    expect(r.hits[0]!.matches).toBe(3);
  });

  it("rahasia tidak bisa dicari atau tampil", () => {
    index.replaceSession(session("a"), [user("token github ghp_abcdefghijklmnopqrstuvwxyz0123456789 untuk CI")]);
    expect(index.search("ghp_abcdefghijklmnopqrstuvwxyz0123456789").hits).toEqual([]);
    expect(index.search("github").hits[0]?.snippet).toContain("[RAHASIA]");
  });

  it("replaceSession mengganti isi lama", () => {
    index.replaceSession(session("a"), [user("kata lama")]);
    index.replaceSession(session("a", { updated: 3_000 }), [user("kata baru")]);
    expect(index.search("lama").hits).toEqual([]);
    expect(index.search("baru").hits).toHaveLength(1);
    expect(index.indexedUpdate("a")).toBe(3_000);
  });
});

function fakeSource(sessions: RecallSession[], messages: Record<string, RecallMessage[]>, pageSize = 2) {
  const calls = { listSessions: 0, listMessages: [] as string[] };
  const source: RecallSource = {
    async listSessions(cursor) {
      calls.listSessions++;
      const start = cursor ? Number(cursor) : 0;
      const page = sessions.slice(start, start + pageSize);
      return { sessions: page, ...(start + pageSize < sessions.length ? { next: String(start + pageSize) } : {}) };
    },
    async getSession(id) {
      return sessions.find((s) => s.id === id) ?? null;
    },
    async listMessages(id, cursor) {
      calls.listMessages.push(id);
      const all = messages[id] ?? [];
      const start = cursor ? Number(cursor) : 0;
      return { messages: all.slice(start, start + 1), ...(start + 1 < all.length ? { next: String(start + 1) } : {}) };
    },
  };
  return { source, calls };
}

describe("syncRecall", () => {
  it("menelusuri semua halaman sesi dan pesan lewat cursor", async () => {
    const { source } = fakeSource([session("a"), session("b"), session("c")], {
      a: [user("satu nginx"), agent("dua nginx")],
      b: [user("redis cache")],
      c: [user("postgres replika")],
    });
    const r = await syncRecall(index, source);
    expect(r).toEqual({ sessions: 3, indexed: 3, removed: 0, busy: 0, complete: true });
    expect(index.search("nginx").hits[0]?.matches).toBe(2);
    expect(index.search("postgres").hits).toHaveLength(1);
  });

  it("inkremental: sesi yang tidak berubah tidak diambil ulang", async () => {
    const sessions = [session("a"), session("b")];
    const { source, calls } = fakeSource(sessions, { a: [user("nginx")], b: [user("redis")] });
    await syncRecall(index, source);
    calls.listMessages.length = 0;
    sessions[1] = session("b", { updated: 9_000 });
    const r = await syncRecall(index, source);
    expect(r.indexed).toBe(1);
    expect(calls.listMessages).toEqual(["b"]);
  });

  it("melewati sesi yang masih berjalan", async () => {
    const { source } = fakeSource([session("a", { busy: true })], { a: [user("setengah jalan")] });
    const r = await syncRecall(index, source);
    expect(r).toMatchObject({ indexed: 0, busy: 1 });
    expect(index.search("setengah").hits).toEqual([]);
  });

  it("menghapus sesi yang sudah tidak ada, hanya bila daftar lengkap", async () => {
    const sessions = [session("a"), session("b"), session("c")];
    const { source } = fakeSource(sessions, { a: [user("nginx")], b: [user("redis")], c: [user("mysql")] });
    await syncRecall(index, source);
    sessions.splice(1, 1);
    const partial = await syncRecall(index, source, { maxSessionPages: 0 });
    expect(partial).toMatchObject({ complete: false, removed: 0 });
    expect(index.search("redis").hits).toHaveLength(1);
    const full = await syncRecall(index, source);
    expect(full).toMatchObject({ complete: true, removed: 1 });
    expect(index.search("redis").hits).toEqual([]);
  });
});
