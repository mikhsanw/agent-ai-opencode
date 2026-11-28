import { getActiveChatId, getActiveThreadId } from "../../app/stores/settings-store.js";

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
  "sendPhoto",
  "sendPoll",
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
 * Routes an outgoing call to the active forum topic. A call that already names
 * a topic, replies to a message (which keeps it in that message's topic), or
 * targets another chat is left untouched.
 */
export function applyActiveTopic<P>(method: string, payload: P): P {
  if (!TOPIC_AWARE_METHODS.has(method) || typeof payload !== "object" || payload === null) {
    return payload;
  }

  const threadId = getActiveThreadId();
  if (threadId === undefined) {
    return payload;
  }

  const data = payload as TopicPayload;
  if (data.chat_id !== getActiveChatId()) {
    return payload;
  }
  if (data.message_thread_id !== undefined || data.reply_parameters !== undefined) {
    return payload;
  }

  return { ...payload, message_thread_id: threadId };
}
