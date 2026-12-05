// The sync keeps under Chat's per-account limit of MCP calls: one call at a
// time, a gap between calls, and a call turned away as too many goes again.
import { describe, expect, test } from "vitest";
import { pacedCall } from "../../src/memory-sync/kb-memory-client.ts";

const ok = { content: [{ type: "text" as const, text: "{}" }] };

describe("pacedCall", () => {
	test("runs one call at a time and waits the gap between them", async () => {
		const waits: number[] = [];
		let running = 0;
		let most = 0;
		const call = pacedCall(
			async () => {
				running++;
				most = Math.max(most, running);
				await new Promise((r) => setTimeout(r, 1));
				running--;
				return ok;
			},
			50,
			async (ms) => void waits.push(ms),
		);
		await Promise.all([call("remember", {}), call("remember", {}), call("remember", {})]);
		expect(most).toBe(1);
		expect(waits.length).toBeGreaterThanOrEqual(2);
	});

	test("goes again when Chat says too many, and gives up after a few tries", async () => {
		let tries = 0;
		const limited = pacedCall(
			async () => {
				tries++;
				if (tries < 3) throw new Error('Error POSTing to endpoint: {"error":{"code":"rate_limited"}}');
				return ok;
			},
			0,
			async () => undefined,
		);
		await expect(limited("remember", {})).resolves.toBe(ok);
		expect(tries).toBe(3);

		let said = 0;
		const answered = pacedCall(
			async () => {
				said++;
				return said < 2 ? { isError: true, content: [{ type: "text" as const, text: '{"error":{"code":"rate_limited","message":"too many MCP requests"}}' }] } : ok;
			},
			0,
			async () => undefined,
		);
		await expect(answered("remember", {})).resolves.toBe(ok);
		expect(said).toBe(2);

		const always = pacedCall(async () => Promise.reject(new Error("rate_limited")), 0, async () => undefined);
		await expect(always("remember", {})).rejects.toThrow("rate_limited");
		const other = pacedCall(async () => Promise.reject(new Error("offline")), 0, async () => undefined);
		await expect(other("remember", {})).rejects.toThrow("offline");
	});
});
