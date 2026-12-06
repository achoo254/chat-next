// «Nguồn kiến trúc» in Knowledge › Nguồn dữ liệu on the real app and the
// generated KbService calls: the Advisor's decision log per source with its
// confidence and reason, how each source reads, the override buttons calling
// OverrideArchSource, the Telegram channel added by hand (checked before it
// is sent), the seed keywords up to the server's limit, and the reader picker
// suggesting the intelligence reader without saving it.
import { KbArchDecider, KbArchReadState, KbArchSourceKind, KbArchSourceState } from "@achoo254/chat-proto/kb";
import { generateKeyPair } from "@achoo254/chat-remote-protocol";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemorySqlFactory } from "../../../../packages/core/test/support/node-sql.ts";
import { App } from "../../src/app.tsx";
import { ARCH_CREDENTIALS_COMMAND } from "../../src/architecture/architecture-source-refs.ts";
import { ChatFixture, fixtureConnector } from "../support/fake-chat.ts";
import { FAKE_NOW, FakeKb } from "../support/fake-kb.ts";
import { routerFetch } from "../support/router-fetch.ts";

const LONG = { timeout: 8000 };

vi.mock("../../src/machines/link/device-keys.ts", () => ({
	deviceKeyStore: () => {
		const key = generateKeyPair();
		return {
			device: () => key,
			renew: () => key,
			seenMachineKey: async () => null,
			rememberMachineKey: async () => undefined,
			forgetMachineKey: async () => undefined,
		};
	},
}));

afterEach(() => {
	window.localStorage.clear();
});

function open(kb: FakeKb): void {
	const fixture = new ChatFixture();
	kb.selfId = fixture.selfId;
	window.localStorage.setItem(`kb:access:${fixture.selfId}`, "rw");
	window.history.replaceState(null, "", "/kb/sources");
	const rpcFetch = routerFetch((router) => {
		fixture.routes(router);
		kb.routes(router);
	});
	render(<App rpcFetch={rpcFetch} messagingConnector={fixtureConnector(fixture, async () => new MemorySqlFactory())} />);
}

function rowOf(region: HTMLElement, name: string): HTMLElement {
	const row = within(region).getByText(name).closest("li");
	if (row === null) throw new Error(`no row ${name}`);
	return row;
}

function sampleKb(): FakeKb {
	const kb = new FakeKb();
	kb.archReader = { machineId: 7n, name: "may-doc", gone: false, chosenAt: BigInt(FAKE_NOW - 600), seenAt: BigInt(FAKE_NOW - 60) };
	kb.archKeywords = ["rate limit", "connection pool"];
	kb.archSources = [
		{ id: 1n, kind: KbArchSourceKind.TELEGRAM, ref: "cand_channel", state: KbArchSourceState.CANDIDATE, hasScore: true, score: 64 },
		{
			id: 2n,
			kind: KbArchSourceKind.TELEGRAM,
			ref: "trial_channel",
			title: "Kênh thử",
			state: KbArchSourceState.TRIAL,
			readState: KbArchReadState.OK,
			seen: 12,
			kept: 3,
			trialSince: BigInt(FAKE_NOW - 3 * 86400),
			readAt: BigInt(FAKE_NOW - 120),
			decidedBy: KbArchDecider.ADVISOR,
			hasDecisionP: true,
			decisionP: 82,
			decisionReason: "Nhiều bài thiết kế API",
			decidedAt: BigInt(FAKE_NOW - 3 * 86400),
		},
		{
			id: 3n,
			kind: KbArchSourceKind.TELEGRAM,
			ref: "flood_channel",
			state: KbArchSourceState.TRIAL,
			readState: KbArchReadState.ERROR,
			error: "flood_wait",
			decidedBy: KbArchDecider.ADVISOR,
			hasDecisionP: true,
			decisionP: 71,
			decidedAt: BigInt(FAKE_NOW - 86400),
		},
		{ id: 4n, kind: KbArchSourceKind.TELEGRAM, ref: "rejected_channel", state: KbArchSourceState.REJECTED, decidedBy: KbArchDecider.ADVISOR, hasDecisionP: true, decisionP: 90, decisionReason: "Quảng cáo" },
	];
	return kb;
}

