// The heartbeat's «is Claude signed in»: answered at once from what was last
// found, which is checked again in the background at most every
// SIGNED_IN_TTL_MS (finding out runs claude).
import { afterEach, expect, test, vi } from "vitest";
import { SIGNED_IN_TTL_MS, claudeSignedIn } from "../../src/read-only/claude-signed-in.ts";

afterEach(() => vi.useRealTimers());

test("asks about Claude at most once per period, and never makes the heartbeat wait", async () => {
	vi.useFakeTimers();
	let asked = 0;
	let signedIn = true;
	const check = claudeSignedIn(() => {
		asked += 1;
		return Promise.resolve(signedIn ? { bin: "claude" } : undefined);
	});
	expect(await check()).toBe(false);
	await vi.advanceTimersByTimeAsync(0);
	expect(await check()).toBe(true);
	for (let i = 0; i < 5; i++) await check();
	expect(asked).toBe(1);
	signedIn = false;
	vi.advanceTimersByTime(SIGNED_IN_TTL_MS);
	await check();
	await vi.advanceTimersByTimeAsync(0);
	expect(asked).toBe(2);
	expect(await check()).toBe(false);
});
