import type { Context } from "grammy";
import { config } from "../../config.js";
import type { AppContainer } from "../bootstrap/app-container.js";
import { logger } from "../../utils/logger.js";
import { stopEventListening } from "../../opencode/events.js";
import { promptQueue } from "../managers/prompt-queue-manager.js";
import { getCurrentProject } from "../stores/settings-store.js";
import { activateChatScope } from "../stores/settings-store.js";
import { detachAttachedSession } from "./attach-service.js";
import { isForegroundBusy } from "./run-control-service.js";
import { getCurrentSession } from "./session-service.js";

export type ChatScopeDeps = Pick<
  AppContainer,
  | "attachManager"
  | "backgroundSessionTracker"
  | "ensureEventSubscription"
  | "foregroundSessionState"
  | "interactionManager"
  | "keyboardManager"
  | "pinnedMessageManager"
  | "resetAggregator"
  | "resetInteractions"
  | "summaryAggregator"
>;

/**
 * Whether another scope can become active now. The bot follows one project and
 * one session at a time, so a switch waits for the running turn, an open menu
 * question and the prompt queue to be empty. A running turn matters most: its
 * events have no way to reach a chat that has already been switched away from.
 */
export function canActivateChatScope(deps: ChatScopeDeps): boolean {
  const session = getCurrentSession();
  const hasLiveTurn =
    session !== null && deps.summaryAggregator.getLiveTurnStartedAt(session.id) !== null;

  return (
    !isForegroundBusy(deps) &&
    !hasLiveTurn &&
    deps.interactionManager.getSnapshot() === null &&
    promptQueue.size() === 0
  );
}

/**
 * Makes the scope's own project, session and pinned dashboard active, dropping
 * the runtime state that belonged to the previous scope. A forum topic is a
 * scope of its own, so each topic can follow a different application.
 */
export async function activateChatScopeForChat(
  ctx: Context,
  chatId: number,
  threadId: number | undefined,
  deps: ChatScopeDeps,
): Promise<void> {
  logger.info(
    `[ChatScope] Activating chat ${chatId}${threadId === undefined ? "" : ` topic ${threadId}`}`,
  );

  detachAttachedSession("chat_scope_switch", deps);
  stopEventListening();
  deps.backgroundSessionTracker.clear();
  deps.resetAggregator();
  deps.resetInteractions("chat_scope_switch");

  try {
    // Unpins the previous chat's dashboard before its id is forgotten.
    await deps.pinnedMessageManager.clear();
  } catch (err) {
    logger.error("[ChatScope] Failed to clear the previous chat's pinned message:", err);
  }

  activateChatScope(chatId, threadId);

  deps.keyboardManager.initialize(ctx.api, chatId);
  deps.pinnedMessageManager.initialize(ctx.api, chatId);

  const project = getCurrentProject();
  if (project?.worktree && config.bot.trackBackgroundSessions) {
    await deps.ensureEventSubscription(project.worktree);
  }
}
