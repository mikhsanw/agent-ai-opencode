import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  topics: {} as Record<string, number>,
}));

vi.mock("../../../src/app/stores/settings-store.js", () => ({
  getTopicIdForChat: (chatId: number) => mocks.topics[String(chatId)],
}));

import { applyActiveTopic } from "../../../src/bot/services/topic-routing.js";

describe("bot/services/topic-routing applyActiveTopic", () => {
  beforeEach(() => {
    mocks.topics = {};
  });

  it("leaves plain chats untouched", () => {
    const payload = { chat_id: -100123, text: "hi" };

    expect(applyActiveTopic("sendMessage", payload)).toEqual(payload);
  });

  it("sends to the chat's topic", () => {
    mocks.topics["-100123"] = 9;

    expect(applyActiveTopic("sendMessage", { chat_id: -100123, text: "hi" })).toEqual({
      chat_id: -100123,
      text: "hi",
      message_thread_id: 9,
    });
  });

  it("keeps a reply in its own chat's topic even while another chat is active", () => {
    mocks.topics["-100123"] = 9;
    mocks.topics["-100999"] = 4;

    expect(applyActiveTopic("sendMessage", { chat_id: -100123, text: "hi" })).toEqual({
      chat_id: -100123,
      text: "hi",
      message_thread_id: 9,
    });
    expect(applyActiveTopic("sendMessage", { chat_id: -100999, text: "other" })).toEqual({
      chat_id: -100999,
      text: "other",
      message_thread_id: 4,
    });
  });

  it("keeps an explicitly chosen topic", () => {
    mocks.topics["-100123"] = 9;
    const payload = { chat_id: -100123, text: "hi", message_thread_id: 4 };

    expect(applyActiveTopic("sendMessage", payload)).toEqual(payload);
  });

  it("keeps a reply in the topic of the answered message", () => {
    mocks.topics["-100123"] = 9;
    const payload = { chat_id: -100123, text: "hi", reply_parameters: { message_id: 5 } };

    expect(applyActiveTopic("sendMessage", payload)).toEqual(payload);
  });

  it("routes the rich message the agent answers with", () => {
    mocks.topics["-100123"] = 9;

    expect(applyActiveTopic("sendRichMessage", { chat_id: -100123, rich_message: {} })).toEqual({
      chat_id: -100123,
      rich_message: {},
      message_thread_id: 9,
    });
  });

  it("routes streaming drafts to the same topic", () => {
    mocks.topics["-100123"] = 9;

    expect(
      applyActiveTopic("sendRichMessageDraft", { chat_id: -100123, draft_id: 1, rich_message: {} }),
    ).toEqual({
      chat_id: -100123,
      draft_id: 1,
      rich_message: {},
      message_thread_id: 9,
    });
  });

  it("ignores methods that cannot carry a topic", () => {
    mocks.topics["-100123"] = 9;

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
