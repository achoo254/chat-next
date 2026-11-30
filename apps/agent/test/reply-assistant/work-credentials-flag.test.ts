// The heartbeat's work credentials flag: an answer kept, never waited for,
// checked again one check at a time, and told at once when it changes or
// another folder is set.
import { describe, expect, test, vi } from "vitest";
import type { WorkCredentialsStatus } from "../../src/mcp/work-facts/work-credentials-status.ts";
import { FLAG_TTL_MS, WorkCredentialsFlag } from "../../src/reply-assistant/work-credentials-flag.ts";

function setup() {
	const state = { folder: "/creds", now: 0, ready: true, running: 0, most: 0 };
	const pending: (() => void)[] = [];
	const check = vi.fn(async (): Promise<WorkCredentialsStatus> => {
		state.most = Math.max(state.most, ++state.running);
		const folder = state.folder;
		await new Promise<void>((resolve) => pending.push(resolve));
		state.running--;
		return { folder, ready: state.ready, error: "", sources: [] };
	});
	const flag = new WorkCredentialsFlag({ folder: () => state.folder, check, now: () => state.now });
	const changes = vi.fn();
	flag.onChange(changes);
	const finish = async () => {
		pending.shift()?.();
		await new Promise((r) => setTimeout(r, 0));
	};
	return { state, flag, check, changes, finish };
}

describe("the work credentials flag", () => {
	test("answers at once, checks once however often it is asked, and tells the change", async () => {
		const { flag, check, changes, finish, state } = setup();
		for (let i = 0; i < 5; i++) expect(flag.ready()).toBe(false);
		expect(check).toHaveBeenCalledTimes(1);
		await finish();
		expect(changes).toHaveBeenCalledTimes(1);
		expect(flag.ready()).toBe(true);
		expect(check).toHaveBeenCalledTimes(1);
		// Old: the kept answer stands while one new check runs.
		state.now += FLAG_TTL_MS;
		state.ready = false;
		expect(flag.ready()).toBe(true);
		expect(flag.ready()).toBe(true);
		expect(check).toHaveBeenCalledTimes(2);
		await finish();
		expect(changes).toHaveBeenCalledTimes(2);
		expect(flag.ready()).toBe(false);
		expect(state.most).toBe(1);
	});

	test("a folder set during a check is not ready before its own check, which follows at once", async () => {
		const { flag, check, changes, finish, state } = setup();
		flag.ready();
		state.folder = "/other";
		void flag.refresh();
		expect(check).toHaveBeenCalledTimes(1);
		await finish();
		expect(flag.ready()).toBe(false);
		expect(changes).not.toHaveBeenCalled();
		expect(check).toHaveBeenCalledTimes(2);
		await finish();
		expect(changes).toHaveBeenCalledTimes(1);
		expect(flag.ready()).toBe(true);
		expect(state.most).toBe(1);
	});

	test("a run starts from a fresh ready answer, or a new check", async () => {
		const { flag, check, finish, state } = setup();
		const first = flag.current();
		await finish();
		expect((await first).ready).toBe(true);
		expect((await flag.current()).ready).toBe(true);
		expect(check).toHaveBeenCalledTimes(1);
		state.now += FLAG_TTL_MS;
		const again = flag.current();
		expect(check).toHaveBeenCalledTimes(2);
		await finish();
		await again;
	});
});
