// The heartbeat's «can this machine analyse»: answered at once from what was
// last found, which is checked again in the background at most every
// CAN_ANALYZE_TTL_MS (finding out runs claude).
import { afterEach, expect, test, vi } from "vitest";
import { CAN_ANALYZE_TTL_MS, createReplyAssistant } from "../../src/reply-assistant/reply-assistant-service.ts";

afterEach(() => vi.useRealTimers());

test("asks about Claude at most once per period, and never makes the heartbeat wait", async () => {
	vi.useFakeTimers();
	let asked = 0;
	let signedIn = true;
	const setup = {
		mcp: { issueReadOnly: () => "t", httpUrl: undefined, readOnly: { calls: () => 0 }, release: () => undefined },
		dataDir: "/nonexistent",
		claude: () => {
			asked += 1;
			return Promise.resolve(signedIn ? { bin: "claude" } : undefined);
		},
	} as unknown as Parameters<typeof createReplyAssistant>[0];
	const { canAnalyze } = createReplyAssistant(setup);
	expect(await canAnalyze()).toBe(false);
	await vi.advanceTimersByTimeAsync(0);
	expect(await canAnalyze()).toBe(true);
	for (let i = 0; i < 5; i++) await canAnalyze();
	expect(asked).toBe(1);
	signedIn = false;
	vi.advanceTimersByTime(CAN_ANALYZE_TTL_MS);
	await canAnalyze();
	await vi.advanceTimersByTimeAsync(0);
	expect(asked).toBe(2);
	expect(await canAnalyze()).toBe(false);
});
