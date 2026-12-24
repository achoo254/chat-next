// The system fence of a chat session that never asks, on macOS: credential folders, tunelo's config and the owner's closed
// folders are denied; the chats' session folders stay open.
import { describe, expect, test } from "vitest";
import { chatFence, chatSandboxAvailable } from "../../src/chat-access/chat-fence.ts";

describe("chatFence", () => {
  test("denies the credential folders, tunelo's config and what the owner closed; opens the session folders", () => {
    const fence = chatFence({ home: "/Users/u", configDir: "/Users/u/.config/tunelo", blocked: ["/Users/u/private"], open: ["/Users/u/.config/tunelo/data/chat-sessions"] });
    expect(fence.deny).toEqual(expect.arrayContaining(["/Users/u/.ssh", "/Users/u/.aws", "/Users/u/.config/gh", "/Users/u/Library/Mobile Documents/com~apple~CloudDocs/ENV production", "/Volumes/ENV-PROD", "/Volumes/ENV-WORK", "/Users/u/.config/tunelo", "/Users/u/private"]));
    // Claude needs its own sign-in folder to run; the adapter opens the account it uses.
    expect(fence.deny).not.toContain("/Users/u/.claude");
    expect(fence.allow).toEqual(["/Users/u/.config/tunelo/data/chat-sessions"]);
  });

  test("is there only on macOS with sandbox-exec", () => {
    expect(chatSandboxAvailable("darwin", () => true)).toBe(true);
    expect(chatSandboxAvailable("darwin", () => false)).toBe(false);
    expect(chatSandboxAvailable("linux", () => true)).toBe(false);
  });
});
