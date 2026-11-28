import type { ModelInfo } from "./model.js";
import type { ProjectInfo } from "./project.js";
import type { SessionDirectoryCacheInfo, SessionInfo } from "./session.js";
import type { ScheduledTask } from "./scheduled-task.js";

export type ResponseStreamingMode = "edit" | "draft";

export type PromptQueueMode = "off" | "queue" | "steer";

export interface ScheduledTaskSessionIgnoreInfo {
  sessionId: string;
  createdAt: string;
}

/**
 * What a single Telegram chat (private chat or group) keeps between messages:
 * its project, its followed session and its pinned dashboard. The fields at the
 * top of Settings mirror the active chat so the rest of the code keeps reading
 * one place.
 */
export interface ChatScope {
  project?: ProjectInfo | undefined;
  session?: SessionInfo | undefined;
  pinnedMessageId?: number | undefined;
}

export interface Settings {
  activeChatId?: number | undefined;
  /** Forum topic the active chat scope belongs to; absent for plain chats. */
  activeThreadId?: number | undefined;
  /** Last forum topic used per chat id, so outgoing messages keep their topic. */
  chatTopics?: Record<string, number> | undefined;
  chatScopes?: Record<string, ChatScope> | undefined;
  currentProject?: ProjectInfo | undefined;
  currentSession?: SessionInfo | undefined;
  currentAgent?: string | undefined;
  currentModel?: ModelInfo | undefined;
  pinnedMessageId?: number | undefined;
  ttsMode?: "off" | "all" | "auto" | undefined;
  compactOutputMode?: boolean | undefined;
  deleteCompactProgressOnFinish?: boolean | undefined;
  showThinkingContent?: boolean | undefined;
  showAssistantRunFooter?: boolean | undefined;
  pinnedDashboardEnabled?: boolean | undefined;
  responseStreamingMode?: ResponseStreamingMode | undefined;
  sendDiffFileAttachments?: boolean | undefined;
  promptQueueEnabled?: boolean | undefined;
  promptQueueMode?: PromptQueueMode | undefined;
  sessionDirectoryCache?: SessionDirectoryCacheInfo | undefined;
  scheduledTasks?: ScheduledTask[] | undefined;
  scheduledTaskSessionIgnores?: ScheduledTaskSessionIgnoreInfo[] | undefined;
}
