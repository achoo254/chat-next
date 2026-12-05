// What the intel reader makes of a message: the text read out of it, the
// owner's watchlist (matched here, hidden from Jev), the thresholds, and the
// news kept once however many groups carry it.
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { IntelItems, type NewItem } from "../../src/chat-intel/intel-items.ts";
import { bandOf, intelBody, judge } from "../../src/chat-intel/intel-score.ts";
import { looksLikeLeak, pointsAtPrimarySource, readText } from "../../src/chat-intel/intel-text.ts";
import { CHAT_INTEL_WATCHLIST_FILE, Watchlist, matchWatchlist, redactWatchlist, type WatchTerm } from "../../src/chat-intel/intel-watchlist.ts";

const dir = () => mkdtempSync(join(tmpdir(), "intel-pipeline-"));

// Invented names: nothing here is a real domain, address, brand or product of anyone.
const TERMS: WatchTerm[] = [
	{ kind: "domain", value: "example-host.test" },
	{ kind: "ip", value: "203.0.113.0/24" },
	{ kind: "brand", value: "acmecloud" },
	{ kind: "product", value: "panel pro" },
	{ kind: "tech", value: "connectwise" },
	{ kind: "topic", value: "ai agent" },
];

const ARTEX = [
	"ARTEX: AI hacking framework có thể tự động hóa các cuộc tấn công mạng từ một chiếc smartphone",
	"Theo các báo cáo từ Microsoft, CrowdStrike và Check Point Research, ARTEX đã được sử dụng trong những chiến dịch nhắm vào hàng trăm tổ chức.",
	"CrowdStrike cho biết nhóm Vapor Panda đã sử dụng ARTEX từ khoảng ngày 17/10/2026.",
	"Microsoft ghi nhận nhóm Storm-0940 xâm nhập thông qua ConnectWise Cloud Backup, hơn 2.250 Microsoft 365 tenants bị ảnh hưởng.",
].join("\n");

describe("reading a message", () => {
	test("links are made unclickable, CVE ids and hosts are named, control characters go", () => {
		const t = readText("Xem https://blog.example.org/post?id=1 và CVE-2026-1234, cve-2026-1234‮\u0000 đã bị khai thác tại 203.0.113.9");
		expect(t.text).toContain("hxxps://blog[.]example[.]org/post?id=1");
		expect(t.text).not.toContain("https://");
		expect(t.text.includes("\u0000") || t.text.includes("\u202e")).toBe(false);
		expect(t.cves).toEqual(["CVE-2026-1234"]);
		expect(t.linkHosts).toEqual(["blog.example.org"]);
		expect(t.named.ips).toEqual(["203.0.113.9"]);
	});

	test("the ARTEX post names its actors, its tool and the product it abused, and points at no primary source", () => {
		const t = readText(ARTEX);
		for (const name of ["ARTEX", "Vapor Panda", "Storm-0940", "ConnectWise"]) expect(t.entities).toContain(name);
		expect(pointsAtPrimarySource(ARTEX)).toBe(false);
	});

	test("a link to a vendor's own report or a CERT counts as a primary source, a retelling does not", () => {
		expect(pointsAtPrimarySource("https://www.microsoft.com/en-us/security/blog/2026/10/20/x")).toBe(true);
		expect(pointsAtPrimarySource("https://github.com/advisories/GHSA-xxxx")).toBe(true);
		expect(pointsAtPrimarySource("https://tin-tuc.example.net/artex")).toBe(false);
		expect(pointsAtPrimarySource("https://evil-microsoft.com.example.net/")).toBe(false);
	});

	test("words about a leak or a compromise are recognised", () => {
		expect(looksLikeLeak("Dữ liệu khách hàng bị rò rỉ trên diễn đàn")).toBe(true);
		expect(looksLikeLeak("new combolist dump")).toBe(true);
		expect(looksLikeLeak("Hướng dẫn cấu hình tường lửa")).toBe(false);
	});
});

