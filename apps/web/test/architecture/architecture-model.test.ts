// «Kiến trúc» as data: which article address may be a link, the list after
// reading, the latest decision and who made it, how a source reads, the
// trial's kept ratio, the user's override choices, the Telegram name typed by
// hand and the seed keywords.
import { describe, expect, it } from "vitest";
import { ARCH_CREDENTIALS_COMMAND } from "../../src/architecture/architecture-source-refs.ts";
import { viArchitecture } from "../../src/architecture/copy-vi.ts";
import {
	addKeyword,
	articleUrl,
	confidenceOf,
	decisionOf,
	itemsAfterRead,
	itemsAllRead,
	keptPercent,
	overrideChoices,
	readErrorText,
	readShown,
	itemSourceKinds,
	removeKeyword,
	serverDetail,
	sortSources,
	sourceName,
	suggestedReader,
	telegramRef,
} from "../../src/architecture/architecture-model.ts";
import type { KbArchItem } from "../../src/kb/kb-arch-api.ts";
import type { KbArchReader, KbArchSource } from "../../src/kb/kb-arch-sources-api.ts";

const NOW = 1_800_000_000;

function item(fields: Partial<KbArchItem> & Pick<KbArchItem, "id">): KbArchItem {
	return {
		kind: "pattern",
		title: `bài ${fields.id}`,
		summary: "",
		originalTitle: "",
		unreadable: false,
		primaryUrl: "https://blog.example/post",
		primaryHost: "blog.example",
		sourceIds: [],
		sourceCount: 1,
		socialScore: 0,
		score: 70,
		firstSeenAt: NOW - 3600,
		lastSeenAt: NOW - 60,
		readAt: 0,
		...fields,
	};
}

function source(fields: Partial<KbArchSource> & Pick<KbArchSource, "id">): KbArchSource {
	return {
		kind: "telegram",
		ref: "arch_news",
		title: "",
		state: "candidate",
		readState: null,
		error: "",
		seen: 0,
		kept: 0,
		trialSince: 0,
		score: null,
		sampleReason: "",
		decidedBy: null,
		decisionP: null,
		decisionReason: "",
		decidedAt: 0,
		askCount: 0,
		nextAskAt: 0,
		joinRequestedAt: 0,
		hiddenFromAi: false,
		readAt: 0,
		createdAt: NOW - 86400,
		addedByOwner: false,
		...fields,
	};
}

const reader = (id: number, gone = false): KbArchReader => ({ machineId: id, name: `m${id}`, gone, seenAt: 0 });

describe("articleUrl", () => {
	it("keeps http and https addresses only", () => {
		expect(articleUrl({ primaryUrl: "https://blog.example/a?b=1" })).toBe("https://blog.example/a?b=1");
		expect(articleUrl({ primaryUrl: "http://blog.example/" })).toBe("http://blog.example/");
		for (const bad of ["javascript:alert(1)", "data:text/html,x", "ftp://x.example/", "", "not a url", "https://user:pw@blog.example/"]) {
			expect(articleUrl({ primaryUrl: bad })).toBeNull();
		}
	});
});

describe("reading items", () => {
	const items = [item({ id: 3 }), item({ id: 2, readAt: NOW - 10 }), item({ id: 1 })];
	it("marks the named unread items read, or drops them from a list of unread items", () => {
		expect(itemsAfterRead(items, [3], NOW, false).map((i) => i.readAt)).toEqual([NOW, NOW - 10, 0]);
		expect(itemsAfterRead(items, [3], NOW, true).map((i) => i.id)).toEqual([2, 1]);
		// An item read already keeps its time.
		expect(itemsAfterRead(items, [2], NOW, true).map((i) => i.id)).toEqual([3, 2, 1]);
	});
	it("reads every item at once", () => {
		expect(itemsAllRead(items, NOW, false).map((i) => i.readAt)).toEqual([NOW, NOW - 10, NOW]);
		expect(itemsAllRead(items, NOW, true)).toEqual([]);
	});
});

