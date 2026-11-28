import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  activeChatId: -100123,
  activeThreadId: undefined as number | undefined,
}));

vi.mock("../../../src/app/stores/settings-store.js", () => ({
  getActiveChatId: () => mocks.activeChatId,
  getActiveThreadId: () => mocks.activeThreadId,
}));

import { applyActiveTopic } from "../../../src/bot/services/topic-routing.js";

describe("bot/services/topic-routing applyActiveTopic", () => {
  beforeEach(() => {
    mocks.activeChatId = -100123;
    mocks.activeThreadId = undefined;
  });

  it("leaves plain chats untouched", () => {
    const payload = { chat_id: -100123, text: "hi" };

    expect(applyActiveTopic("sendMessage", payload)).toEqual(payload);
  });

  it("sends to the active topic", () => {
    mocks.activeThreadId = 9;

    expect(applyActiveTopic("sendMessage", { chat_id: -100123, text: "hi" })).toEqual({
      chat_id: -100123,
      text: "hi",
      message_thread_id: 9,
    });
  });

  it("keeps an explicitly chosen topic", () => {
    mocks.activeThreadId = 9;
    const payload = { chat_id: -100123, text: "hi", message_thread_id: 4 };

    expect(applyActiveTopic("sendMessage", payload)).toEqual(payload);
  });

  it("keeps a reply in the topic of the answered message", () => {
    mocks.activeThreadId = 9;
    const payload = { chat_id: -100123, text: "hi", reply_parameters: { message_id: 5 } };

    expect(applyActiveTopic("sendMessage", payload)).toEqual(payload);
  });

  it("does not route messages meant for another chat", () => {
    mocks.activeThreadId = 9;
    const payload = { chat_id: 555, text: "digest" };

    expect(applyActiveTopic("sendMessage", payload)).toEqual(payload);
  });

  it("ignores methods that cannot carry a topic", () => {
    mocks.activeThreadId = 9;

    expect(applyActiveTopic("editMessageText", { chat_id: -100123, text: "x" })).toEqual({
      chat_id: -100123,
      text: "x",
    });
    expect(applyActiveTopic("pinChatMessage", { chat_id: -100123, message_id: 3 })).toEqual({
      chat_id: -100123,
      message_id: 3,
    });
  });
});