describe("the watchlist", () => {
	test("matches domains and subdomains, addresses and ranges, names without accents or case, and not part of a word", () => {
		const t = readText("Tấn công vào mail.example-host.test từ 203.0.113.77, nhắm AcmeCloud và Panel Pro; không phải acmecloudy.");
		const kinds = matchWatchlist("Tấn công vào mail.example-host.test từ 203.0.113.77, nhắm AcmeCloud và Panel Pro; không phải acmecloudy.", t.named, TERMS).map((h) => h.kind);
		expect(kinds.sort()).toEqual(["brand", "domain", "ip", "product"]);
		expect(matchWatchlist("198.51.100.1 và notexample-host.test", readText("198.51.100.1 và notexample-host.test").named, TERMS)).toEqual([]);
	});

	test("hides domains, addresses, brand and product names from what Jev reads, and leaves public tech and topics", () => {
		const raw = "AcmeCloud và panel pro bị quét từ 203.0.113.5 tới host example-host.test; ConnectWise lỗi, AI agent mới.";
		const out = redactWatchlist(raw, TERMS);
		for (const secret of ["AcmeCloud", "panel pro", "203.0.113.5", "example-host.test"]) expect(out.toLowerCase()).not.toContain(secret.toLowerCase());
		expect(out).toContain("ConnectWise");
		expect(out).toContain("AI agent");
		expect(out).toContain("[tổ chức]");
		expect(out).toContain("[hạ tầng]");
	});

	test("hides names written with accents or in decomposed form", () => {
		const terms: WatchTerm[] = [{ kind: "brand", value: "dat viet" }];
		expect(redactWatchlist("Công ty Đạt Việt bị tấn công", terms)).not.toMatch(/Đạt Việt/);
		expect(redactWatchlist("Công ty Đạt Việt", [{ kind: "brand", value: "dat viet" }])).not.toMatch(/Vie/);
	});

	test("is read from an owner-only folder file again as it changes, and a broken file matches nothing", () => {
		const d = dir();
		const file = join(d, CHAT_INTEL_WATCHLIST_FILE);
		writeFileSync(file, JSON.stringify({ terms: [{ kind: "brand", value: "AcmeCloud" }, { kind: "nope", value: "x" }, { kind: "ip", value: "7" }] }), { mode: 0o600 });
		const lines: string[] = [];
		const list = new Watchlist(d, (l) => lines.push(l));
		expect(list.terms(0)).toEqual([{ kind: "brand", value: "acmecloud" }]);
		writeFileSync(file, "{ nope");
		expect(list.terms(10_000)).toEqual([{ kind: "brand", value: "acmecloud" }]);
		expect(list.terms(60_000)).toEqual([]);
		expect(lines.join("\n")).toContain("not valid JSON");
	});
});

describe("the thresholds", () => {
	const answer = (direct: number, trend: number, none: number) => ({ choice: [direct, trend, none].indexOf(Math.max(direct, trend, none)), probabilities: [direct, trend, none], confidence: 0.8 });

	test("1 minus «none» is the score, direct against trend picks the category, and below 0.6 is dropped", () => {
		expect(judge(answer(0.9, 0.05, 0.05), [])).toMatchObject({ category: "own", dropped: false });
		expect(judge(answer(0.1, 0.8, 0.1), [])).toMatchObject({ category: "trend", dropped: false });
		expect(judge(answer(0.05, 0.1, 0.85), [])).toMatchObject({ dropped: true });
		expect(judge(answer(0.2, 0.3, 0.5), [])).toMatchObject({ dropped: true });
	});

	test("a hit on the owner's own names makes it «own» when Jev says it matters at all, never when Jev says it does not", () => {
		const hit = [{ kind: "brand" as const, value: "acmecloud" }];
		expect(judge(answer(0.1, 0.7, 0.2), hit)).toMatchObject({ category: "own", dropped: false });
		expect(judge(answer(0.05, 0.05, 0.9), hit)).toMatchObject({ dropped: true });
		expect(judge(answer(0.1, 0.7, 0.2), [{ kind: "tech", value: "connectwise" }])).toMatchObject({ category: "trend" });
	});

	test("hot needs the owner's own work, a primary source (or several groups) and 0.9; every trend is digest; below 0.6 is nothing", () => {
		expect(bandOf("own", 0.95, "sourced")).toBe("hot");
		expect(bandOf("own", 0.95, "unverified")).toBe("digest");
		expect(bandOf("own", 0.8, "sourced")).toBe("digest");
		expect(bandOf("trend", 0.99, "sourced")).toBe("digest");
		expect(bandOf("own", 0.59, "sourced")).toBeUndefined();
	});

	test("what goes to Jev never carries a watchlist term of infrastructure or names", () => {
		const raw = "AcmeCloud, panel pro, 203.0.113.5 và example-host.test bị nhắm. ConnectWise cũng vậy.";
		const body = intelBody(redactWatchlist(readText(raw).text, TERMS), () => false);
		const sent = JSON.stringify(body).toLowerCase();
		for (const secret of ["acmecloud", "panel pro", "203.0.113", "example-host"]) expect(sent).not.toContain(secret);
		expect(sent).toContain("connectwise");
	});

	test("a Bearer value in a message is hidden by the Advisor guard before it can be sent", () => {
		const sent = JSON.stringify(intelBody("token: Bearer abcdefghijklmnopqrstuvwxyz0123456789ABCD", () => false));
		expect(sent).not.toContain("abcdefghijklmnopqrstuvwxyz");
		expect(sent).toContain("[hidden]");
	});
});