describe("the decision log", () => {
	it("tells the latest decision from the state", () => {
		expect(decisionOf(source({ id: 1 }))).toBe("pending");
		expect(decisionOf(source({ id: 1, askCount: 2 }))).toBe("later");
		expect(decisionOf(source({ id: 1, state: "trial" }))).toBe("approve");
		expect(decisionOf(source({ id: 1, state: "active" }))).toBe("keep");
		expect(decisionOf(source({ id: 1, state: "rejected" }))).toBe("reject");
		expect(decisionOf(source({ id: 1, state: "dropped" }))).toBe("drop");
		expect(decisionOf(source({ id: 1, state: null }))).toBeNull();
	});
	it("gives the Advisor's confidence only, as a whole percent", () => {
		expect(confidenceOf(source({ id: 1, decidedBy: "advisor", decisionP: 82 }))).toBe(82);
		expect(confidenceOf(source({ id: 1, decidedBy: "advisor", decisionP: null }))).toBeNull();
		expect(confidenceOf(source({ id: 1, decidedBy: "owner", decisionP: 90 }))).toBeNull();
	});
	it("offers only the overrides that change something", () => {
		expect(overrideChoices(source({ id: 1 }))).toEqual(["approve", "reject"]);
		expect(overrideChoices(source({ id: 1, state: "trial" }))).toEqual(["drop"]);
		expect(overrideChoices(source({ id: 1, state: "active" }))).toEqual(["drop"]);
		expect(overrideChoices(source({ id: 1, state: "rejected" }))).toEqual(["approve"]);
		expect(overrideChoices(source({ id: 1, state: null }))).toEqual([]);
	});
});

describe("how a source reads", () => {
	it("says nothing of a source not read", () => {
		expect(readShown(source({ id: 1 }), true)).toBeNull();
		expect(readShown(source({ id: 1, state: "dropped", readState: "ok" }), true)).toBeNull();
	});
	it("puts hidden, joining, the missing reader and errors before a good read", () => {
		const trial = (f: Partial<KbArchSource>) => source({ id: 1, state: "trial", ...f });
		expect(readShown(trial({ hiddenFromAi: true, readState: "ok" }), true)).toBe("hidden");
		expect(readShown(trial({ readState: "waitingJoin", joinRequestedAt: NOW }), false)).toBe("waitingJoin");
		expect(readShown(trial({ readState: "waitingJoin" }), true)).toBe("heldJoin");
		expect(readShown(trial({ readState: "ok", readAt: NOW }), false)).toBe("noReader");
		expect(readShown(trial({ readState: "noAi" }), true)).toBe("noAi");
		expect(readShown(trial({ readState: "error", error: "flood_wait" }), true)).toBe("error");
		expect(readShown(trial({ readState: "ok" }), true)).toBe("waiting");
		expect(readShown(trial({ readState: "ok", readAt: NOW }), true)).toBe("ok");
	});
	it("words the known errors plainly and keeps the code of others", () => {
		expect(readErrorText("no_telegram", viArchitecture)).toContain("Telegram");
		expect(readErrorText("flood_wait", viArchitecture)).toContain("chờ");
		expect(readErrorText("odd_code", viArchitecture)).toContain("odd_code");
		const noKeys = readErrorText("no_credentials", viArchitecture, "blueskyActor");
		expect(noKeys).toBe(`Máy đọc chưa có khoá Bluesky — chạy ${ARCH_CREDENTIALS_COMMAND} trên máy đọc`);
		// Reddit reads its public feed: no key instructions for it, nor for a source of unknown kind.
		expect(readErrorText("no_credentials", viArchitecture, "redditSub")).not.toContain(ARCH_CREDENTIALS_COMMAND);
		expect(readErrorText("no_credentials", viArchitecture)).not.toContain(ARCH_CREDENTIALS_COMMAND);
	});
	it("gives the kept ratio once something was seen", () => {
		expect(keptPercent({ kept: 0, seen: 0 })).toBeNull();
		expect(keptPercent({ kept: 3, seen: 12 })).toBe(25);
		expect(keptPercent({ kept: 2, seen: 3 })).toBe(67);
	});
	it("names a source by title, else by its reference", () => {
		expect(sourceName(source({ id: 1, title: "Kênh A" }))).toBe("Kênh A");
		expect(sourceName(source({ id: 1 }))).toBe("@arch_news");
		expect(sourceName(source({ id: 1, kind: "rss", ref: "https://x.example/feed" }))).toBe("https://x.example/feed");
		expect(sourceName(source({ id: 1, kind: "blueskyActor", ref: "jay.bsky.team" }))).toBe("@jay.bsky.team");
		expect(sourceName(source({ id: 1, kind: "redditSub", ref: "golang" }))).toBe("r/golang");
		expect(sourceName(source({ id: 1, kind: "githubRepo", ref: "cloudflare/workerd" }))).toBe("cloudflare/workerd");
	});
	it("lists sources read first, then candidates, then the closed ones", () => {
		const list = [source({ id: 1, state: "dropped" }), source({ id: 2 }), source({ id: 3, state: "active" }), source({ id: 4, state: "trial" }), source({ id: 5, state: "rejected" })];
		expect(sortSources(list).map((s) => s.id)).toEqual([3, 4, 2, 1, 5]);
	});
});

