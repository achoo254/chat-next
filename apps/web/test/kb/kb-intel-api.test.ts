// The security news calls of Knowledge (kb-intel-api.ts) against a fake
// KbService: the items read into the screens' shape, hot first, the filter
// and the writes sent as the server takes them, failures as KbErrors.
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, createRouterTransport } from "@connectrpc/connect";
import { KbIntelBand, KbIntelCategory, KbIntelItemSchema, KbIntelTrust, KbService } from "@achoo254/chat-proto/kb";
import { describe, expect, it } from "vitest";
import { KbError } from "../../src/kb/kb-api.ts";
import { kbIntelClient } from "../../src/kb/kb-intel-api.ts";

function fake() {
	const seen: Record<string, unknown>[] = [];
	const transport = createRouterTransport(({ service }) => {
		service(KbService, {
			listKbIntel: (req) => {
				seen.push({ list: { band: req.band, category: req.category, unreadOnly: req.unreadOnly } });
				return {
					items: [
						create(KbIntelItemSchema, { id: 1n, band: KbIntelBand.DIGEST, category: KbIntelCategory.TREND, trust: KbIntelTrust.SOURCED, text: "cũ", lastSeenAt: 200n, chatCount: 2, cves: ["CVE-2026-1"] }),
						create(KbIntelItemSchema, { id: 2n, band: KbIntelBand.HOT, category: KbIntelCategory.OWN, trust: KbIntelTrust.UNVERIFIED, text: "nóng", lastSeenAt: 100n, readAt: 5n }),
						create(KbIntelItemSchema, { id: 3n, band: 7 as KbIntelBand, text: "lạ", lastSeenAt: 300n }),
						create(KbIntelItemSchema, { id: 4n, band: KbIntelBand.LOW, category: KbIntelCategory.TREND, trust: KbIntelTrust.UNVERIFIED, text: "ít liên quan", lastSeenAt: 400n }),
					],
				};
			},
			markKbIntelRead: (req) => {
				seen.push({ read: Number(req.id), op: req.opId !== "" });
				return {};
			},
			markAllKbIntelRead: (req) => {
				seen.push({ readAll: req.band, op: req.opId !== "" });
				return { marked: 4 };
			},
			deleteKbIntel: (req) => {
				if (req.id === 9n) throw new ConnectError("kb_not_found: no such item", Code.NotFound);
				seen.push({ delete: Number(req.id) });
				return {};
			},
			countKbIntelHot: () => ({ count: 3 }),
		});
	});
	return { api: kbIntelClient(transport), seen };
}

describe("the security news calls", () => {
	it("reads items into the screens' shape, hot first, low last, then the most recently mentioned", async () => {
		const { api, seen } = fake();
		const items = await api.list({ band: "hot", category: "own", unreadOnly: true });
		expect(seen[0]).toEqual({ list: { band: KbIntelBand.HOT, category: KbIntelCategory.OWN, unreadOnly: true } });
		expect(items.map((i) => [i.id, i.band, i.category, i.trust, i.readAt])).toEqual([
			[2, "hot", "own", "unverified", 5],
			[3, null, null, null, 0],
			[1, "digest", "trend", "sourced", 0],
			[4, "low", "trend", "unverified", 0],
		]);
		expect(items[2]?.cves).toEqual(["CVE-2026-1"]);
		expect(items[2]?.chatCount).toBe(2);
	});

	it("sends every band when no filter is set, and each write with an operation id", async () => {
		const { api, seen } = fake();
		await api.list({ band: null, category: null, unreadOnly: false });
		await api.markRead(2);
		expect(await api.markAllRead("hot")).toBe(4);
		expect(await api.markAllRead(null)).toBe(4);
		await api.remove(1);
		expect(await api.unreadHot()).toBe(3);
		expect(seen).toEqual([
			{ list: { band: KbIntelBand.UNSPECIFIED, category: KbIntelCategory.UNSPECIFIED, unreadOnly: false } },
			{ read: 2, op: true },
			{ readAll: KbIntelBand.HOT, op: true },
			{ readAll: KbIntelBand.UNSPECIFIED, op: true },
			{ delete: 1 },
		]);
	});

	it("fails with the Knowledge error of the server's code word", async () => {
		const { api } = fake();
		const err = await api.remove(9).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(KbError);
		expect((err as KbError).kind).toBe("not_found");
	});
});
