import { afterEach, describe, expect, it, vi } from "vitest";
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
  } as unknown as ChatScopeDeps;
}

describe("app/services/chat-scope-service canActivateChatScope", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("allows a switch while nothing is running", () => {
    expect(canActivateChatScope(createDeps())).toBe(true);
  });

  it("refuses a switch while the agent is busy", () => {
    expect(canActivateChatScope(createDeps({ busy: true }))).toBe(false);
  });

  it("refuses a switch while a menu waits for input", () => {
    expect(canActivateChatScope(createDeps({ interaction: { kind: "question" } }))).toBe(false);
  });

  it("refuses a switch while prompts are queued for the current session", () => {
    vi.spyOn(promptQueue, "size").mockReturnValue(1);

    expect(canActivateChatScope(createDeps())).toBe(false);
  });
});
