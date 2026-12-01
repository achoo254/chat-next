// When a chat is analysed and on which machine: only Telegram chats not
// hidden from AI, once when something waits and not again within 30 seconds;
// any machine (work credentials or not), the one picked here first, else the
// newest online one with a tunelo of 3.46.0 or newer; an older one asks for an
// update, also when it still says it has no work credentials.
import { create } from "@bufbuild/protobuf";
import { ChatAnalyzeStateSchema, ChatAnalyzeStatus } from "@achoo254/chat-proto/remote/remote";
import { describe, expect, it } from "vitest";
import type { Conn } from "../../src/machines/machine-status.ts";
import { ANALYZE_DEBOUNCE_MS, shouldAnalyze } from "../../src/messaging/data/reply-analyses-store.ts";
import { runOf } from "../../src/messaging/data/reply-run.ts";
import { analysable } from "../../src/messaging/ui/reply-assistant-trigger.tsx";
import { viReply } from "../../src/messaging/ui/reply-copy-vi.ts";
import { statusLines } from "../../src/messaging/ui/reply-status.tsx";
import { pickWorkMachine, workMachineStatus } from "../../src/messaging/ui/use-work-machine.ts";

function machine(ref: string, lastSeenAt: number, options: { work?: boolean; conn?: "on" | "offline" | "connecting"; version?: string; info?: boolean } = {}) {
	const kind = options.conn ?? "on";
	const conn: Conn = kind === "offline" ? { kind, lastSeenMs: 0 } : { kind };
	const version = options.version ?? "3.46.0";
	return {
		entry: { ref, name: `Máy ${ref}`, lastSeenAt, agentVersion: version, workCredentials: options.work ?? false },
		conn,
		state: { info: options.info === false ? null : { agentVersion: version } },
	};
}

describe("analysable", () => {
	it("is a Telegram chat not hidden from AI", () => {
		expect(analysable({ externalApp: "telegram" }, false)).toBe(true);
		expect(analysable({ externalApp: "telegram" }, true)).toBe(false);
		expect(analysable({ externalApp: "zalo" }, false)).toBe(false);
		expect(analysable({}, false)).toBe(false);
	});
});

describe("shouldAnalyze", () => {
	it("asks once something waits, never while a run goes on, and not again within 30 seconds", () => {
		expect(shouldAnalyze({ pending: true, running: false, lastAskedAt: undefined, now: 1000 })).toBe(true);
		expect(shouldAnalyze({ pending: false, running: false, lastAskedAt: undefined, now: 1000 })).toBe(false);
		expect(shouldAnalyze({ pending: true, running: true, lastAskedAt: undefined, now: 1000 })).toBe(false);
		expect(shouldAnalyze({ pending: true, running: false, lastAskedAt: 1000, now: 1000 + ANALYZE_DEBOUNCE_MS - 1 })).toBe(false);
		expect(shouldAnalyze({ pending: true, running: false, lastAskedAt: 1000, now: 1000 + ANALYZE_DEBOUNCE_MS })).toBe(true);
	});
});

describe("pickWorkMachine", () => {
	it("ignores whether a machine has work credentials", () => {
		const views = [machine("1", 900, { work: false }), machine("2", 100, { work: true })];
		expect(pickWorkMachine(views, ["1"])?.entry.ref).toBe("1");
		expect(pickWorkMachine(views, [""])?.entry.ref).toBe("1");
		expect(workMachineStatus(false, machine("1", 1, { work: false }))).toBe("ready");
	});

	it("takes the machine picked on this device while it is online, then the AI box's pick", () => {
		const views = [machine("1", 900), machine("2", 100), machine("3", 500, { conn: "offline" })];
		expect(pickWorkMachine(views, ["2", "1"])?.entry.ref).toBe("2");
		expect(pickWorkMachine(views, ["3", "2"])?.entry.ref).toBe("2");
		expect(pickWorkMachine(views, ["", "1"])?.entry.ref).toBe("1");
	});

	it("else the newest online one whose tunelo runs analyses, else the newest online", () => {
		expect(pickWorkMachine([machine("1", 100), machine("2", 900), machine("3", 1000, { conn: "offline" })], [""])?.entry.ref).toBe("2");
		expect(pickWorkMachine([machine("1", 100), machine("2", 900, { version: "3.45.0" })], [""])?.entry.ref).toBe("1");
		expect(pickWorkMachine([machine("2", 900, { version: "3.45.0" })], [""])?.entry.ref).toBe("2");
		expect(pickWorkMachine([machine("1", 100, { conn: "offline" })], [""])).toBeNull();
	});

	it("keeps the machine a run goes on before any pick, until it goes offline", () => {
		expect(pickWorkMachine([machine("1", 100), machine("2", 900)], ["1", "2"])?.entry.ref).toBe("1");
		expect(pickWorkMachine([machine("1", 100, { conn: "offline" }), machine("2", 900)], ["1", "2"])?.entry.ref).toBe("2");
	});

	it("says why it cannot ask", () => {
		expect(workMachineStatus(true, null)).toBe("loading");
		expect(workMachineStatus(false, null)).toBe("none");
		expect(workMachineStatus(false, machine("1", 1, { version: "3.45.0" }))).toBe("outdated");
		expect(workMachineStatus(false, machine("1", 1, { version: "3.46.0" }))).toBe("ready");
		expect(workMachineStatus(false, machine("1", 1, { conn: "connecting" }))).toBe("connecting");
		expect(workMachineStatus(false, machine("1", 1, { info: false }))).toBe("connecting");
		expect(workMachineStatus(false, machine("1", 1))).toBe("ready");
	});
});

