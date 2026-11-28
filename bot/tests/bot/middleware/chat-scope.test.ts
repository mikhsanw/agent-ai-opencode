import type { Context, NextFunction } from "grammy";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  activeChatId: 1,
  activeThreadId: undefined as number | undefined,
  canActivate: vi.fn(() => true),
  activate: vi.fn(async () => {}),
}));

vi.mock("../../../src/app/stores/settings-store.js", () => ({
  getActiveChatId: () => mocks.activeChatId,
  getActiveThreadId: () => mocks.activeThreadId,
}));

vi.mock("../../../src/app/services/chat-scope-service.js", () => ({
  canActivateChatScope: mocks.canActivate,
  activateChatScopeForChat: mocks.activate,
}));

vi.mock("../../../src/i18n/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/i18n/index.js")>();
  return { ...actual, t: (key: string) => key };
});

import { createChatScopeMiddleware, getUpdateThreadId } from "../../../src/bot/middleware/chat-scope.js";

function createContext(chatId: number, threadId?: number) {
  const message = threadId === undefined ? { message_id: 10 } : { message_id: 10, message_thread_id: threadId };
  return {
    chat: { id: chatId },
    msg: message,
    api: {},
    reply: vi.fn(async () => ({})),
  } as unknown as Context;
}

const deps = {} as Parameters<typeof createChatScopeMiddleware>[0];
const next: NextFunction = vi.fn(async () => {});

describe("bot/middleware/chat-scope", () => {
  beforeEach(() => {
    mocks.activeChatId = 1;
    mocks.activeThreadId = undefined;
    mocks.canActivate.mockReturnValue(true);
    mocks.activate.mockReset();
    mocks.activate.mockResolvedValue(undefined);
    vi.mocked(next).mockClear();
  });

  it("passes through updates from the active chat", async () => {
    const ctx = createContext(1);

    await createChatScopeMiddleware(deps)(ctx, next);

    expect(mocks.activate).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledOnce();
  });

  it("switches to another chat before handling its update", async () => {
    const ctx = createContext(-100123);

    await createChatScopeMiddleware(deps)(ctx, next);

    expect(mocks.activate).toHaveBeenCalledWith(ctx, -100123, undefined, deps);
    expect(next).toHaveBeenCalledOnce();
  });

  it("switches to another topic of the same chat", async () => {
    mocks.activeChatId = -100123;
    mocks.activeThreadId = 7;
    const ctx = createContext(-100123, 9);

    await createChatScopeMiddleware(deps)(ctx, next);

    expect(mocks.activate).toHaveBeenCalledWith(ctx, -100123, 9, deps);
    expect(next).toHaveBeenCalledOnce();
  });

  it("stays in the active topic", async () => {
    mocks.activeChatId = -100123;
    mocks.activeThreadId = 9;
    const ctx = createContext(-100123, 9);

    await createChatScopeMiddleware(deps)(ctx, next);

    expect(mocks.activate).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledOnce();
  });

  it("refuses another scope while the current one is busy", async () => {
    mocks.canActivate.mockReturnValue(false);
    const ctx = createContext(-100123, 9);

    await createChatScopeMiddleware(deps)(ctx, next);

    expect(mocks.activate).not.toHaveBeenCalled();
    expect(ctx.reply).toHaveBeenCalledWith("chat_scope.busy");
    expect(next).not.toHaveBeenCalled();
  });

  it("drops the update when the switch fails", async () => {
    mocks.activate.mockRejectedValue(new Error("boom"));
    const ctx = createContext(-100123);

    await createChatScopeMiddleware(deps)(ctx, next);

    expect(ctx.reply).toHaveBeenCalledWith("error.generic");
    expect(next).not.toHaveBeenCalled();
  });
});

describe("bot/middleware/chat-scope getUpdateThreadId", () => {
  it("reads the topic from a message", () => {
    expect(getUpdateThreadId(createContext(-100123, 9))).toBe(9);
  });

  it("reads the topic from a callback button", () => {
    const ctx = {
      callbackQuery: { message: { message_id: 1, message_thread_id: 12 } },
    } as unknown as Context;

    expect(getUpdateThreadId(ctx)).toBe(12);
  });

  it("returns nothing for the General topic and plain chats", () => {
    expect(getUpdateThreadId(createContext(-100123))).toBeUndefined();
  });
});
