// A chat session that never asks runs its claude under the chat fence on macOS, with Claude Code's own sandbox off; where
// the fence cannot be put up, the session asks instead of never asking.
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { createClaudeProvider } from "../../src/providers/claude/index.ts";
import type { AskUser, SessionPolicy } from "../../src/providers/types.ts";
import { SANDBOX_EXEC } from "../../src/safety/mac-sandbox.ts";
import { fakeQuery } from "../fake-sdk.ts";
import { tempDir } from "../harness.ts";

const askUser = (async () => ({ decision: "deny" })) as unknown as AskUser;

async function start(fence: { deny: string[]; allow: string[] } | undefined) {
  const sdk = fakeQuery();
  const provider = createClaudeProvider({ query: sdk.fn, findBinary: async () => "/opt/claude" });
  const sandboxDir = tempDir();
  const policy: SessionPolicy = {
    dir: tempDir(),
    mcpServers: {},
    projectSettings: false,
    isSensitive: () => false,
    macFolders: { ungrantedIn: () => undefined, askAndWait: async () => "granted", aiFences: () => ({ deny: [], allow: [] }), sandboxDir },
    askEveryWrite: true,
    chatAccess: { scope: "machine", action: "free", dirs: [], blocked: [], memoryOff: false, ...(fence ? { fence } : {}) },
  };
  const session = await provider.start({ policy, askUser });
  await session.close();
  const options = sdk.log.options.at(-1);
  if (!options) throw new Error("no session");
  return options;
}

const fenceWorks = process.platform === "darwin" && existsSync(SANDBOX_EXEC);

describe("a chat session that never asks", () => {
  test("runs under the chat fence with Claude Code's own sandbox off, or asks when the fence cannot be put up", async () => {
    const options = await start({ deny: ["/home/u/.ssh"], allow: ["/home/u/chat-sessions"] });
    if (fenceWorks) {
      const program = options.pathToClaudeCodeExecutable ?? "";
      expect(program).not.toBe("/opt/claude");
      const profile = readFileSync(program.replace(/\.sh$/, ".sb"), "utf8");
      expect(profile).toContain('(deny file-read* file-write* (subpath "/home/u/.ssh"))');
      expect(profile).toContain('(subpath "/home/u/chat-sessions")');
      expect(options.permissionMode).toBe("bypassPermissions");
      expect(options.settings).toMatchObject({ sandbox: { enabled: false } });
    } else {
      expect(options.pathToClaudeCodeExecutable).toBe("/opt/claude");
      expect(options.permissionMode).toBe("default");
      expect(options.allowDangerouslySkipPermissions).toBeUndefined();
    }
  });

  test("without a fence (not macOS) the levels hold as before", async () => {
    const options = await start(undefined);
    expect(options.permissionMode).toBe("bypassPermissions");
    expect((options.settings as { sandbox?: unknown } | undefined)?.sandbox).toBeUndefined();
  });
});
