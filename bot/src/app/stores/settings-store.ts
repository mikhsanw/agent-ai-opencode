import path from "node:path";
import type { ModelInfo } from "../types/model.js";
import type { ProjectInfo } from "../types/project.js";
import type { SessionDirectoryCacheInfo, SessionInfo } from "../types/session.js";
import { cloneScheduledTask, type ScheduledTask } from "../types/scheduled-task.js";
import type {
  ChatScope,
  PromptQueueMode,
  ResponseStreamingMode,
  ScheduledTaskSessionIgnoreInfo,
  Settings,
} from "../types/settings.js";
import { config } from "../../config.js";
import { getRuntimePaths } from "../../runtime/paths.js";
import { logger } from "../../utils/logger.js";

function cloneScheduledTasks(tasks: ScheduledTask[] | undefined): ScheduledTask[] | undefined {
  return tasks?.map((task) => cloneScheduledTask(task));
}

function cloneScheduledTaskSessionIgnores(
  ignores: ScheduledTaskSessionIgnoreInfo[] | undefined,
): ScheduledTaskSessionIgnoreInfo[] | undefined {
  return ignores?.map((ignore) => ({ ...ignore }));
}

function getSettingsFilePath(): string {
  return getRuntimePaths().settingsFilePath;
}

function getSettingsBackupFilePath(): string {
  return `${getSettingsFilePath()}.bak`;
}

// Lives next to the target file so the rename never crosses a volume boundary.
function getSettingsTempFilePath(): string {
  return `${getSettingsFilePath()}.tmp`;
}

// Set when settings were recovered from the backup: the target file still holds
// the damaged content, so rotating it into the backup would destroy the only
// good copy. Cleared by the first successful write.
let skipNextBackupRotation = false;

function isFileNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

async function readSettingsFileAt(filePath: string): Promise<Settings> {
  const fs = await import("fs/promises");
  const content = await fs.readFile(filePath, "utf-8");
  return JSON.parse(content) as Settings;
}

async function readSettingsFile(): Promise<Settings> {
  const settingsFilePath = getSettingsFilePath();
  const backupFilePath = getSettingsBackupFilePath();

  try {
    return await readSettingsFileAt(settingsFilePath);
  } catch (primaryError) {
    if (!isFileNotFound(primaryError)) {
      logger.warn(
        `[SettingsManager] Cannot read settings file ${settingsFilePath}:`,
        primaryError,
      );
    }

    try {
      const backupSettings = await readSettingsFileAt(backupFilePath);
      logger.warn(`[SettingsManager] Recovered settings from backup ${backupFilePath}`);
      skipNextBackupRotation = true;
      return backupSettings;
    } catch (backupError) {
      if (isFileNotFound(primaryError) && isFileNotFound(backupError)) {
        return {};
      }

      logger.error(
        `[SettingsManager] Settings file ${settingsFilePath} and its backup ${backupFilePath} are both unusable.`,
        { primaryError, backupError },
      );
      throw new Error(
        `Cannot read settings: ${settingsFilePath} and its backup ${backupFilePath} are both unusable. ` +
          "Both files were left untouched - fix or remove them manually and start the bot again.",
      );
    }
  }
}

async function writeSettingsFileAtomically(settings: Settings): Promise<void> {
  const fs = await import("fs/promises");
  const settingsFilePath = getSettingsFilePath();
  const tempFilePath = getSettingsTempFilePath();

  await fs.mkdir(path.dirname(settingsFilePath), { recursive: true });

  try {
    await fs.writeFile(tempFilePath, JSON.stringify(settings, null, 2));

    if (!skipNextBackupRotation) {
      try {
        await fs.rename(settingsFilePath, getSettingsBackupFilePath());
      } catch (error) {
        // Nothing to back up on the very first write.
        if (!isFileNotFound(error)) {
          throw error;
        }
      }
    }

    await fs.rename(tempFilePath, settingsFilePath);
    skipNextBackupRotation = false;
  } catch (error) {
    await fs.rm(tempFilePath, { force: true }).catch(() => {
      // Best-effort cleanup of the temporary file.
    });
    throw error;
  }
}