describe("suggestedReader", () => {
	it("shows the chosen machine, else suggests the intelligence reader without saving it", () => {
		expect(suggestedReader({ reader: reader(1), intelReader: reader(2) })).toEqual({ reader: reader(1), suggested: false });
		expect(suggestedReader({ reader: null, intelReader: reader(2) })).toEqual({ reader: reader(2), suggested: true });
		expect(suggestedReader({ reader: null, intelReader: reader(2, true) })).toEqual({ reader: null, suggested: false });
		expect(suggestedReader({ reader: null, intelReader: null })).toEqual({ reader: null, suggested: false });
	});
});

describe("telegramRef", () => {
	it("reads a channel name, @name or a t.me link in lower case", () => {
		expect(telegramRef("ArchNews")).toBe("archnews");
		expect(telegramRef(" @arch_news ")).toBe("arch_news");
		expect(telegramRef("t.me/arch_news")).toBe("arch_news");
		expect(telegramRef("https://t.me/arch_news")).toBe("arch_news");
		expect(telegramRef("https://t.me/s/arch_news")).toBe("arch_news");
		expect(telegramRef("https://telegram.me/arch_news/")).toBe("arch_news");
	});
	it("refuses invite links, posts, other hosts and names Telegram does not allow", () => {
		for (const bad of ["", "@ab", "1channel", "arch-news", "https://t.me/+AbCdEf", "https://t.me/joinchat/AbCd", "https://t.me/arch_news/12", "https://evil.example/arch_news", "a".repeat(33)]) {
			expect(telegramRef(bad)).toBeNull();
		}
	});
});

describe("keywords", () => {
	it("adds a trimmed keyword at the end", () => {
		expect(addKeyword(["api"], "  rate   limit ", 30)).toEqual({ keywords: ["api", "rate limit"] });
	});
	it("refuses an empty, too long, repeated keyword, or one past the limit", () => {
		expect(addKeyword([], "   ", 30)).toEqual({ refused: "empty" });
		expect(addKeyword([], "x".repeat(61), 30)).toEqual({ refused: "tooLong" });
		expect(addKeyword(["Rate Limit"], "rate limit", 30)).toEqual({ refused: "duplicate" });
		expect(addKeyword(["a", "b"], "c", 2)).toEqual({ refused: "full" });
	});
	it("removes one by its place", () => {
		expect(removeKeyword(["a", "b", "c"], 1)).toEqual(["a", "c"]);
	});
});

describe("itemSourceKinds", () => {
	it("names each kind of the item's known sources once, in their order", () => {
		const kinds = new Map([
			[1, "redditSub" as const],
			[2, "telegram" as const],
			[3, "redditSub" as const],
		]);
		expect(itemSourceKinds(item({ id: 1, sourceIds: [3, 9, 2, 1] }), kinds)).toEqual(["redditSub", "telegram"]);
		expect(itemSourceKinds(item({ id: 1, sourceIds: [] }), kinds)).toEqual([]);
	});
});

describe("serverDetail", () => {
	it("keeps the server's words after its code word", () => {
		expect(serverDetail("kb_invalid: kb: invalid: ref is not a valid rss reference")).toBe("ref is not a valid rss reference");
		expect(serverDetail("kb_invalid: ref is not valid")).toBe("ref is not valid");
		expect(serverDetail("kb_invalid")).toBe("");
		expect(serverDetail("something else")).toBe("");
	});
});
