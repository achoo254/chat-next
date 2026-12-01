// A run of a reply analysis is followed on the machine's link whatever shows
// it, until it ends, the connection is lost, another run begins or the
// deadline passes; nothing listens after that. Reading the stored analysis
// says whether a read that began after asking succeeded. What one user saw is
// not another's.
import { create } from "@bufbuild/protobuf";
import type { Transport } from "@connectrpc/connect";
import { ChatAnalyzeStateSchema, ChatAnalyzeStatus, ErrorCode, ErrorReason, FrameSchema, type Frame } from "@achoo254/chat-proto/remote/remote";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RemoteError, type LinkStatus, type MachineLink } from "../../src/machines/link/machine-link.ts";
import { profilesStore } from "../../src/messaging/data/contact-profiles.ts";
import { replyAnalyses, ReplyAnalyses, runningOn, shouldAnalyze } from "../../src/messaging/data/reply-analyses-store.ts";
import type { ChatAnalysisState, ReplyAssistantApi } from "../../src/messaging/data/reply-assistant-api.ts";
import { RUN_DEADLINE_MS, startRun } from "../../src/messaging/data/reply-run.ts";

const CHAT = 7;
const PC = { ref: "1", name: "PC" };
const PENDING: ChatAnalysisState = { analysis: null, profiles: [], openItems: [], pending: true, pendingSeqs: [1], newestPendingFromId: 0, withheldSummaryIds: [], unread: null, ownerWroteSince: false, sentDrafts: new Map(), runsLeft: 5, opusRunsLeft: 1, trigger: "open" };

/** A store whose reads the test answers, in order. */
function storeWith() {
	const reads: { answer: (value: ChatAnalysisState) => void; fail: () => void }[] = [];
	const api: Pick<ReplyAssistantApi, "chatAnalysis"> = {
		chatAnalysis: () => new Promise((resolve, reject) => reads.push({ answer: resolve, fail: () => reject(new Error("offline")) })),
	};
	return { store: new ReplyAnalyses(api as ReplyAssistantApi), reads };
}

/** A link the test speaks for; `listeners()` counts who listens to it and `held` who keeps it pinging. */
function fakeLink() {
	const frames = new Set<(body: Frame["body"]) => void>();
	const changes = new Set<() => void>();
	let status: LinkStatus = { kind: "open" };
	let refuse: (err: Error) => void = () => undefined;
	const held = { count: 0 };
	const link = {
		onFrame: (listener: (body: Frame["body"]) => void) => {
			frames.add(listener);
			return () => frames.delete(listener);
		},
		subscribe: (listener: () => void) => {
			changes.add(listener);
			return () => changes.delete(listener);
		},
		snapshot: () => ({ status }),
		request: () => new Promise<Frame>((_resolve, reject) => (refuse = reject)),
	} as unknown as MachineLink;
	return {
		target: {
			machine: PC,
			link,
			hold: () => {
				held.count += 1;
				return () => void (held.count -= 1);
			},
		},
		say: (state: ChatAnalyzeStatus, analysisId = 0n) => {
			const frame = create(FrameSchema, { body: { case: "chatAnalyzeState", value: create(ChatAnalyzeStateSchema, { chatId: BigInt(CHAT), state, analysisId, model: "sonnet" }) } });
			for (const listener of [...frames]) listener(frame.body);
		},
		lose: () => {
			status = { kind: "offline", attempt: 1 };
			for (const listener of [...changes]) listener();
			refuse(new Error("the machine is not connected"));
		},
		refuse: (err: Error) => refuse(err),
		listeners: () => frames.size + changes.size,
		held,
	};
}

/** The chat opened anew a minute later with something waiting. */
function wouldAsk(store: ReplyAnalyses): boolean {
	return shouldAnalyze({ pending: true, running: runningOn(store.get(CHAT).run) !== null, lastAskedAt: store.lastAskedAt(CHAT), now: Date.now() + 60_000 });
}

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
});