let settingsWriteQueue: Promise<void> = Promise.resolve();

function writeSettingsFile(settings: Settings): Promise<void> {
  settingsWriteQueue = settingsWriteQueue
    .catch(() => {
      // Keep write queue alive after failed writes.
    })
    .then(async () => {
      try {
        await writeSettingsFileAtomically(settings);
      } catch (err) {
        logger.error("[SettingsManager] Error writing settings file:", err);
      }
    });

  return settingsWriteQueue;
}

// Awaits the writes queued at the moment of the call; writes queued later are not
// covered. That is enough for shutdown, where everything able to write is already
// stopped. The queue never rejects - writeSettingsFile handles its own errors.
export function flushSettings(): Promise<void> {
  return settingsWriteQueue;
}

let currentSettings: Settings = {};

function getChatScopes(): Record<string, ChatScope> {
  return (currentSettings.chatScopes ??= {});
}

/**
 * Key of a scope. A forum topic gets its own scope, so a group can host one
 * application per topic; a plain chat keeps the bare chat id as its key.
 */
function getChatScopeKey(chatId: number, threadId: number | undefined): string {
  return threadId === undefined ? String(chatId) : `${chatId}:${threadId}`;
}

/**
 * Copies the active chat's project, session and pinned dashboard id into its
 * scope, so switching to another chat cannot drop them.
 */
function syncActiveChatScope(): void {
  const chatId = currentSettings.activeChatId;
  if (chatId === undefined) {
    return;
  }

  const scopes = getChatScopes();
  const key = getChatScopeKey(chatId, currentSettings.activeThreadId);
  const scope: ChatScope = { ...scopes[key] };

  if (currentSettings.currentProject) {
    scope.project = currentSettings.currentProject;
  } else {
    delete scope.project;
  }

  if (currentSettings.currentSession) {
    scope.session = currentSettings.currentSession;
  } else {
    delete scope.session;
  }

  if (currentSettings.pinnedMessageId !== undefined) {
    scope.pinnedMessageId = currentSettings.pinnedMessageId;
  } else {
    delete scope.pinnedMessageId;
  }

  scopes[key] = scope;
}

/** The chat whose project and session the rest of the code currently sees. */
export function getActiveChatId(): number {
  return currentSettings.activeChatId ?? config.telegram.allowedUserId;
}

/** The forum topic of the active scope, or undefined for a plain chat. */
export function getActiveThreadId(): number | undefined {
  return currentSettings.activeThreadId;
}

function getChatTopics(): Record<string, number> {
  return (currentSettings.chatTopics ??= {});
}

/**
 * Topic a chat last used. Outgoing messages follow this instead of the active
 * scope, so a reply to a topic stays in that topic even when another chat has
 * become active meanwhile.
 */
export function getTopicIdForChat(chatId: number): number | undefined {
  return getChatTopics()[String(chatId)];
}

/**
 * Makes another scope the active one: the previous scope's values are saved
 * first, then the target scope's project, session and pinned id are loaded.
 * A forum topic is its own scope, so every topic keeps a separate app.
 * The caller is responsible for dropping runtime state (event subscription,
 * aggregator) that still belongs to the previous project.
 */
export function activateChatScope(chatId: number, threadId?: number): void {
  if (getActiveChatId() === chatId && getActiveThreadId() === threadId) {
    return;
  }

  syncActiveChatScope();

  currentSettings.activeChatId = chatId;
  currentSettings.activeThreadId = threadId;
  const chatTopics = getChatTopics();
  if (threadId === undefined) {
    delete chatTopics[String(chatId)];
  } else {
    chatTopics[String(chatId)] = threadId;
  }
  const scope = getChatScopes()[getChatScopeKey(chatId, threadId)] ?? {};

  currentSettings.currentProject = scope.project;
  currentSettings.currentSession = scope.session;
  currentSettings.pinnedMessageId = scope.pinnedMessageId;

  void writeSettingsFile(currentSettings);
}

export function getCurrentProject(): ProjectInfo | undefined {
  return currentSettings.currentProject;
}

