import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  session: null as { id: string } | null,
  liveTurnStartedAt: null as number | null,
}));

vi.mock("../../../src/app/services/session-service.js", () => ({
  getCurrentSession: () => mocks.session,
}));

import { promptQueue } from "../../../src/app/managers/prompt-queue-manager.js";
import {
  canActivateChatScope,
  type ChatScopeDeps,
} from "../../../src/app/services/chat-scope-service.js";

function createDeps(overrides: Partial<Record<"busy" | "interaction", unknown>> = {}) {
  return {
    foregroundSessionState: { isBusy: () => overrides.busy === true },
    attachManager: { isBusy: () => false },
    interactionManager: {
      getSnapshot: () => (overrides.interaction === undefined ? null : overrides.interaction),
    },
    summaryAggregator: {
      getLiveTurnStartedAt: () => mocks.liveTurnStartedAt,
    },
  } as unknown as ChatScopeDeps;
}

describe("app/services/chat-scope-service canActivateChatScope", () => {
  beforeEach(() => {
    mocks.session = null;
    mocks.liveTurnStartedAt = null;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("allows a switch while nothing is running", () => {
    expect(canActivateChatScope(createDeps())).toBe(true);
  });

  it("refuses a switch while the agent is busy", () => {
    expect(canActivateChatScope(createDeps({ busy: true }))).toBe(false);
  });

  it("refuses a switch while a turn is still streaming into the current session", () => {
    mocks.session = { id: "ses-1" };
    mocks.liveTurnStartedAt = Date.now();

    expect(canActivateChatScope(createDeps())).toBe(false);
  });

  it("allows a switch once the live turn ended", () => {
    mocks.session = { id: "ses-1" };
    mocks.liveTurnStartedAt = null;

    expect(canActivateChatScope(createDeps())).toBe(true);
  });

  it("refuses a switch while a menu waits for input", () => {
    expect(canActivateChatScope(createDeps({ interaction: { kind: "question" } }))).toBe(false);
  });

  it("refuses a switch while prompts are queued for the current session", () => {
    vi.spyOn(promptQueue, "size").mockReturnValue(1);

    expect(canActivateChatScope(createDeps())).toBe(false);
  });
});
