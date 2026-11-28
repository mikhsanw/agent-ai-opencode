import os from "node:os";
import path from "node:path";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ProjectInfo } from "../../../src/app/types/project.js";
import type { SessionInfo } from "../../../src/app/types/session.js";
import { setRuntimeMode } from "../../../src/runtime/mode.js";
import {
  __resetSettingsForTests,
  activateChatScope,
  flushSettings,
  getActiveChatId,
  getCurrentProject,
  getCurrentSession,
  getPinnedMessageId,
  getTopicIdForChat,
  loadSettings,
  setCurrentProject,
  setCurrentSession,
  setPinnedMessageId,
} from "../../../src/app/stores/settings-store.js";

const DEFAULT_CHAT_ID = 123456789;
const GROUP_CHAT_ID = -1001234567890;

const kmipnProject: ProjectInfo = { id: "kmipn", worktree: "/apps/kmipn2027" };
const webTiProject: ProjectInfo = { id: "web-ti", worktree: "/apps/web-ti-polbeng" };
const kmipnSession: SessionInfo = {
  id: "session-kmipn",
  title: "KMIPN",
  directory: kmipnProject.worktree,
};
const webTiSession: SessionInfo = {
  id: "session-ti",
  title: "Web TI",
  directory: webTiProject.worktree,
};

describe("app/stores/settings-store chat scopes", () => {
  let tempHome: string;

  beforeEach(async () => {
    tempHome = await mkdtemp(path.join(os.tmpdir(), "opencode-telegram-chat-scopes-"));
    process.env.OPENCODE_TELEGRAM_HOME = tempHome;
    setRuntimeMode("installed");
    __resetSettingsForTests();
    await loadSettings();
  });

  afterEach(async () => {
    await flushSettings();
    await rm(tempHome, { recursive: true, force: true });
  });

  it("starts on the allowed user's chat when settings have no scopes yet", () => {
    expect(getActiveChatId()).toBe(DEFAULT_CHAT_ID);
  });

  it("keeps each chat's project, session and pinned id apart", () => {
    setCurrentProject(kmipnProject);
    setCurrentSession(kmipnSession);
    setPinnedMessageId(11);

    activateChatScope(GROUP_CHAT_ID);
    expect(getCurrentProject()).toBeUndefined();
    expect(getCurrentSession()).toBeUndefined();
    expect(getPinnedMessageId()).toBeUndefined();

    setCurrentProject(webTiProject);
    setCurrentSession(webTiSession);
    setPinnedMessageId(22);

    activateChatScope(DEFAULT_CHAT_ID);
    expect(getCurrentProject()).toEqual(kmipnProject);
    expect(getCurrentSession()).toEqual(kmipnSession);
    expect(getPinnedMessageId()).toBe(11);

    activateChatScope(GROUP_CHAT_ID);
    expect(getCurrentProject()).toEqual(webTiProject);
    expect(getCurrentSession()).toEqual(webTiSession);
    expect(getPinnedMessageId()).toBe(22);
  });

  it("keeps each forum topic of one group apart", () => {
    activateChatScope(GROUP_CHAT_ID, 11);
    setCurrentProject(kmipnProject);
    setCurrentSession(kmipnSession);

    activateChatScope(GROUP_CHAT_ID, 22);
    expect(getCurrentProject()).toBeUndefined();
    setCurrentProject(webTiProject);

    activateChatScope(GROUP_CHAT_ID, 11);
    expect(getCurrentProject()).toEqual(kmipnProject);
    expect(getCurrentSession()).toEqual(kmipnSession);

    activateChatScope(GROUP_CHAT_ID, 22);
    expect(getCurrentProject()).toEqual(webTiProject);
  });

  it("remembers the topic each chat uses for outgoing messages", () => {
    activateChatScope(GROUP_CHAT_ID, 11);
    expect(getTopicIdForChat(GROUP_CHAT_ID)).toBe(11);

    // Another chat becoming active must not forget the group's topic.
    activateChatScope(DEFAULT_CHAT_ID);
    expect(getTopicIdForChat(GROUP_CHAT_ID)).toBe(11);

    // Writing in the group's General topic clears it again.
    activateChatScope(GROUP_CHAT_ID);
    expect(getTopicIdForChat(GROUP_CHAT_ID)).toBeUndefined();
  });

  it("treats the group's General topic as the group's own scope", () => {
    activateChatScope(GROUP_CHAT_ID);
    setCurrentProject(kmipnProject);

    activateChatScope(GROUP_CHAT_ID, 11);
    expect(getCurrentProject()).toBeUndefined();

    activateChatScope(GROUP_CHAT_ID);
    expect(getCurrentProject()).toEqual(kmipnProject);
  });

  it("does nothing when the requested chat is already active", () => {
    setCurrentProject(kmipnProject);

    activateChatScope(DEFAULT_CHAT_ID);

    expect(getCurrentProject()).toEqual(kmipnProject);
  });

  it("persists the scopes so a restart restores the active chat", async () => {
    setCurrentProject(kmipnProject);
    activateChatScope(GROUP_CHAT_ID);
    setCurrentProject(webTiProject);
    await flushSettings();

    const stored = JSON.parse(
      await readFile(path.join(tempHome, "settings.json"), "utf-8"),
    ) as {
      activeChatId: number;
      chatScopes: Record<string, { project?: ProjectInfo }>;
    };

    expect(stored.activeChatId).toBe(GROUP_CHAT_ID);
    expect(stored.chatScopes[String(DEFAULT_CHAT_ID)]?.project).toEqual(kmipnProject);
    expect(stored.chatScopes[String(GROUP_CHAT_ID)]?.project).toEqual(webTiProject);

    __resetSettingsForTests();
    await loadSettings();

    expect(getActiveChatId()).toBe(GROUP_CHAT_ID);
    expect(getCurrentProject()).toEqual(webTiProject);
  });
});