describe("runOf", () => {
	const state = (status: ChatAnalyzeStatus, extra: { model?: string; error?: string } = {}) => ({ case: "chatAnalyzeState" as const, value: create(ChatAnalyzeStateSchema, { chatId: 7n, state: status, ...extra }) });
	const pc = { machine: { ref: "1", name: "PC" }, deep: true, startedAt: 1 };
	it("reads the machine's word on the run of that chat only", () => {
		expect(runOf(state(ChatAnalyzeStatus.RUNNING, { model: "opus" }), 7, pc)).toEqual({ kind: "running", ...pc, model: "opus" });
		expect(runOf(state(ChatAnalyzeStatus.DONE), 7, pc)).toEqual({ kind: "superseded" });
		expect(runOf(state(ChatAnalyzeStatus.CAP_REACHED), 7, pc)).toEqual({ kind: "cap" });
		expect(runOf(state(ChatAnalyzeStatus.FAILED, { error: "timeout" }), 7, pc)).toEqual({ kind: "failed", error: "timeout" });
		expect(runOf(state(ChatAnalyzeStatus.RUNNING), 8, pc)).toBeUndefined();
	});

	it("reads an old machine's missing work credentials as a tunelo to update", () => {
		expect(runOf(state(ChatAnalyzeStatus.NO_CREDENTIALS), 7, pc)).toEqual({ kind: "outdated" });
	});
});

describe("statusLines", () => {
	const load = { status: "loading" } as const;
	it("asks to update an old machine's tunelo", () => {
		const old = machine("1", 1, { version: "3.45.0" });
		expect(statusLines(viReply, load, null, { status: workMachineStatus(false, old), target: old }, "")).toEqual([{ text: "Máy 1 cần cập nhật tunelo để phân tích.", warn: true }]);
		expect(statusLines(viReply, load, { kind: "outdated" }, { status: "ready", target: old }, "")[0]?.text).toBe("Máy 1 cần cập nhật tunelo để phân tích.");
	});

	it("says no machine is online without naming work credentials", () => {
		expect(statusLines(viReply, load, null, { status: "none", target: null }, "")).toEqual([{ text: "Chưa có máy nào online để phân tích.", warn: true }]);
	});

	// The buttons are off then: the reason shows though an analysis is stored.
	it("says why no run can be asked for, above when the stored analysis was made", () => {
		const pc = machine("1", 1);
		const stored = { analysis: null, profiles: [], openItems: [], pending: false, pendingSeqs: [], newestPendingFromId: 0, withheldSummaryIds: [], unread: null, ownerWroteSince: false, sentDrafts: new Map(), runsLeft: 0, opusRunsLeft: 0, trigger: "open" as const };
		const done = "Phân tích lúc 15:30 · sonnet";
		expect(statusLines(viReply, load, null, { status: "connecting", target: pc }, done).map((line) => line.text)).toEqual(["Đang kết nối Máy 1…", done]);
		expect(statusLines(viReply, { status: "ready", value: stored }, null, { status: "ready", target: pc }, done).map((line) => line.text)).toEqual([viReply.reply.cap, done]);
		expect(statusLines(viReply, load, { kind: "lost" }, { status: "none", target: null }, done).map((line) => line.text)).toEqual(["Mất kết nối, chưa rõ kết quả.", "Chưa có máy nào online để phân tích.", done]);
	});
});
