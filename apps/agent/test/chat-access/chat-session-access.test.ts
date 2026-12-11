// The access the machine's owner gives chat conversations reaches the session the core opens, follows a change of the
// setting (less stops the session at once, more from the next message) and keeps a chat's session out of a terminal.
import { TurnState } from "@achoo254/chat-proto/remote/remote";
import { afterEach, describe, expect, test } from "vitest";
import { type AccessContext, effectiveAccess } from "../../src/chat-access/effective-access.ts";
import { providerLimits } from "../../src/chat-access/provider-limits.ts";
import { fakeProvider } from "../fake-provider.ts";
import { byCase, makeCore, tempDir, until } from "../harness.ts";

const consent = { sensitive: false, projectSettings: false };
const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const stop of stops.splice(0)) await stop();
});

type Machine = AccessContext["machine"];

function setup(first: Machine, blocked: string[] = [], pushing: () => boolean = () => false) {
	const provider = fakeProvider("claude");
	let machine = first;
	const { core } = makeCore([provider], {
		more: {
			isKnownFolder: () => true,
			isTrusted: () => true,
			mcpServers: { files: { command: "x" }, mail: { command: "y" } } as never,
			chatAccess: (id) => ({
				access: effectiveAccess({ machine, provider: providerLimits(id), pushesMessages: pushing(), sandboxAvailable: false, platform: "linux" }),
				blocked,
			}),
		},
	});
	stops.push(() => core.stop());
	const open = (chatId: bigint, dir = "", memoryOff = false, loadProject = false) =>
		core.create({ provider: "claude", model: "", dir, text: "hi", consent: { ...consent, projectSettings: loadProject }, device: "phone", chat: { chatId, title: "Team", app: "", memoryOff } });
	return { core, provider, open, repoRoot: tempDir("repo-"), set: (next: Machine) => void (machine = next) };
}

const machine = (over: Partial<Machine> = {}): Machine => ({ scope: "folders", action: "ask", folders: ["/work/a"], mcp: ["files"], ...over });

