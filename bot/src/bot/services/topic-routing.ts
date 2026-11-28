import { getTopicIdForChat } from "../../app/stores/settings-store.js";

/**
 * Telegram methods that accept message_thread_id. Editing and pinning are not
 * listed: they address a message id, which already belongs to its topic.
 */
const TOPIC_AWARE_METHODS = new Set<string>([
  "copyMessage",
  "forwardMessage",
  "sendAnimation",
  "sendAudio",
  "sendChatAction",
  "sendContact",
  "sendDice",
  "sendDocument",
  "sendLocation",
  "sendMediaGroup",
  "sendMessage",
  "sendMessageDraft",
  "sendPhoto",
  "sendPoll",
  "sendRichMessage",
  "sendRichMessageDraft",
  "sendSticker",
  "sendVenue",
  "sendVideo",
  "sendVideoNote",
  "sendVoice",
]);

interface TopicPayload {
  chat_id?: unknown;
  message_thread_id?: unknown;
  reply_parameters?: unknown;
}

/**
 * Routes an outgoing call to the topic its chat last used. The topic follows the
 * destination chat rather than the active scope, so a reply stays in its topic
 * even when another chat becomes active while the answer is still being written.
 * A call that already names a topic, replies to a message (which keeps it in
 * that message's topic), or has no known topic is left untouched.
 */
export function applyActiveTopic<P>(method: string, payload: P): P {
  if (!TOPIC_AWARE_METHODS.has(method) || typeof payload !== "object" || payload === null) {
    return payload;
  }

  const data = payload as TopicPayload;
  if (typeof data.chat_id !== "number") {
    return payload;
  }

  const threadId = getTopicIdForChat(data.chat_id);
  if (threadId === undefined) {
    return payload;
  }
  if (data.message_thread_id !== undefined || data.reply_parameters !== undefined) {
    return payload;
  }

  return { ...payload, message_thread_id: threadId };
}
