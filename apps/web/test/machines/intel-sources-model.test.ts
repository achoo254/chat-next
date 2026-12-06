// «Nguồn tình báo» as data (ADR 0041): which chats can be sources, one list
// merged from the server, what each source says, and which machines can be
// chosen to read (only those holding an Advisor key on a tunelo that reads the
// server's list).
import type { DialogView } from "@achoo254/chat-core";
import { describe, expect, it } from "vitest";
import type { KbIntelSource } from "../../src/kb/kb-intel-sources-api.ts";
import { filterIntelRows, intelApps, intelCandidates, intelProblem, intelRows, intelSourceInput, NO_INTEL_FILTER, readerOptions } from "../../src/machines/intel-sources-model.ts";
import type { MachineView } from "../../src/machines/use-machines.ts";

const view = (fields: { id: number; type: "private" | "group" | "channel"; title?: string; app?: string; peer?: { id: number; name: string }; hidden?: boolean; left?: boolean }): DialogView =>
	({
		dialog: { chatId: fields.id, hiddenFromAi: fields.hidden === true },
		chat: { id: fields.id, type: fields.type, title: fields.title ?? "", left: fields.left === true, peerUserId: fields.peer?.id ?? 0, ...(fields.app === undefined ? {} : { externalApp: fields.app }) },
		peer: fields.peer === undefined ? null : { id: fields.peer.id, name: fields.peer.name, isBot: false },
		topMessage: null,
	}) as unknown as DialogView;

const source = (fields: Partial<KbIntelSource> & Pick<KbIntelSource, "chatId">): KbIntelSource => ({
	title: "",
	app: "telegram",
	state: "ok",
	error: "",
	seenSeq: 10,
	hiddenFromAi: false,
	readAt: 1_000,
	...fields,
});

describe("the chats of Nguồn tình báo", () => {
	const views = new Map<number, DialogView>([
		[21, view({ id: 21, type: "channel", title: "Cyber Threat Intelligence Reports", app: "telegram" })],
		[22, view({ id: 22, type: "group", title: "An ninh mạng VN", app: "telegram" })],
		[23, view({ id: 23, type: "group", title: "Nhóm của Chat", app: "" })],
		[24, view({ id: 24, type: "private", app: "telegram", peer: { id: 3, name: "Lan" } })],
		[25, view({ id: 25, type: "channel", title: "Kênh đã rời", app: "telegram", left: true })],
		[26, view({ id: 26, type: "group", title: "Nhóm ẩn", app: "telegram", hidden: true })],
		[27, view({ id: 27, type: "channel", title: "Kênh của tôi trong Chat", app: "" })],
	]);

	it("offers the groups and channels of another app and Chat's own channels, none that the user has left", () => {
		const found = intelCandidates([21, 22, 23, 24, 25, 26, 27], (id) => views.get(id));
		expect(found.map((c) => [c.chatId, c.name, c.app, c.channel, c.hiddenFromAi])).toEqual([
			[21, "Cyber Threat Intelligence Reports", "telegram", true, false],
			[22, "An ninh mạng VN", "telegram", false, false],
			[26, "Nhóm ẩn", "telegram", false, true],
			[27, "Kênh của tôi trong Chat", "", true, false],
		]);
	});

	it("shows the one list of sources first, a source gone from the chat list by its saved title, then the rest", () => {
		const found = intelCandidates([21, 22, 26], (id) => views.get(id));
		const rows = intelRows(found, [source({ chatId: 26, title: "Nhóm ẩn" }), source({ chatId: 99, title: "Nhóm cũ" })]);
		expect(rows.map((r) => [r.candidate.chatId, r.candidate.name, r.source !== undefined])).toEqual([
			[26, "Nhóm ẩn", true],
			[99, "Nhóm cũ", true],
			[21, "Cyber Threat Intelligence Reports", false],
			[22, "An ninh mạng VN", false],
		]);
	});

	it("tells each source's state: hidden from AI, no reader, no AI on the reader, an error, waiting, or nothing when it reads", () => {
		expect(intelProblem(source({ chatId: 1, hiddenFromAi: true }), true)).toBe("hidden");
		expect(intelProblem(source({ chatId: 1, state: "hidden" }), true)).toBe("hidden");
		expect(intelProblem(source({ chatId: 1 }), false)).toBe("noReader");
		expect(intelProblem(source({ chatId: 1, state: "noAi" }), true)).toBe("noAi");
		expect(intelProblem(source({ chatId: 1, state: "error" }), true)).toBe("error");
		expect(intelProblem(source({ chatId: 1, readAt: 0, seenSeq: null }), true)).toBe("waiting");
		// Moved up with its position and not read since: no first read to wait for.
		expect(intelProblem(source({ chatId: 1, readAt: 0, seenSeq: 1013 }), true)).toBeUndefined();
		expect(intelProblem(source({ chatId: 1 }), true)).toBeUndefined();
	});

	it("turns a chat on with its title and app", () => {
		const [channel] = intelCandidates([21], (id) => views.get(id));
		expect(intelSourceInput(channel as NonNullable<typeof channel>)).toEqual({ chatId: 21, title: "Cyber Threat Intelligence Reports", app: "telegram" });
	});
});