describe("a chat session's access", () => {
	test("opens with the levels, the folders and only the MCP servers the machine allows", async () => {
		const s = setup(machine(), ["/home/u/secret"]);
		await s.open(1n);
		const policy = s.provider.log.policies?.[0];
		expect(policy?.chatAccess).toMatchObject({ scope: "folders", action: "ask", blocked: ["/home/u/secret"] });
		expect(policy?.chatAccess?.dirs).toContain("/work/a");
		expect(Object.keys(policy?.mcpServers ?? {})).toEqual(["files"]);
		expect(policy?.projectSettings).toBe(false);
		expect(policy?.permissionMode).toBeUndefined();
		expect(policy?.allowBypass).toBeUndefined();
	});

	test("read only has no outside MCP server", async () => {
		const s = setup(machine({ action: "read-only" }));
		await s.open(1n);
		expect(Object.keys(s.provider.log.policies?.[0]?.mcpServers ?? {})).toEqual([]);
	});

	test("an AI that cannot hold the narrowest scope does not run in a chat", async () => {
		const provider = fakeProvider("other");
		const { core } = makeCore([provider], {
			more: { chatAccess: (id) => ({ access: effectiveAccess({ machine: machine(), provider: providerLimits(id), sandboxAvailable: false, platform: "linux" }), blocked: [] }) },
		});
		stops.push(() => core.stop());
		await expect(core.create({ provider: "other", model: "", dir: "", text: "hi", consent, device: "phone", chat: { chatId: 2n, title: "T", app: "", memoryOff: false } })).rejects.toThrow(/narrowest access/);
		expect(provider.log.starts).toHaveLength(0);
	});

	test("less access stops the open session at once; the next message opens it on the new access", async () => {
		const s = setup(machine({ action: "ask" }));
		const thread = await s.open(1n);
		expect(s.provider.log.starts).toHaveLength(1);
		s.set(machine({ action: "read-only" }));
		await s.core.applyChatAccess();
		expect(s.provider.log.closed).toBe(1);
		await s.core.send(thread.id, "again", "m2");
		expect(s.provider.log.policies?.at(-1)?.chatAccess?.action).toBe("read-only");
	});

	test("less access while the AI is still starting: that session never runs, the message goes to one opened on the new access", async () => {
		const s = setup(machine({ action: "ask" }));
		const start = s.provider.start.bind(s.provider);
		const release: (() => void)[] = [];
		const held = new Promise<void>((resolve) => release.push(resolve));
		let asked = 0;
		s.provider.start = async (args) => {
			asked += 1;
			if (asked === 1) await held;
			return start(args);
		};
		const opening = s.open(1n);
		while (asked === 0) await new Promise((resolve) => setTimeout(resolve, 5));
		s.set(machine({ action: "read-only" }));
		await s.core.applyChatAccess();
		for (const go of release) go();
		await opening;
		expect(s.provider.log.starts).toHaveLength(2);
		expect(s.provider.log.closed).toBe(1);
		expect(s.provider.log.policies?.map((p) => p.chatAccess?.action)).toEqual(["ask", "read-only"]);
		// The first message went only to the session on the narrower access.
		expect(s.provider.log.sent).toHaveLength(1);
	});

	test("more access is taken from the next message, the open session is not touched", async () => {
		const s = setup(machine({ action: "read-only" }));
		const thread = await s.open(1n);
		await until(s.core, thread.id, (i) => byCase(i, "turn").some((x) => x.body.value.state === TurnState.COMPLETED));
		s.set(machine({ action: "ask" }));
		await s.core.applyChatAccess();
		expect(s.provider.log.closed).toBe(0);
		await s.core.send(thread.id, "again", "m2");
		expect(s.provider.log.policies?.at(-1)?.chatAccess?.action).toBe("ask");
	});

	test("from some folders to the whole machine is more access: the open session is not touched", async () => {
		const s = setup(machine());
		const thread = await s.open(1n);
		await until(s.core, thread.id, (i) => byCase(i, "turn").some((x) => x.body.value.state === TurnState.COMPLETED));
		s.set(machine({ scope: "machine", action: "free", folders: [] }));
		await s.core.applyChatAccess();
		expect(s.provider.log.closed).toBe(0);
	});

	test("a device cannot pick a permission mode for a chat's session, nor open it in a terminal", async () => {
		const s = setup(machine());
		const thread = await s.open(1n);
		await expect(s.core.setPermissionMode(thread.id, "default", "phone")).rejects.toThrow(/not allowed/);
		await expect(s.core.terminalLaunch(thread.id)).rejects.toThrow(/terminal/);
	});
	test("a chat is tied to one repo inside its folders: another folder puts the old session away and opens a new one there", async () => {
		const s = setup(machine());
		const repoA = tempDir("repo-a-");
		const repoB = tempDir("repo-b-");
		s.set(machine({ folders: [repoA, repoB] }));
		const first = await s.open(1n);
		const inA = await s.open(1n, repoA);
		expect(inA.id).not.toBe(first.id);
		expect(s.provider.log.policies?.at(-1)?.dir).toBe(repoA);
		expect(s.core.list().find((x) => x.id === first.id)?.archived).toBe(true);
		const again = await s.open(1n);
		expect(again.id).toBe(inA.id);
		const inB = await s.open(1n, repoB);
		expect(inB.id).not.toBe(inA.id);
		expect(s.provider.log.policies?.at(-1)?.dir).toBe(repoB);
	});

	test("a repo outside the chat's folders, in a closed folder or in the narrowest scope is refused and the session stays", async () => {
		const inside = tempDir("repo-in-");
		const outside = tempDir("repo-out-");
		const s = setup(machine({ folders: [inside] }), []);
		const first = await s.open(1n);
		await expect(s.open(1n, outside)).rejects.toThrow(/outside what the machine gives/);
		expect(s.core.list().find((x) => x.id === first.id)?.archived).toBeFalsy();
		const closed = setup(machine({ folders: [inside] }), [inside]);
		await expect(closed.open(2n, inside)).rejects.toThrow(/outside what the machine gives/);
		const narrow = setup(machine({ scope: "chat-only" }));
		await expect(narrow.open(3n, inside)).rejects.toThrow(/outside what the machine gives/);
	});

	test("a repo tied before the access got narrower is checked again: the next message is refused, not run on the repo", async () => {
		const repo = tempDir("repo-tied-");
		const s = setup(machine({ folders: [repo] }));
		const thread = await s.open(1n, repo);
		await until(s.core, thread.id, (i) => byCase(i, "turn").some((x) => x.body.value.state === TurnState.COMPLETED));
		const starts = s.provider.log.starts.length;
		s.set(machine({ scope: "chat-only" }));
		await s.core.applyChatAccess();
		await expect(s.core.send(thread.id, "again", "m2")).rejects.toThrow(/outside what this machine gives/);
		expect(s.provider.log.starts).toHaveLength(starts);
	});

	test("a folder the owner closes stops the session that is open, even though the rest of its access is the same", async () => {
		const blocked: string[] = [];
		const provider = fakeProvider("claude");
		const { core } = makeCore([provider], {
			more: {
				isKnownFolder: () => true,
				isTrusted: () => true,
				chatAccess: (id) => ({ access: effectiveAccess({ machine: machine(), provider: providerLimits(id), sandboxAvailable: false, platform: "linux" }), blocked: [...blocked] }),
			},
		});
		stops.push(() => core.stop());
		const thread = await core.create({ provider: "claude", model: "", dir: "", text: "hi", consent, device: "phone", chat: { chatId: 9n, title: "T", app: "", memoryOff: false } });
		blocked.push("/work/a/private");
		await core.applyChatAccess();
		expect(provider.log.closed).toBe(1);
		await core.send(thread.id, "again", "m2");
		expect(provider.log.policies?.at(-1)?.chatAccess?.blocked).toEqual(["/work/a/private"]);
	});

	test("the repo's own settings load only where the owner chose, in a repo, not in the narrowest scope and not while the chat pushes messages", async () => {
		const repo = tempDir("repo-cfg-");
		const own = setup(machine({ folders: [repo] }));
		await own.open(1n, repo, false, true);
		expect(own.provider.log.policies?.at(-1)?.projectSettings).toBe(true);
		const inChatFolder = setup(machine({ folders: [repo] }));
		await inChatFolder.open(1n, "", false, true);
		expect(inChatFolder.provider.log.policies?.at(-1)?.projectSettings).toBe(false);
		const narrow = setup(machine({ scope: "chat-only", folders: [repo] }));
		await narrow.open(1n, "", false, true);
		expect(narrow.provider.log.policies?.at(-1)?.projectSettings).toBe(false);
		const pushing = setup(machine({ folders: [repo] }), [], () => true);
		await pushing.open(1n, repo, false, true);
		expect(pushing.provider.log.policies?.at(-1)?.projectSettings).toBe(false);
	});

	test("a chat that pushes its messages never gets never-asking, and turning memory off reaches the AI's own memory", async () => {
		const pushing = setup(machine({ scope: "machine", action: "free" }), [], () => true);
		await pushing.open(1n);
		expect(pushing.provider.log.policies?.at(-1)?.chatAccess?.action).toBe("ask");
		const free = setup(machine({ scope: "machine", action: "free" }));
		await free.open(1n);
		expect(free.provider.log.policies?.at(-1)?.chatAccess?.action).toBe("free");
		const off = setup(machine());
		await off.open(1n, "", true);
		expect(off.provider.log.policies?.at(-1)?.chatAccess?.memoryOff).toBe(true);
	});
});
