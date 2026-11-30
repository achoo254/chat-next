// A secret value this process holds (Advisor's key) is sealed on disk and
// hidden from every tool output, device event and journal item.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Options, Query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { SecretStore } from "../src/advisor/secret-store.ts";
import { forgetSecrets, redact, redactDeep, redactSecrets, rememberSecret, secretVariants } from "../src/mcp/redact.ts";
import { createClaudeProvider, secretOutputHook } from "../src/providers/claude/index.ts";
import type { ProviderEvent } from "../src/providers/types.ts";
import { Channel } from "../src/util/channel.ts";
import { tempDir } from "./harness.ts";

process.env.TUNELO_KEYSTORE = "file";

const VALUE = "Pa$$w0rd 'quoted' & más";
const FILE = "sealed-test.json";

/** Every file tunelo wrote in its config folder, read as text. */
function everyFile(dir: string): string {
	const walk = (d: string): string[] =>
		readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [readFileSync(join(d, e.name), "utf8")]));
	return walk(dir).join("\n");
}

afterEach(() => forgetSecrets());

describe("redact: secret values", () => {
	it("hides a value as typed and in the forms pages and commands echo it in", () => {
		rememberSecret(VALUE);
		for (const form of secretVariants(VALUE)) expect(redact(`x ${form} y`)).toBe("x [hidden] y");
		expect(redactSecrets(Buffer.from(VALUE).toString("base64"))).toBe("[hidden]");
		expect(redactSecrets(encodeURIComponent(VALUE))).toBe("[hidden]");
		expect(redactSecrets(JSON.stringify({ v: VALUE }))).toBe('{"v":"[hidden]"}');
		expect(redactSecrets("nothing here")).toBe("nothing here");
	});

	it("walks plain values, keeps bytes, and returns the same value when nothing changed", () => {
		rememberSecret(VALUE);
		const clean = { a: ["x", { b: "y" }] };
		expect(redactDeep(clean)).toBe(clean);
		const bytes = new Uint8Array([1, 2, 3]);
		const out = redactDeep({ stdout: `got ${VALUE}`, nested: [{ s: VALUE }], bytes });
		expect(out).toEqual({ stdout: "got [hidden]", nested: [{ s: "[hidden]" }], bytes });
		expect(out.bytes).toBe(bytes);
	});

	it("leaves values too short to hide without cutting words apart", () => {
		rememberSecret("ab");
		expect(redactSecrets("abc ab")).toBe("abc ab");
	});
});

describe("the store", () => {
	it("seals saved values: the file holds no value, a moved entry does not open", async () => {
		const dir = tempDir("store-");
		const store = new SecretStore(dir, Date.now, FILE);
		const held = await store.save("https://github.com", "GH_PASSWORD", VALUE);
		expect(readFileSync(join(dir, FILE), "utf8")).not.toContain(VALUE);
		expect(everyFile(dir)).not.toContain(VALUE);
		expect(await store.reveal(held.id)).toBe(VALUE);
		expect(store.list()[0]?.lastUsedAt).toBeGreaterThan(0);

		const file = JSON.parse(readFileSync(join(dir, FILE), "utf8")) as { secrets: { origin: string }[] };
		const first = file.secrets[0];
		if (!first) throw new Error("no entry");
		first.origin = "https://evil.example";
		writeFileSync(join(dir, FILE), JSON.stringify(file));
		await expect(store.reveal(held.id)).rejects.toThrow(/does not belong/);
	});
});

describe("a tool's output", () => {
	it("has no held value when Claude reads it", async () => {
		rememberSecret(VALUE);
		type Input = Parameters<typeof secretOutputHook>[0];
		const signal = new AbortController().signal;
		const response = { stdout: `token=${VALUE}\n${Buffer.from(VALUE).toString("base64")}`, stderr: "", interrupted: false };
		const out = await secretOutputHook({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: {}, tool_response: response, tool_use_id: "t1" } as unknown as Input, undefined, { signal });
		expect(out).toMatchObject({ hookSpecificOutput: { updatedToolOutput: { stdout: "token=[hidden]\n[hidden]", stderr: "", interrupted: false } } });
		const clean = await secretOutputHook({ hook_event_name: "PostToolUse", tool_name: "Read", tool_input: {}, tool_response: { file: "x" }, tool_use_id: "t2" } as unknown as Input, undefined, { signal });
		expect(clean).toEqual({});
	});
});

describe("the session's events", () => {
	it("never carry a value to the devices or the journal", async () => {
		rememberSecret(VALUE);
		const fake = (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }): Query => {
			const out = new Channel<SDKMessage>();
			const end = out.close.bind(out);
			void (async () => {
				for await (const _ of params.prompt) {
					out.push({ type: "assistant", parent_tool_use_id: null, uuid: "u1", message: { id: "m1", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "cat token" } }] } } as unknown as SDKMessage);
					out.push({ type: "user", parent_tool_use_id: null, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: `token ${VALUE}` }] } } as unknown as SDKMessage);
					out.push({ type: "assistant", parent_tool_use_id: null, uuid: "u2", message: { id: "m2", content: [{ type: "text", text: `It is ${VALUE}` }] } } as unknown as SDKMessage);
					out.push({ type: "result", subtype: "success", is_error: false, duration_ms: 1 } as unknown as SDKMessage);
					end();
				}
			})();
			return Object.assign(out, {
				interrupt: async () => undefined,
				close: () => end(),
				accountInfo: async () => ({}),
				supportedCommands: async () => [],
				getContextUsage: async () => {
					throw new Error("n/a");
				},
				usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => {
					throw new Error("n/a");
				},
			}) as unknown as Query;
		};
		const provider = createClaudeProvider({ query: fake, findBinary: async () => "/bin/claude" });
		const s = await provider.start({
			policy: { dir: tempDir(), mcpServers: {}, projectSettings: false, isSensitive: () => false },
			askUser: async () => ({ decision: "allow" }) as never,
		});
		await s.send("go");
		const events: ProviderEvent[] = [];
		for await (const e of s.events) events.push(e);
		const text = JSON.stringify(events);
		expect(text).toContain("[hidden]");
		expect(text).not.toContain(VALUE);
	});
});
