import type { Context, NextFunction } from "grammy";
import {
  activateChatScopeForChat,
  canActivateChatScope,
  type ChatScopeDeps,
} from "../../app/services/chat-scope-service.js";
import { getActiveChatId, getActiveThreadId } from "../../app/stores/settings-store.js";
import { t } from "../../i18n/index.js";
import { logger } from "../../utils/logger.js";

/**
 * Topic of the incoming update. Telegram sends messages of a forum topic with
 * a thread id; the group's "General" topic and plain chats have none.
 */
export function getUpdateThreadId(ctx: Context): number | undefined {
  const message = ctx.msg ?? ctx.callbackQuery?.message;
  if (!message || !("message_thread_id" in message)) {
    return undefined;
  }
  return message.message_thread_id;
}

/**
 * Gives every chat and every forum topic its own project and session. An update
 * from a scope that is not active switches to it first; while another scope is
 * running, the update is refused instead, because the bot follows one run at a
 * time.
 */
export function createChatScopeMiddleware(deps: ChatScopeDeps) {
  return async (ctx: Context, next: NextFunction): Promise<void> => {
    const chatId = ctx.chat?.id;
    if (!chatId) {
      await next();
      return;
    }

    const threadId = getUpdateThreadId(ctx);
    if (chatId === getActiveChatId() && threadId === getActiveThreadId()) {
      await next();
      return;
    }

    if (!canActivateChatScope(deps)) {
      logger.warn(
        `[ChatScope] Refused chat ${chatId}${threadId === undefined ? "" : ` topic ${threadId}`}: another scope is still busy`,
      );
      await ctx.reply(t("chat_scope.busy")).catch((err) => {
        logger.warn("[ChatScope] Failed to report the busy scope:", err);
      });
      return;
    }

    try {
      await activateChatScopeForChat(ctx, chatId, threadId, deps);
    } catch (err) {
      logger.error(`[ChatScope] Failed to activate chat ${chatId}:`, err);
      await ctx.reply(t("error.generic")).catch(() => {
        // The update is dropped; the user can retry.
      });
      return;
    }

    await next();
  };
}
