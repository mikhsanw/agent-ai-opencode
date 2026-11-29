import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Context } from "grammy";
import { RecallIndex } from "@aao/memory";
import {
  RecallController,
  buildRecallView,
  createRecallSource,
  recallQuery,
  toRecallMessages,
  toRecallSession,
} from "../../src/aao/recall.js";
import { handleRecall, type RecallDeps } from "../../src/aao/telegram.js";
import type { AaoRuntime } from "../../src/aao/runtime.js";
import { resetRuntimeLocale, setRuntimeLocale } from "../../src/i18n/index.js";

beforeEach(() => setRuntimeLocale("id"));
afterEach(() => resetRuntimeLocale());

const rawSession = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  title: `Judul ${id}`,
  location: { directory: "/srv/workspace/app" },
  time: { created: 1_000, updated: 2_000, busy: 1_500, idle: 1_600 },
  ...extra,
});

describe("toRecallSession / toRecallMessages", () => {
  it("memetakan sesi V2 dan mengenali sesi yang masih berjalan", () => {
    expect(toRecallSession(rawSession("a"))).toEqual({
      id: "a",
      parentID: null,
      title: "Judul a",
      directory: "/srv/workspace/app",
      created: 1_000,
      updated: 2_000,
      busy: false,
    });
    expect(toRecallSession(rawSession("b", { time: { created: 1, updated: 2, busy: 1_700, idle: 1_600 } }))?.busy).toBe(true);
    expect(toRecallSession(rawSession("c", { time: { created: 1, updated: 2, busy: 1_700 } }))?.busy).toBe(true);
    expect(toRecallSession({ id: "x" })).toBeNull();
  });

  it("mengambil teks pengguna dan bagian teks jawaban, bukan output tool", () => {
    const messages = toRecallMessages([
      { type: "user", text: "pasang nginx", time: { created: 1 } },
      { type: "assistant", time: { created: 2 }, content: [{ type: "text", text: "siap" }, { type: "tool", text: "ls -la /etc" }, { type: "text", text: "selesai" }] },
      { type: "idle", time: { created: 3 } },
      { type: "assistant", time: { created: 4 }, content: [{ type: "tool" }] },
    ]);
    expect(messages).toEqual([
      { role: "user", time: 1, text: "pasang nginx" },
      { role: "assistant", time: 2, text: "siap\nselesai" },
    ]);
  });
});

describe("createRecallSource", () => {
  it("halaman pertama memakai order, halaman berikutnya hanya cursor; halaman pendek = terakhir", async () => {
    const calls: Array<{ path: string; query: Record<string, string> | undefined }> = [];
    const full = Array.from({ length: 200 }, (_, i) => rawSession(`s${i}`));
    const getJson = vi.fn(async (path: string, query?: Record<string, string>) => {
      calls.push({ path, query });
      if (path === "/api/session") return query?.cursor ? { data: [rawSession("last")], cursor: { next: "c2" } } : { data: full, cursor: { next: "c1" } };
      return { data: [{ type: "user", text: "halo", time: { created: 1 } }], cursor: { next: "m1" } };
    });
    const source = createRecallSource(getJson);
    const first = await source.listSessions();
    expect(first.sessions).toHaveLength(200);
    expect(first.next).toBe("c1");
    const second = await source.listSessions("c1");
    expect(second).toEqual({ sessions: [expect.objectContaining({ id: "last" })] });
    expect(calls[0]).toEqual({ path: "/api/session", query: { limit: "200", order: "desc" } });
    expect(calls[1]).toEqual({ path: "/api/session", query: { limit: "200", cursor: "c1" } });
    const messages = await source.listMessages("ses/a b");
    expect(messages).toEqual({ messages: [{ role: "user", time: 1, text: "halo" }] });
    expect(calls[2]).toEqual({ path: "/api/session/ses%2Fa%20b/message", query: { limit: "200", order: "asc" } });
  });
});

function controllerWith(sessions: ReturnType<typeof rawSession>[], messages: Record<string, unknown[]>) {
  const getJson = vi.fn(async (path: string) => {
    if (path === "/api/session") return { data: sessions, cursor: {} };
    const messageMatch = path.match(/^\/api\/session\/([^/]+)\/message$/);
    if (messageMatch) return { data: messages[decodeURIComponent(messageMatch[1]!)] ?? [], cursor: {} };
    const sessionMatch = path.match(/^\/api\/session\/([^/]+)$/);
    return sessions.find((s) => s.id === decodeURIComponent(sessionMatch![1]!)) ?? null;
  });
  return { controller: new RecallController(new RecallIndex(":memory:"), createRecallSource(getJson)), getJson };
}

describe("RecallController", () => {
  it("search menyinkronkan dulu lalu mencari", async () => {
    const { controller } = controllerWith([rawSession("a")], { a: [{ type: "user", text: "migrasi laravel gagal", time: { created: 5 } }] });
    const { result, indexing, sessions } = await controller.search("laravel");
    expect(result.hits.map((h) => h.sessionId)).toEqual(["a"]);
    expect(indexing).toBe(false);
    expect(sessions).toBe(1);
    controller.stop();
  });

  it("onIdle mengindeks sesi walau stempel idle-nya belum tertulis", async () => {
    const busy = rawSession("a", { time: { created: 1, updated: 9, busy: 8 } });
    const { controller } = controllerWith([busy], { a: [{ type: "user", text: "redis timeout", time: { created: 5 } }] });
    await controller.onIdle("a");
    expect(controller.index.search("redis").hits).toHaveLength(1);
    controller.stop();
  });

  it("syncAll yang dipanggil bersamaan bergabung ke satu sinkronisasi", async () => {
    const { controller, getJson } = controllerWith([rawSession("a")], {});
    await Promise.all([controller.syncAll(), controller.syncAll(), controller.syncAll()]);
    expect(getJson.mock.calls.filter(([path]) => path === "/api/session")).toHaveLength(1);
    controller.stop();
  });
});