describe("«Nguồn kiến trúc»", () => {
	it("shows each source with the Advisor's decision, confidence and reason, and how it reads", async () => {
		const kb = sampleKb();
		open(kb);
		const region = await screen.findByRole("region", { name: "Nguồn kiến trúc" }, LONG);
		const list = await within(region).findByRole("list", { name: "Nguồn kiến trúc" }, LONG);
		const trial = rowOf(list, "Kênh thử");
		expect(trial.textContent).toContain("Đang thử");
		expect(trial.textContent).toContain("Quyết định: Duyệt");
		expect(trial.textContent).toContain("Cố vấn");
		expect(trial.textContent).toContain("82%");
		expect(trial.textContent).toContain("Nhiều bài thiết kế API");
		expect(trial.textContent).toContain("Giữ 3/12 tin (25%)");
		expect(trial.textContent).toContain("Đang đọc");
		expect(rowOf(list, "@flood_channel").textContent).toContain("Telegram yêu cầu chờ trước khi vào thêm kênh");
		const candidate = rowOf(list, "@cand_channel");
		expect(candidate.textContent).toContain("Chờ Cố vấn quyết");
		expect(candidate.textContent).toContain("Điểm mẫu 64/100");
		expect(rowOf(list, "@rejected_channel").textContent).toContain("Quyết định: Từ chối");
		// The sources read come first, the closed ones last.
		expect(within(list).getAllByRole("listitem").map((li) => li.dataset.source)).toEqual(["2", "3", "1", "4"]);
		expect(within(region).getByText(/Máy đọc báo về/)).toBeTruthy();
	});

	it("overrides a decision through OverrideArchSource, never by default", async () => {
		const kb = sampleKb();
		open(kb);
		const region = await screen.findByRole("region", { name: "Nguồn kiến trúc" }, LONG);
		const list = await within(region).findByRole("list", { name: "Nguồn kiến trúc" }, LONG);
		expect(kb.calls.filter((c) => c.startsWith("archOverride"))).toEqual([]);
		const user = userEvent.setup();
		await user.click(within(list).getByRole("button", { name: "Bỏ Kênh thử" }));
		await waitFor(() => expect(kb.calls).toContain("archOverride:2:DROP"), LONG);
		await waitFor(() => expect(rowOf(list, "Kênh thử").textContent).toContain("Quyết định: Bỏ"), LONG);
		expect(rowOf(list, "Kênh thử").textContent).toContain("Bạn");
		await user.click(within(list).getByRole("button", { name: "Từ chối @cand_channel" }));
		await waitFor(() => expect(kb.calls).toContain("archOverride:1:REJECT"), LONG);
		await user.click(within(list).getByRole("button", { name: "Duyệt @rejected_channel" }));
		await waitFor(() => expect(kb.calls).toContain("archOverride:4:APPROVE"), LONG);
	});

	it("adds a Telegram channel only when its name is valid", async () => {
		const kb = sampleKb();
		open(kb);
		const region = await screen.findByRole("region", { name: "Nguồn kiến trúc" }, LONG);
		const input = await within(region).findByRole("textbox", { name: "Kênh Telegram" }, LONG);
		const user = userEvent.setup();
		await user.type(input, "https://t.me/+invite");
		await user.click(addButton(region));
		expect(await within(region).findByText(/Chưa đúng tên kênh Telegram công khai/, {}, LONG)).toBeTruthy();
		expect(kb.calls.some((c) => c.startsWith("archAdd"))).toBe(false);

		await user.clear(input);
		await user.type(input, "https://t.me/New_Arch");
		await user.type(within(region).getByRole("textbox", { name: "Tên hiển thị (không bắt buộc)" }), "Kênh mới");
		await user.click(addButton(region));
		await waitFor(() => expect(kb.calls).toContain(`archAdd:${KbArchSourceKind.TELEGRAM}:new_arch:Kênh mới`), LONG);
		const list = within(region).getByRole("list", { name: "Nguồn kiến trúc" });
		await waitFor(() => expect(rowOf(list, "Kênh mới").textContent).toContain("Bạn thêm"), LONG);
	});

	it("adds a source of every kind with its normalised reference, refused first by the server's rules", async () => {
		const kb = sampleKb();
		open(kb);
		const region = await screen.findByRole("region", { name: "Nguồn kiến trúc" }, LONG);
		const kind = (await within(region).findByRole("combobox", { name: "Loại nguồn" }, LONG)) as HTMLSelectElement;
		expect([...kind.options].map((o) => o.textContent)).toEqual(["Kênh Telegram", "Blog/RSS", "Hacker News (từ khoá)", "GitHub (repo)", "Bluesky (tài khoản)", "Reddit (subreddit)"]);
		const user = userEvent.setup();
		const cases = [
			{ option: "GitHub (repo)", label: "Repo GitHub", bad: "https://github.com/only-owner", good: "https://github.com/Cloudflare/workerd", wire: KbArchSourceKind.GITHUB_REPO, ref: "cloudflare/workerd" },
			{ option: "Bluesky (tài khoản)", label: "Tài khoản Bluesky", bad: "did:plc:x", good: "https://bsky.app/profile/Jay.bsky.team", wire: KbArchSourceKind.BLUESKY_ACTOR, ref: "jay.bsky.team" },
			{ option: "Reddit (subreddit)", label: "Subreddit", bad: "R/golang", good: "https://www.reddit.com/r/golang", wire: KbArchSourceKind.REDDIT_SUB, ref: "golang" },
			{ option: "Blog/RSS", label: "Địa chỉ RSS", bad: "https://@blog.example/feed", good: "https://blog.example/feed.xml", wire: KbArchSourceKind.RSS, ref: "https://blog.example/feed.xml" },
			{ option: "Hacker News (từ khoá)", label: "Từ khoá Hacker News", bad: null, good: "connection pool", wire: KbArchSourceKind.HN_QUERY, ref: "connection pool" },
		];
		for (const c of cases) {
			await user.selectOptions(kind, c.option);
			const input = within(region).getByRole("textbox", { name: c.label });
			if (c.bad !== null) {
				await user.clear(input);
				await user.type(input, c.bad);
				await user.click(addButton(region, c.label));
				expect(await within(region).findByRole("alert", {}, LONG)).toBeTruthy();
				expect(kb.calls.some((call) => call.startsWith(`archAdd:${c.wire}:`))).toBe(false);
			}
			await user.clear(input);
			await user.type(input, c.good);
			await user.click(addButton(region, c.label));
			await waitFor(() => expect(kb.calls).toContain(`archAdd:${c.wire}:${c.ref}:`), LONG);
		}
		// Each new source shows its kind and a link to its own page.
		const list = within(region).getByRole("list", { name: "Nguồn kiến trúc" });
		const github = rowOf(list, "cloudflare/workerd");
		expect(within(github).getByText("GitHub")).toBeTruthy();
		const link = within(github).getByRole("link", { name: "cloudflare/workerd" });
		expect(link.getAttribute("href")).toBe("https://github.com/cloudflare/workerd");
		expect(link.getAttribute("target")).toBe("_blank");
		expect(link.getAttribute("rel")).toBe("noopener noreferrer");
		expect(within(rowOf(list, "r/golang")).getByRole("link").getAttribute("href")).toBe("https://www.reddit.com/r/golang/");
	});

	it("shows the server's own words when it still refuses a source", async () => {
		const kb = sampleKb();
		kb.archAddRefusal = "ref is not a valid github_repo reference";
		open(kb);
		const region = await screen.findByRole("region", { name: "Nguồn kiến trúc" }, LONG);
		const user = userEvent.setup();
		await user.selectOptions(await within(region).findByRole("combobox", { name: "Loại nguồn" }, LONG), "GitHub (repo)");
		await user.type(within(region).getByRole("textbox", { name: "Repo GitHub" }), "owner/name");
		await user.click(addButton(region, "Repo GitHub"));
		expect(await within(region).findByText(/Máy chủ báo: ref is not a valid github_repo reference/, {}, LONG)).toBeTruthy();
	});

	it("says in plain words that the reading machine lacks the Bluesky keys, only for a Bluesky source", async () => {
		const kb = sampleKb();
		kb.archSources.push({
			id: 5n,
			kind: KbArchSourceKind.BLUESKY_ACTOR,
			ref: "jay.bsky.team",
			state: KbArchSourceState.TRIAL,
			readState: KbArchReadState.ERROR,
			error: "no_credentials",
		});
		kb.archSources.push({ id: 6n, kind: KbArchSourceKind.REDDIT_SUB, ref: "golang", state: KbArchSourceState.TRIAL, readState: KbArchReadState.ERROR, error: "no_credentials" });
		open(kb);
		const region = await screen.findByRole("region", { name: "Nguồn kiến trúc" }, LONG);
		const list = await within(region).findByRole("list", { name: "Nguồn kiến trúc" }, LONG);
		const row = rowOf(list, "@jay.bsky.team");
		expect(row.textContent).toContain("Máy đọc chưa có khoá Bluesky — chạy");
		expect(row.textContent).toContain(ARCH_CREDENTIALS_COMMAND);
		expect(within(row).getByText("Bluesky")).toBeTruthy();
		expect(rowOf(list, "r/golang").textContent).not.toContain(ARCH_CREDENTIALS_COMMAND);
	});

	it("edits the seed keywords up to the limit, saved at each change", async () => {
		const kb = sampleKb();
		kb.archKeywords = Array.from({ length: 29 }, (_, i) => `k${i}`);
		open(kb);
		const region = await screen.findByRole("region", { name: "Nguồn kiến trúc" }, LONG);
		const input = await within(region).findByRole("textbox", { name: "Từ khoá mới" }, LONG);
		const user = userEvent.setup();
		await user.type(input, "K1{Enter}");
		expect(await within(region).findByText("Từ khoá này đã có.", {}, LONG)).toBeTruthy();
		expect(kb.calls.some((c) => c.startsWith("archKeywords"))).toBe(false);

		await user.clear(input);
		await user.type(input, "rate limit{Enter}");
		await waitFor(() => expect(kb.calls.some((c) => c.startsWith("archKeywords:") && c.endsWith("|k28|rate limit"))).toBe(true), LONG);
		// The 30th keyword fills the list: no more can be typed.
		await waitFor(() => expect((within(region).getByRole("textbox", { name: "Từ khoá mới" }) as HTMLInputElement).disabled).toBe(true), LONG);
		expect(within(region).getByText("Đã đủ số từ khoá tối đa.")).toBeTruthy();

		await user.click(within(region).getByRole("button", { name: "Bỏ từ khoá k0" }));
		await waitFor(() => expect(kb.calls.some((c) => c.startsWith("archKeywords:k1|"))).toBe(true), LONG);
	});

	it("suggests the intelligence reader without saving it until the user picks", async () => {
		const kb = sampleKb();
		kb.archReader = null;
		kb.archIntelReader = { machineId: 9n, name: "may-tinh-bao", gone: false, chosenAt: BigInt(FAKE_NOW), seenAt: BigInt(FAKE_NOW) };
		open(kb);
		const region = await screen.findByRole("region", { name: "Nguồn kiến trúc" }, LONG);
		const picker = (await within(region).findByRole("combobox", { name: "Máy đọc kiến trúc" }, LONG)) as HTMLSelectElement;
		expect(picker.value).toBe("9");
		expect(within(region).getByText(/Gợi ý: may-tinh-bao/)).toBeTruthy();
		expect(kb.calls.some((c) => c.startsWith("archReader"))).toBe(false);
		await userEvent.click(within(region).getByRole("button", { name: "Lưu máy đọc" }));
		await waitFor(() => expect(kb.calls).toContain("archReader:9"), LONG);
		await waitFor(() => expect(within(region).queryByText(/Gợi ý:/)).toBeNull(), LONG);
	});
});

/** The «Thêm» button of the form adding a source (the keywords form has one too). */
function addButton(region: HTMLElement, input = "Kênh Telegram"): HTMLElement {
	const form = within(region).getByRole("textbox", { name: input }).closest("form");
	if (form === null) throw new Error("no add form");
	return within(form).getByRole("button", { name: "Thêm" });
}