describe("the news kept", () => {
	const NOW = Date.now();
	const base = (over: Partial<NewItem>): NewItem => ({ at: NOW, chatId: "1", category: "trend", score: 0.8, sourced: false, text: readText(ARTEX).text, cves: [], entities: ["ARTEX"], linkHosts: [], touched: [], ...over });

	test("the same news in another group is one item with two groups, and becomes sourced", () => {
		const items = new IntelItems(dir());
		const first = items.add(base({}));
		expect(first?.merged).toBe(false);
		expect(first?.item).toMatchObject({ trust: "unverified", band: "digest", chatIds: ["1"] });
		const again = items.add(base({ at: NOW + 1_000, chatId: "2", text: `${readText(ARTEX).text} (theo nhóm khác)` }));
		expect(again?.merged).toBe(true);
		expect(again?.item).toMatchObject({ trust: "sourced", chatIds: ["1", "2"], lastAt: NOW + 1_000 });
		expect(items.list()).toHaveLength(1);
	});

	test("the same CVE set is one news whatever the words, and a different one is another", () => {
		const items = new IntelItems(dir());
		items.add(base({ text: "Lỗ hổng nghiêm trọng trong một phần mềm sao lưu", cves: ["CVE-2026-1111"] }));
		expect(items.add(base({ chatId: "3", text: "Bản tin khác hẳn về cùng lỗ hổng này", cves: ["CVE-2026-1111"] }))?.merged).toBe(true);
		expect(items.add(base({ chatId: "3", text: "Một chuyện hoàn toàn khác về gói phần mềm nọ", cves: ["CVE-2026-2222"] }))?.merged).toBe(false);
		expect(items.list()).toHaveLength(2);
	});

	test("two machines that keep the same news give it the same key, so Chat updates one entry instead of adding a second", () => {
		const pc = new IntelItems(dir());
		const mac = new IntelItems(dir());
		const a = pc.add(base({}))?.item;
		const b = mac.add(base({ chatId: "9", at: NOW + 5_000, text: `  ${readText(ARTEX).text.toUpperCase()}  ` }))?.item;
		expect(a?.id).toBe(b?.id);
		expect(a?.id).toMatch(/^[a-z0-9-]{8,64}$/);
		// With CVE ids the key follows the CVE set, whatever the words or their order.
		const c = pc.add(base({ text: "Lỗ hổng nghiêm trọng trong một phần mềm sao lưu", cves: ["CVE-2026-1111", "CVE-2026-0002"] }))?.item;
		const d = mac.add(base({ text: "Bản tin khác hẳn về cùng lỗ hổng này", cves: ["CVE-2026-0002", "CVE-2026-1111"] }))?.item;
		expect(c?.id).toBe(d?.id);
		expect(c?.id).not.toBe(a?.id);
	});

	test("a message below the digest threshold leaves nothing, and a sourced own-names message above 0.9 is hot", () => {
		const items = new IntelItems(dir());
		expect(items.add(base({ score: 0.5 }))).toBeUndefined();
		expect(items.list()).toHaveLength(0);
		expect(items.add(base({ category: "own", score: 0.95, sourced: true, text: "Báo cáo gốc về một lỗ hổng trong phần mềm máy chủ thư" }))?.item.band).toBe("hot");
	});

	test("items survive a restart in an owner-only file, forget what is older than 30 days, and the app can take them", () => {
		const d = dir();
		let now = 1_000_000;
		const items = new IntelItems(d, () => undefined, () => now);
		const a = items.add(base({ at: now }));
		expect(new IntelItems(d).list()).toHaveLength(1);
		expect(statSync(join(d, "chat-intel-items.json")).mode & 0o077).toBe(0);
		now += 31 * 24 * 3_600_000;
		items.add(base({ at: now, chatId: "9", text: "Một tin hoàn toàn mới và khác về cách tấn công chuỗi cung ứng" }));
		expect(items.list().map((i) => i.chatIds)).toEqual([["9"]]);
		items.take(items.list().map((i) => i.id));
		expect(items.list()).toEqual([]);
		expect(a).toBeDefined();
		expect(JSON.parse(readFileSync(join(d, "chat-intel-items.json"), "utf8")).items).toEqual([]);
	});
});
