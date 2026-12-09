import { describe, expect, test } from "vitest";
import { ChatAccessStore, type StoredChatAccess } from "../../src/chat-access/access-store.ts";
import { chatAccessStateBody, chatFromWire, settingsFromWire } from "../../src/chat-access/access-wire.ts";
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

describe("a chat's own access", () => {
  test("is kept by chat, read back cleaned, and a chat that narrows nothing is forgotten", () => {
    const { s, kept } = store({ scope: "machine", action: "ask" });
    s.setChat("7", { scope: "folders", action: "everything", folders: ["/work/a", "rel"], mcp: undefined });
    expect(s.chat("7")).toEqual({ scope: "folders", folders: ["/work/a"] });
    expect(s.chat("8")).toBeUndefined();
    expect(s.chats()).toEqual([["7", { scope: "folders", folders: ["/work/a"] }]]);
    s.setChat("7", {});
    expect(kept()?.chats).toEqual({});
  });

  test("setting the machine keeps the chats, and setting a chat keeps the machine", () => {
    const { s, kept } = store();
    s.setChat("7", { action: "read-only" });
    s.set({ scope: "machine", action: "ask", folders: [], mcp: [], blockedFolders: [] });
    expect(s.chat("7")).toEqual({ action: "read-only" });
    s.setChat("9", { scope: "chat-only" });
    expect(kept()).toMatchObject({ scope: "machine", chats: { "7": { action: "read-only" }, "9": { scope: "chat-only" } } });
  });

  test("a bad chat id or a stored entry that is not an object is refused or skipped", () => {
    const { s } = store({ chats: { abc: { scope: "chat-only" }, "5": "machine" as never, "6": { scope: "root" as never } } });
    expect(() => s.setChat("0", { scope: "chat-only" })).toThrow("chat id");
    expect(() => s.setChat("../x", { scope: "chat-only" })).toThrow("chat id");
    expect(s.chats()).toEqual([]);
  });

  test("a stored list that is not a list narrows to nothing", () => {
    const { s } = store({ chats: { "5": { folders: "/work" as never, mcp: { a: 1 } as never } } });
    expect(s.chat("5")).toEqual({ folders: [], mcp: [] });
  });

  test("tells listeners, so open sessions take the narrower access", () => {
    const { s } = store();
    let heard = 0;
    s.onChange(() => heard++);
    s.setChat("7", { scope: "chat-only" });
    expect(heard).toBe(1);
  });
});

describe("the wire form", () => {
  test("a frame's setting goes in and the state goes out", () => {
    const input = settingsFromWire({ scope: ChatAccessScope.FOLDERS, action: ChatAccessAction.ASK, folders: ["/a"], mcp: ["m"], blockedFolders: [] } as never);
    expect(input).toMatchObject({ scope: "folders", action: "ask", folders: ["/a"], mcp: ["m"] });
    expect(settingsFromWire({ scope: ChatAccessScope.UNSPECIFIED, action: ChatAccessAction.ASK } as never).scope).toBeUndefined();
    expect(settingsFromWire(undefined).scope).toBeUndefined();
  });

  test("a chat's lists count only when the frame says they narrow", () => {
    const wire = { chatId: 3n, scope: ChatAccessScope.UNSPECIFIED, action: ChatAccessAction.READ_ONLY, narrowFolders: false, folders: ["/ignored"], narrowMcp: true, mcp: [] };
    expect(chatFromWire(wire as never)).toEqual({ scope: undefined, action: "read-only", folders: undefined, mcp: [] });
  });

  test("the state says what each AI can keep", () => {
    const body = chatAccessStateBody({ settings: store().s.settings(), chats: [], providerIds: ["claude", "antigravity"], sandboxAvailable: false, platform: "darwin" });
    expect(body.settings).toMatchObject({ scope: ChatAccessScope.FOLDERS, action: ChatAccessAction.ASK });
    const [claude, other] = body.providers ?? [];
    expect(claude?.scopes).toEqual([ChatAccessScope.CHAT_ONLY, ChatAccessScope.FOLDERS, ChatAccessScope.MACHINE]);
    expect(other).toMatchObject({ provider: "antigravity", scopes: [], actions: [ChatAccessAction.READ_ONLY] });
  });
});