export function setCurrentProject(projectInfo: ProjectInfo): void {
  currentSettings.currentProject = projectInfo;
  syncActiveChatScope();
  void writeSettingsFile(currentSettings);
}

export function clearProject(): void {
  currentSettings.currentProject = undefined;
  syncActiveChatScope();
  void writeSettingsFile(currentSettings);
}

export function getCurrentSession(): SessionInfo | undefined {
  return currentSettings.currentSession;
}

export function setCurrentSession(sessionInfo: SessionInfo): void {
  currentSettings.currentSession = sessionInfo;
  syncActiveChatScope();
  void writeSettingsFile(currentSettings);
}

export function clearSession(): void {
  currentSettings.currentSession = undefined;
  syncActiveChatScope();
  void writeSettingsFile(currentSettings);
}

export type TtsMode = "off" | "all" | "auto";

export function getTtsMode(): TtsMode {
  return currentSettings.ttsMode ?? "off";
}

export function setTtsMode(mode: TtsMode): void {
  currentSettings.ttsMode = mode;
  void writeSettingsFile(currentSettings);
}

export function getCompactOutputMode(): boolean {
  return currentSettings.compactOutputMode ?? false;
}

export function setCompactOutputMode(enabled: boolean): void {
  currentSettings.compactOutputMode = enabled;
  void writeSettingsFile(currentSettings);
}

export function getDeleteCompactProgressOnFinish(): boolean {
  return currentSettings.deleteCompactProgressOnFinish ?? false;
}

export function setDeleteCompactProgressOnFinish(enabled: boolean): void {
  currentSettings.deleteCompactProgressOnFinish = enabled;
  void writeSettingsFile(currentSettings);
}

export function getShowThinkingContent(): boolean {
  return currentSettings.showThinkingContent ?? true;
}

export function setShowThinkingContent(enabled: boolean): void {
  currentSettings.showThinkingContent = enabled;
  void writeSettingsFile(currentSettings);
}

export function getShowAssistantRunFooter(): boolean {
  return currentSettings.showAssistantRunFooter ?? true;
}

export function setShowAssistantRunFooter(enabled: boolean): void {
  currentSettings.showAssistantRunFooter = enabled;
  void writeSettingsFile(currentSettings);
}

export function getPinnedDashboardEnabled(): boolean {
  return currentSettings.pinnedDashboardEnabled ?? true;
}

export function setPinnedDashboardEnabled(enabled: boolean): void {
  currentSettings.pinnedDashboardEnabled = enabled;
  void writeSettingsFile(currentSettings);
}

export type { PromptQueueMode, ResponseStreamingMode };

export function getResponseStreamingMode(): ResponseStreamingMode {
  return currentSettings.responseStreamingMode === "draft" ? "draft" : "edit";
}

export function setResponseStreamingMode(mode: ResponseStreamingMode): void {
  currentSettings.responseStreamingMode = mode;
  void writeSettingsFile(currentSettings);
}

export function getSendDiffFileAttachments(): boolean {
  return currentSettings.sendDiffFileAttachments ?? true;
}

export function setSendDiffFileAttachments(enabled: boolean): void {
  currentSettings.sendDiffFileAttachments = enabled;
  void writeSettingsFile(currentSettings);
}

/**
 * The message queue mode in effect for the configured OpenCode server. V1 keeps its
 * released On/Off boolean (off by default); V2 stores its own mode (steer by default),
 * so neither version's choice moves the other's.
 */
export function getPromptQueueMode(): PromptQueueMode {
  if (config.opencode.serverVersion === "v2") {
    return currentSettings.promptQueueMode ?? "steer";
  }

  return currentSettings.promptQueueEnabled === true ? "queue" : "off";
}

export function setPromptQueueMode(mode: PromptQueueMode): void {
  if (config.opencode.serverVersion === "v2") {
    currentSettings.promptQueueMode = mode;
  } else {
    currentSettings.promptQueueEnabled = mode !== "off";
  }
  void writeSettingsFile(currentSettings);
}

export function getCurrentAgent(): string | undefined {
  return currentSettings.currentAgent;
}

