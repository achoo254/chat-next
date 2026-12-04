import { describe, expect, test } from "vitest";
import { ChatAccessStore, type StoredChatAccess } from "../../src/chat-access/access-store.ts";
import { chatAccessStateBody, settingsFromWire } from "../../src/chat-access/access-wire.ts";
import { ChatAccessAction, ChatAccessScope } from "@achoo254/chat-proto/remote/remote";

function store(initial?: StoredChatAccess, projects: string[] = ["/work/a", "/work/b"]) {
  let kept = initial;
  const s = new ChatAccessStore({ read: () => kept, write: (next) => void (kept = next), projectDirs: () => projects });
  return { s, kept: () => kept };
}

describe("ChatAccessStore", () => {
  test("starts asking, with the folders of the machine's projects", () => {
    expect(store().s.settings()).toEqual({ scope: "folders", action: "ask", folders: ["/work/a", "/work/b"], mcp: [], blockedFolders: [] });
  });

  test("a stored setting is read as untrusted: unknown levels fall back, relative folders drop", () => {
    const { s } = store({ scope: "everything" as never, action: "ask", folders: ["/ok", "relative/dir", 7 as never], mcp: [" github ", "", "github"] });
    expect(s.settings()).toMatchObject({ scope: "folders", folders: ["/ok"], mcp: ["github"] });
  });

  test("set keeps the setting, drops what is not a folder or a name, and tells listeners", () => {
    const { s, kept } = store();
    const heard: string[] = [];
    s.onChange((x) => heard.push(x.scope));
    s.set({ scope: "machine", action: "read-only", folders: ["/x", "/x", "no"], mcp: ["jira"], blockedFolders: ["/secret"] });
    expect(kept()).toEqual({ scope: "machine", action: "read-only", folders: ["/x"], mcp: ["jira"], blockedFolders: ["/secret"] });
    expect(heard).toEqual(["machine"]);
  });

  test("an unknown level is refused, so a bad frame never widens access", () => {
    const { s, kept } = store();
    expect(() => s.set({ scope: undefined, action: "ask", folders: [], mcp: [], blockedFolders: [] })).toThrow("scope");
    expect(() => s.set({ scope: "machine", action: "root", folders: [], mcp: [], blockedFolders: [] })).toThrow("action");
    expect(kept()).toBeUndefined();
  });
});

describe("the wire form", () => {
  test("a frame's setting goes in and the state goes out", () => {
    const input = settingsFromWire({ scope: ChatAccessScope.FOLDERS, action: ChatAccessAction.ASK, folders: ["/a"], mcp: ["m"], blockedFolders: [] } as never);
    expect(input).toMatchObject({ scope: "folders", action: "ask", folders: ["/a"], mcp: ["m"] });
    expect(settingsFromWire({ scope: ChatAccessScope.UNSPECIFIED, action: ChatAccessAction.ASK } as never).scope).toBeUndefined();
    expect(settingsFromWire(undefined).scope).toBeUndefined();
  });

  test("the state says what each AI can keep", () => {
    const body = chatAccessStateBody({ settings: store().s.settings(), providerIds: ["claude", "antigravity"], sandboxAvailable: false, platform: "darwin" });
    expect(body.settings).toMatchObject({ scope: ChatAccessScope.FOLDERS, action: ChatAccessAction.ASK });
    const [claude, other] = body.providers ?? [];
    expect(claude?.scopes).toEqual([ChatAccessScope.CHAT_ONLY, ChatAccessScope.FOLDERS, ChatAccessScope.MACHINE]);
    expect(other).toMatchObject({ provider: "antigravity", scopes: [], actions: [ChatAccessAction.READ_ONLY] });
  });
});
