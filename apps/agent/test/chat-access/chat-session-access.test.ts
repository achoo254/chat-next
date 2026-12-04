// The access the machine's owner gives chat conversations reaches the session the core opens, follows a change of the
// setting (less stops the session at once, more from the next message) and keeps a chat's session out of a terminal.
import { TurnState } from "@achoo254/chat-proto/remote/remote";
import { afterEach, describe, expect, test } from "vitest";
import { type AccessContext, effectiveAccess } from "../../src/chat-access/effective-access.ts";
import { providerLimits } from "../../src/chat-access/provider-limits.ts";
import { fakeProvider } from "../fake-provider.ts";
import { byCase, makeCore, until } from "../harness.ts";

const consent = { sensitive: false, projectSettings: false };
const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const stop of stops.splice(0)) await stop();
});

type Machine = AccessContext["machine"];

function setup(first: Machine, blocked: string[] = []) {
	const provider = fakeProvider("claude");
	let machine = first;
	const { core } = makeCore([provider], {
		more: {
			mcpServers: { files: { command: "x" }, mail: { command: "y" } } as never,
			chatAccess: (id) => ({
				access: effectiveAccess({ machine, provider: providerLimits(id), sandboxAvailable: false, platform: "linux" }),
				blocked,
			}),
		},
	});
	stops.push(() => core.stop());
	const open = (chatId: bigint) =>
		core.create({ provider: "claude", model: "", dir: "", text: "hi", consent, device: "phone", chat: { chatId, title: "Team", app: "", memoryOff: false } });
	return { core, provider, open, set: (next: Machine) => void (machine = next) };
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

	test("a device cannot pick a permission mode for a chat's session, nor open it in a terminal", async () => {
		const s = setup(machine());
		const thread = await s.open(1n);
		await expect(s.core.setPermissionMode(thread.id, "default", "phone")).rejects.toThrow(/not allowed/);
		await expect(s.core.terminalLaunch(thread.id)).rejects.toThrow(/terminal/);
	});
});