export function setCurrentAgent(agentName: string): void {
  currentSettings.currentAgent = agentName;
  void writeSettingsFile(currentSettings);
}

export function clearCurrentAgent(): void {
  currentSettings.currentAgent = undefined;
  void writeSettingsFile(currentSettings);
}

export function getCurrentModel(): ModelInfo | undefined {
  return currentSettings.currentModel;
}

export function setCurrentModel(modelInfo: ModelInfo): void {
  currentSettings.currentModel = modelInfo;
  void writeSettingsFile(currentSettings);
}

export function clearCurrentModel(): void {
  currentSettings.currentModel = undefined;
  void writeSettingsFile(currentSettings);
}

export function getPinnedMessageId(): number | undefined {
  return currentSettings.pinnedMessageId;
}

export function setPinnedMessageId(messageId: number): void {
  currentSettings.pinnedMessageId = messageId;
  syncActiveChatScope();
  void writeSettingsFile(currentSettings);
}

export function clearPinnedMessageId(): void {
  currentSettings.pinnedMessageId = undefined;
  syncActiveChatScope();
  void writeSettingsFile(currentSettings);
}

export function getSessionDirectoryCache(): SessionDirectoryCacheInfo | undefined {
  return currentSettings.sessionDirectoryCache;
}

export function setSessionDirectoryCache(cache: SessionDirectoryCacheInfo): Promise<void> {
  currentSettings.sessionDirectoryCache = cache;
  return writeSettingsFile(currentSettings);
}

export function clearSessionDirectoryCache(): void {
  currentSettings.sessionDirectoryCache = undefined;
  void writeSettingsFile(currentSettings);
}

export function getScheduledTasks(): ScheduledTask[] {
  return cloneScheduledTasks(currentSettings.scheduledTasks) ?? [];
}

export function setScheduledTasks(tasks: ScheduledTask[]): Promise<void> {
  currentSettings.scheduledTasks = cloneScheduledTasks(tasks);
  return writeSettingsFile(currentSettings);
}

export function getScheduledTaskSessionIgnores(): ScheduledTaskSessionIgnoreInfo[] {
  return cloneScheduledTaskSessionIgnores(currentSettings.scheduledTaskSessionIgnores) ?? [];
}

export function setScheduledTaskSessionIgnores(
  ignores: ScheduledTaskSessionIgnoreInfo[],
): Promise<void> {
  currentSettings.scheduledTaskSessionIgnores = cloneScheduledTaskSessionIgnores(ignores);
  return writeSettingsFile(currentSettings);
}

export function __resetSettingsForTests(): void {
  currentSettings = {};
  settingsWriteQueue = Promise.resolve();
  skipNextBackupRotation = false;
}

const VALID_TTS_MODES: readonly TtsMode[] = ["off", "all", "auto"];
const VALID_STREAMING_MODES: readonly ResponseStreamingMode[] = ["edit", "draft"];

