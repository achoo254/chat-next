import { describe, expect, test } from "vitest";
import { type AccessContext, effectiveAccess } from "../../src/chat-access/effective-access.ts";

const FULL = { scopes: ["chat-only", "folders", "machine"], actions: ["read-only", "ask", "free"] } as const;

function ctx(over: Partial<Omit<AccessContext, "machine">> & { machine?: Partial<AccessContext["machine"]> } = {}): AccessContext {
  const { machine, ...rest } = over;
  return {
    machine: { scope: "folders", action: "ask", folders: ["/work/a", "/work/b"], mcp: ["github"], ...machine },
    provider: FULL,
    sandboxAvailable: true,
    platform: "linux",
    ...rest,
  };
}

describe("effectiveAccess", () => {
  test("follows the machine when the chat asks for nothing", () => {
    expect(effectiveAccess(ctx())).toMatchObject({ runnable: true, scope: "folders", action: "ask", folders: ["/work/a", "/work/b"], mcp: ["github"], narrowedBy: [] });
  });

  test("a chat can only narrow the machine, never widen it", () => {
    const narrow = effectiveAccess(ctx({ chat: { scope: "chat-only", action: "read-only" } }));
    expect(narrow).toMatchObject({ scope: "chat-only", action: "read-only", folders: [], mcp: [], narrowedBy: ["chat"] });
    const wide = effectiveAccess(ctx({ chat: { scope: "machine", action: "free", folders: ["/etc", "/work/a/sub"] } }));
    expect(wide).toMatchObject({ scope: "folders", action: "ask", folders: ["/work/a/sub"] });
  });

  test("never asking needs the whole machine, a fenced system and no pushed messages", () => {
    const free = { machine: { scope: "machine" as const, action: "free" as const } };
    expect(effectiveAccess(ctx(free)).action).toBe("free");
    expect(effectiveAccess(ctx({ machine: { ...free.machine, scope: "folders" } })).action).toBe("ask");
    expect(effectiveAccess(ctx({ ...free, platform: "darwin", sandboxAvailable: false }))).toMatchObject({ action: "ask", narrowedBy: ["system"] });
    expect(effectiveAccess(ctx({ ...free, platform: "darwin", sandboxAvailable: true })).action).toBe("free");
    expect(effectiveAccess(ctx({ ...free, platform: "win32", sandboxAvailable: false })).action).toBe("free");
    expect(effectiveAccess(ctx({ ...free, pushesMessages: true }))).toMatchObject({ action: "ask", narrowedBy: ["push"] });
  });

  test("outside MCP servers are off in the narrowest scope and when only reading; a chat can switch off more", () => {
    expect(effectiveAccess(ctx({ machine: { scope: "chat-only" } })).mcp).toEqual([]);
    expect(effectiveAccess(ctx({ machine: { action: "read-only" } })).mcp).toEqual([]);
    expect(effectiveAccess(ctx({ machine: { mcp: ["github", "jira"] }, chat: { mcp: ["jira", "unknown"] } })).mcp).toEqual(["jira"]);
  });

  test("the AI holds only the levels it can keep; with no scope it can keep, the panel does not run", () => {
    const some = { scopes: ["chat-only", "folders"], actions: ["read-only", "ask"] } as const;
    expect(effectiveAccess(ctx({ machine: { scope: "machine", action: "free" }, provider: some }))).toMatchObject({ runnable: true, scope: "folders", action: "ask", narrowedBy: ["provider", "scope"] });
    expect(effectiveAccess(ctx({ provider: { scopes: [], actions: ["read-only"] } })).runnable).toBe(false);
    expect(effectiveAccess(ctx({ provider: { scopes: ["machine"], actions: [] } })).runnable).toBe(false);
  });

  test("a repo is tied only inside what the session may reach", () => {
    expect(effectiveAccess(ctx({ chat: { repo: "/work/a/app" } })).repo).toBe("/work/a/app");
    expect(effectiveAccess(ctx({ chat: { repo: "/elsewhere/app" } })).repo).toBeUndefined();
    expect(effectiveAccess(ctx({ machine: { scope: "chat-only" }, chat: { repo: "/work/a/app" } })).repo).toBeUndefined();
    expect(effectiveAccess(ctx({ machine: { scope: "machine" }, chat: { repo: "/elsewhere/app" } })).repo).toBe("/elsewhere/app");
  });

  test("a sibling folder with the same beginning is not inside", () => {
    expect(effectiveAccess(ctx({ chat: { folders: ["/work/a-other"] } })).folders).toEqual([]);
  });
});