describe("filtering the chats of Nguồn tình báo", () => {
	const candidate = (chatId: number, name: string, app: string) => ({ chatId, name, app, channel: false, hiddenFromAi: false });
	const rows = [
		{ candidate: candidate(1, "Cyber Threat Intelligence Reports - VN", "telegram"), source: source({ chatId: 1 }) },
		{ candidate: candidate(2, "Rà soát dữ liệu an ninh mạng", "telegram"), source: undefined },
		{ candidate: candidate(3, "Nhóm Phụ Huynh", "zalo"), source: undefined },
	];
	const ids = (r: ReturnType<typeof filterIntelRows>) => r.map((x) => x.candidate.chatId);

	it("keeps every row without a filter, and finds names by words with accents aside", () => {
		expect(ids(filterIntelRows(rows, NO_INTEL_FILTER))).toEqual([1, 2, 3]);
		expect(ids(filterIntelRows(rows, { ...NO_INTEL_FILTER, query: "an ninh" }))).toEqual([2]);
		expect(ids(filterIntelRows(rows, { ...NO_INTEL_FILTER, query: "du lieu  ra soat" }))).toEqual([2]);
		expect(ids(filterIntelRows(rows, { ...NO_INTEL_FILTER, query: "khong co" }))).toEqual([]);
	});

	it("keeps only sources, only the others, or one app", () => {
		expect(ids(filterIntelRows(rows, { ...NO_INTEL_FILTER, show: "on" }))).toEqual([1]);
		expect(ids(filterIntelRows(rows, { ...NO_INTEL_FILTER, show: "off" }))).toEqual([2, 3]);
		expect(ids(filterIntelRows(rows, { ...NO_INTEL_FILTER, app: "zalo" }))).toEqual([3]);
		expect(intelApps(rows)).toEqual(["telegram", "zalo"]);
	});
});

describe("the machines that can read", () => {
	const machine = (id: number, name: string, opts: { online?: boolean; version?: string; key?: boolean; ref?: string }): MachineView =>
		({
			entry: { ref: opts.ref ?? String(id), id, name },
			conn: { kind: opts.online === false ? "off" : "on" },
			state: { info: opts.online === false ? null : { agentVersion: opts.version ?? "3.83.0", advisor: opts.key === undefined ? undefined : { keySet: opts.key } } },
		}) as unknown as MachineView;

	it("offers only a connected machine with an Advisor key on tunelo 3.83 or later; the others say why", () => {
		const options = readerOptions([
			machine(1, "pc", { key: true }),
			machine(2, "mac", { key: false }),
			machine(3, "laptop", { online: false }),
			machine(4, "old", { key: true, version: "3.82.4" }),
			machine(5, "no-advisor", {}),
			machine(0, "dev", { key: true, ref: "local" }),
		]);
		expect(options.map((o) => [o.machineId, o.name, o.blocked])).toEqual([
			[1, "pc", undefined],
			[2, "mac", "noKey"],
			[3, "laptop", "offline"],
			[4, "old", "outdated"],
			[5, "no-advisor", "noKey"],
		]);
	});
});