function applyInitialSettingsPreset(preset: Record<string, unknown>): void {
  const knownKeys = new Set([
    "ttsMode",
    "compactOutputMode",
    "deleteCompactProgressOnFinish",
    "showThinkingContent",
    "showAssistantRunFooter",
    "pinnedDashboardEnabled",
    "responseStreamingMode",
    "sendDiffFileAttachments",
    "promptQueueEnabled",
  ]);

  for (const [key, value] of Object.entries(preset)) {
    if (!knownKeys.has(key)) {
      throw new Error(
        `INITIAL_SETTINGS_PRESET: unknown key "${key}". Supported keys: ${[...knownKeys].join(", ")}.`,
      );
    }
    if (key === "ttsMode") {
      if (typeof value !== "string" || !VALID_TTS_MODES.includes(value as TtsMode)) {
        throw new Error(
          `INITIAL_SETTINGS_PRESET: invalid value for "ttsMode"; expected one of ${VALID_TTS_MODES.join(", ")}.`,
        );
      }
      if (currentSettings.ttsMode === undefined) {
        currentSettings.ttsMode = value as TtsMode;
      }
    } else if (key === "responseStreamingMode") {
      if (
        typeof value !== "string" ||
        !VALID_STREAMING_MODES.includes(value as ResponseStreamingMode)
      ) {
        throw new Error(
          `INITIAL_SETTINGS_PRESET: invalid value for "responseStreamingMode"; expected one of ${VALID_STREAMING_MODES.join(", ")}.`,
        );
      }
      if (currentSettings.responseStreamingMode === undefined) {
        currentSettings.responseStreamingMode = value as ResponseStreamingMode;
      }
    } else {
      // Boolean settings: compactOutputMode, deleteCompactProgressOnFinish, showThinkingContent, showAssistantRunFooter, pinnedDashboardEnabled, sendDiffFileAttachments, promptQueueEnabled
      if (typeof value !== "boolean") {
        throw new Error(
          `INITIAL_SETTINGS_PRESET: "${key}" must be a boolean.`,
        );
      }
      switch (key) {
        case "compactOutputMode":
          if (currentSettings.compactOutputMode === undefined)
            currentSettings.compactOutputMode = value;
          break;
        case "deleteCompactProgressOnFinish":
          if (currentSettings.deleteCompactProgressOnFinish === undefined)
            currentSettings.deleteCompactProgressOnFinish = value;
          break;
        case "showThinkingContent":
          if (currentSettings.showThinkingContent === undefined)
            currentSettings.showThinkingContent = value;
          break;
        case "showAssistantRunFooter":
          if (currentSettings.showAssistantRunFooter === undefined)
            currentSettings.showAssistantRunFooter = value;
          break;
        case "pinnedDashboardEnabled":
          if (currentSettings.pinnedDashboardEnabled === undefined)
            currentSettings.pinnedDashboardEnabled = value;
          break;
        case "sendDiffFileAttachments":
          if (currentSettings.sendDiffFileAttachments === undefined)
            currentSettings.sendDiffFileAttachments = value;
          break;
        case "promptQueueEnabled":
          if (currentSettings.promptQueueEnabled === undefined)
            currentSettings.promptQueueEnabled = value;
          break;
      }
    }
  }
}

export async function loadSettings(): Promise<void> {
  const loadedSettings = (await readSettingsFile()) as Settings & {
    serverProcess?: unknown;
    toolMessagesIntervalSec?: unknown;
  };

  let requiresRewrite = false;

  if ("toolMessagesIntervalSec" in loadedSettings) {
    delete loadedSettings.toolMessagesIntervalSec;
    requiresRewrite = true;
  }

  if ("serverProcess" in loadedSettings) {
    delete loadedSettings.serverProcess;
    requiresRewrite = true;
  }

  // Migrate old ttsEnabled boolean to new ttsMode
  if ("ttsEnabled" in loadedSettings) {
    const oldEnabled = (loadedSettings as Record<string, unknown>).ttsEnabled;
    loadedSettings.ttsMode = oldEnabled === true ? "all" : "off";
    delete (loadedSettings as Record<string, unknown>).ttsEnabled;
    requiresRewrite = true;
  }

  currentSettings = loadedSettings;
  currentSettings.scheduledTasks = cloneScheduledTasks(loadedSettings.scheduledTasks) ?? [];
  currentSettings.scheduledTaskSessionIgnores =
    cloneScheduledTaskSessionIgnores(loadedSettings.scheduledTaskSessionIgnores) ?? [];

  // Settings written before per-chat scopes keep their project and session as the
  // scope of the default chat, so a single-chat setup behaves as before.
  currentSettings.activeChatId ??= config.telegram.allowedUserId;
  const chatScopes = (currentSettings.chatScopes ??= {});
  const activeChatKey = String(currentSettings.activeChatId);
  if (!chatScopes[activeChatKey]) {
    chatScopes[activeChatKey] = {
      project: currentSettings.currentProject,
      session: currentSettings.currentSession,
      pinnedMessageId: currentSettings.pinnedMessageId,
    };
  }

  applyInitialSettingsPreset(config.bot.initialSettingsPreset);

  if (requiresRewrite) {
    void writeSettingsFile(currentSettings);
  }
}