describe("buildRecallView / recallQuery", () => {
  const hit = (n: number) => ({ sessionId: `s${n}`, title: `Pasang nginx ${n}`, directory: `/srv/workspace/proj${n}`, time: Date.UTC(2026, 9, 12), role: "user", snippet: "pasang «nginx» di staging", matches: 1 });

  it("tombol memakai callback /recent dan metadata sesi + folder", () => {
    const view = buildRecallView("nginx", { result: { hits: [hit(1), hit(2)], terms: ["nginx"], mode: "all" }, indexing: false, sessions: 10 }, true);
    expect(view.text).toContain("🔎 2 sesi untuk «nginx»");
    expect(view.text).toContain("1. Pasang nginx 1 · proj1 · 12 Okt 2026");
    expect(view.text).toContain("pasang «nginx» di staging");
    // The trailing empty row is trimmed by appendInlineMenuCancelButton, as for /recent.
    expect(view.keyboard?.inline_keyboard.filter((row) => row.length > 0).map((row) => row[0])).toEqual([
      expect.objectContaining({ text: "1. Pasang nginx 1", callback_data: "recent:0" }),
      expect.objectContaining({ text: "2. Pasang nginx 2", callback_data: "recent:1" }),
    ]);
    expect(view.sessionIds).toEqual(["s1", "s2"]);
    expect(view.directories).toEqual(["/srv/workspace/proj1", "/srv/workspace/proj2"]);
  });

  it("tanpa tombol saat agen sibuk; catatan indeks yang belum lengkap", () => {
    const view = buildRecallView("nginx", { result: { hits: [hit(1)], terms: ["nginx"], mode: "any" }, indexing: true, sessions: 3 }, false);
    expect(view.keyboard).toBeNull();
    expect(view.text).toContain("memuat sebagian");
    expect(view.text).toContain("Agen sedang bekerja");
    expect(view.text).toContain("masih diindeks (3 sejauh ini)");
  });

  it("kata terlalu pendek dan tidak ada hasil", () => {
    expect(buildRecallView("ok", { result: { hits: [], terms: [], mode: "none" }, indexing: false, sessions: 0 }, true).text).toContain("minimal 3 huruf");
    expect(buildRecallView("kubernetes", { result: { hits: [], terms: ["kubernetes"], mode: "none" }, indexing: false, sessions: 5 }, true).text).toBe(
      "🔎 Tidak ada yang cocok untuk «kubernetes».",
    );
  });

  it("recallQuery membuang nama perintah dan nama bot", () => {
    expect(recallQuery("/recall nginx staging")).toBe("nginx staging");
    expect(recallQuery("/recall@aao_bot   redis ")).toBe("redis");
    expect(recallQuery("/recall")).toBe("");
  });
});

describe("handleRecall", () => {
  const deps = (busy: boolean) =>
    ({
      interactionManager: { start: vi.fn() },
      attachManager: { isBusy: () => busy, getSnapshot: () => ({ busy }) },
      foregroundSessionState: { isBusy: () => busy },
    }) as unknown as RecallDeps;
  const ctx = (text: string) => {
    const replies: Array<{ text: string; extra: unknown }> = [];
    const context = {
      message: { text },
      chat: { id: 1 },
      reply: vi.fn(async (t: string, extra?: unknown) => {
        replies.push({ text: t, extra });
        return { message_id: 50 };
      }),
    } as unknown as Context;
    return { context, replies };
  };

  it("tanpa kata: petunjuk pemakaian dan jumlah sesi terindeks", async () => {
    const { controller } = controllerWith([], {});
    const { context, replies } = ctx("/recall");
    await handleRecall(context, { recall: controller } as unknown as AaoRuntime, deps(false));
    expect(replies[0]?.text).toContain("Terindeks: 0 sesi");
    controller.stop();
  });

  it("recall nonaktif", async () => {
    const { context, replies } = ctx("/recall nginx");
    await handleRecall(context, { recall: null } as unknown as AaoRuntime, deps(false));
    expect(replies[0]?.text).toContain("tidak aktif");
  });

  it("hasil dengan tombol membuka menu inline /recent", async () => {
    const { controller } = controllerWith([rawSession("a")], { a: [{ type: "user", text: "pasang nginx staging", time: { created: 5 } }] });
    const d = deps(false);
    const { context, replies } = ctx("/recall nginx");
    await handleRecall(context, { recall: controller } as unknown as AaoRuntime, d);
    expect(replies[0]?.text).toContain("1. Judul a · app");
    expect(d.interactionManager.start).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ menuKind: "recent", sessionIds: ["a"], directories: ["/srv/workspace/app"] }) }),
    );
    controller.stop();
  });
});