describe("startRun", () => {
	it("follows the run past a stored analysis until the machine is done", () => {
		const { store, reads } = storeWith();
		const link = fakeLink();
		startRun(store, CHAT, link.target, false);
		expect(store.get(CHAT).run).toEqual({ kind: "asking", machine: PC, deep: false, startedAt: Date.now() });
		link.say(ChatAnalyzeStatus.RUNNING);
		// A new analysis is announced: it may be another machine's, so the run goes on.
		void store.refresh(CHAT);
		reads[0]?.answer({ ...PENDING, pending: false });
		expect(store.get(CHAT).run).toEqual({ kind: "running", machine: PC, deep: false, startedAt: Date.now(), model: "sonnet" });
		expect(link.held.count).toBe(1);
		expect(wouldAsk(store)).toBe(false);

		link.say(ChatAnalyzeStatus.DONE, 5n);
		expect(store.get(CHAT).run).toEqual({ kind: "done", analysisId: 5 });
		expect(link.listeners()).toBe(0);
		expect(link.held.count).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
		expect(wouldAsk(store)).toBe(true);
	});

	it("reads the stored analysis when its own result was superseded", () => {
		const { store, reads } = storeWith();
		const link = fakeLink();
		startRun(store, CHAT, link.target, false);
		link.say(ChatAnalyzeStatus.DONE, 0n);
		expect(store.get(CHAT).run).toEqual({ kind: "superseded" });
		expect(reads).toHaveLength(1);
		// Told once: leaving the chat ends it.
		store.leave(CHAT);
		expect(store.get(CHAT).run).toBeNull();
	});

	it("reads the runs left again after a run that failed", () => {
		const { store, reads } = storeWith();
		const link = fakeLink();
		startRun(store, CHAT, link.target, true);
		link.say(ChatAnalyzeStatus.FAILED);
		expect(store.get(CHAT).run).toEqual({ kind: "failed", error: "" });
		expect(reads).toHaveLength(1);
	});

	it("says the outcome is unknown when the connection is lost, until another result is read", async () => {
		const { store, reads } = storeWith();
		const link = fakeLink();
		startRun(store, CHAT, link.target, false);
		link.say(ChatAnalyzeStatus.RUNNING);
		link.lose();
		await vi.advanceTimersByTimeAsync(0);
		expect(store.get(CHAT).run).toEqual({ kind: "lost" });
		expect(link.listeners()).toBe(0);
		expect(link.held.count).toBe(0);
		expect(wouldAsk(store)).toBe(true);

		// Read at once: nothing new yet, so it is still unknown.
		reads[0]?.answer(PENDING);
		await vi.advanceTimersByTimeAsync(0);
		expect(store.get(CHAT).run).toEqual({ kind: "lost" });
		void store.refresh(CHAT);
		reads[1]?.answer({ ...PENDING, analysis: { id: 9, chatId: CHAT, throughSeq: 1, deep: false, model: "sonnet", machineId: 1, resultJson: "{}", durationMs: 1, createdAt: 1 } });
		await vi.advanceTimersByTimeAsync(0);
		expect(store.get(CHAT).run).toBeNull();
	});

	it("lets the run go after the deadline, and reads what was stored", async () => {
		const { store, reads } = storeWith();
		const link = fakeLink();
		startRun(store, CHAT, link.target, false);
		await vi.advanceTimersByTimeAsync(RUN_DEADLINE_MS - 1);
		expect(store.get(CHAT).run?.kind).toBe("asking");
		await vi.advanceTimersByTimeAsync(1);
		expect(store.get(CHAT).run).toEqual({ kind: "failed", error: "" });
		expect(reads).toHaveLength(1);
		expect(link.listeners()).toBe(0);
		expect(link.held.count).toBe(0);
		expect(wouldAsk(store)).toBe(true);
	});

	it("stops following when the machine changes; the next run is its own", async () => {
		const { store } = storeWith();
		const old = fakeLink();
		startRun(store, CHAT, old.target, false);
		store.setRun(CHAT, null);
		expect(old.listeners()).toBe(0);

		const next = fakeLink();
		startRun(store, CHAT, next.target, true);
		old.say(ChatAnalyzeStatus.DONE, 5n);
		old.lose();
		await vi.advanceTimersByTimeAsync(0);
		expect(store.get(CHAT).run?.kind).toBe("asking");
	});

	it("says when the machine's tunelo runs no analyses", async () => {
		const { store } = storeWith();
		const link = fakeLink();
		startRun(store, CHAT, link.target, false);
		link.refuse(new RemoteError(ErrorCode.UNSPECIFIED, "unsupported request", ErrorReason.UNSUPPORTED_REQUEST));
		await vi.advanceTimersByTimeAsync(0);
		expect(store.get(CHAT).run).toEqual({ kind: "outdated" });
		expect(link.listeners()).toBe(0);
	});
});

describe("ReplyAnalyses.refresh", () => {
	it("reads again after a read that was under way, and says whether that one succeeded", async () => {
		const { store, reads } = storeWith();
		const first = store.refresh(CHAT);
		const second = store.refresh(CHAT);
		reads[0]?.answer(PENDING);
		await vi.advanceTimersByTimeAsync(0);
		expect(reads).toHaveLength(2);
		reads[1]?.fail();
		expect(await first).toBe(false);
		expect(await second).toBe(false);
		// What was read before still shows.
		expect(store.get(CHAT).load).toEqual({ status: "ready", value: PENDING });

		const third = store.refresh(CHAT);
		reads[2]?.answer({ ...PENDING, pending: false });
		expect(await third).toBe(true);
		expect(reads).toHaveLength(3);
	});
});

describe("the stores", () => {
	it("are another user's own on the same transport", () => {
		const transport = {} as Transport;
		const analyses = replyAnalyses(transport, 1);
		const profiles = profilesStore(transport, 1);
		expect(replyAnalyses(transport, 1)).toBe(analyses);
		expect(profilesStore(transport, 1)).toBe(profiles);
		expect(replyAnalyses(transport, 2)).not.toBe(analyses);
		expect(profilesStore(transport, 2)).not.toBe(profiles);
	});
});
