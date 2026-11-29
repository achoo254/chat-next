// The KPI portal's one endpoint: POST to the declared search path only, a
// body of read parameters, the session's cookies, an expired session or a
// missing endpoint answered as a tool error, and the portal never counted
// for the work credentials flag.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { describe, expect, test } from "vitest";
import { ToolTable } from "../../src/mcp/groups.ts";
import { KpiSearchReader, type PostFetch, currentMonth, registerMyinetTools } from "../../src/mcp/work-facts/myinet-read-tools.ts";
import { type MyinetSearch, loadWorkCredentials } from "../../src/mcp/work-facts/work-credentials.ts";
import { setWorkCredentialsFolder } from "../../src/mcp/work-facts/work-credentials-setting.ts";

const SID = "sid-value-of-the-test-0001";
const SEARCH: MyinetSearch = { baseUrl: "https://kpi.example.com", path: "/api/v1/kpi/search", apiName: "/kpi/search", account: "owner@example.com", cookie: `sid=${SID}` };

function text(result: CallToolResult): string {
	return result.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n");
}

type Sent = { url: string; method: string; body: unknown; cookie: string | undefined; redirect: string };

function portal(answer: () => Response): { fetcher: PostFetch; sent: Sent[] } {
	const sent: Sent[] = [];
	const fetcher: PostFetch = async (url, init) => {
		sent.push({ url, method: init.method, body: JSON.parse(init.body) as unknown, cookie: init.headers.cookie, redirect: init.redirect });
		return answer();
	};
	return { fetcher, sent };
}

function tool(fetcher: PostFetch, search: MyinetSearch = SEARCH): ToolTable {
	const table = new ToolTable();
	registerMyinetTools(table, "the KPI site", search, fetcher);
	return table;
}

const PAGE = { number: 0, totalElements: 1, totalPages: 1, content: [{ _id: "x1", monthStr: "112026", target: "Ra mắt <b>trợ lý</b>", result: "Xong", status: "waiting", account: "owner@example.com", secret: SID }] };

describe("the KPI portal", () => {
	test("searches with POST to the declared path, a body of read parameters and the session's cookies", async () => {
		const p = portal(() => Response.json(PAGE));
		const result = await tool(p.fetcher).call("myinet_kpi", { month: "2026-11", page: 1, rows: 30 });
		expect(result.isError).toBeUndefined();
		expect(p.sent).toEqual([{ url: "https://kpi.example.com/api/v1/kpi/search", method: "POST", body: { api: "/kpi/search", account: "owner@example.com", monthStr: "112026", page: 1, pageSize: 30 }, cookie: `sid=${SID}`, redirect: "manual" }]);
		expect(JSON.parse(text(result))).toEqual({ month: "2026-11", page: 0, total: 1, totalPages: 1, entries: [{ monthStr: "112026", target: "Ra mắt trợ lý", result: "Xong", status: "waiting" }] });
		expect(text(result)).not.toContain(SID);
	});

	test("refuses any other path or method before a request", async () => {
		const p = portal(() => Response.json(PAGE));
		const reader = new KpiSearchReader(SEARCH, p.fetcher);
		await expect(reader.request("POST", "/api/v1/kpi/create", {})).rejects.toThrow("only the portal's KPI search");
		await expect(reader.request("GET", SEARCH.path, {})).rejects.toThrow("only the portal's KPI search");
		expect(p.sent).toEqual([]);
	});

	test.each([
		["401", () => new Response("", { status: 401 })],
		["403", () => new Response("", { status: 403 })],
		["a redirect to sign in", () => new Response(null, { status: 302, headers: { location: "/login" } })],
		["a login page", () => new Response("<html>login</html>", { status: 200, headers: { "content-type": "text/html" } })],
	])("answers that the session expired on %s, as a tool error", async (_why, answer) => {
		const result = await tool(portal(answer).fetcher).call("myinet_kpi", {});
		expect(result.isError).toBe(true);
		expect(text(result)).toContain("phiên the KPI site hết hạn");
	});

	test("answers that it is not connected without the endpoint, and sends nothing", async () => {
		const p = portal(() => Response.json(PAGE));
		const table = new ToolTable();
		registerMyinetTools(table, "the KPI site", undefined, p.fetcher);
		const result = await table.call("myinet_kpi", {});
		expect(text(result)).toContain("chưa nối the KPI site");
		expect(p.sent).toEqual([]);
	});

	test("asks this month by default", async () => {
		const p = portal(() => Response.json({ content: [] }));
		await tool(p.fetcher).call("myinet_kpi", {});
		const [year, month] = currentMonth().split("-");
		expect((p.sent[0]?.body as { monthStr: string }).monthStr).toBe(`${month}${year}`);
	});

	test("is configured from the manifest, and never makes the machine ready on its own", async () => {
		const root = mkdtempSync(join(tmpdir(), "tunelo-kpi-"));
		const config = join(root, "config");
		const creds = join(root, "creds");
		mkdirSync(config);
		mkdirSync(creds);
		const myinet = { label: "the KPI site", cookieEnvs: ["sid", "ssid"], baseUrl: "https://kpi.example.com", kpiSearchPath: "/api/v1/kpi/search", kpiApiName: "/kpi/search", account: "owner@example.com" };
		writeFileSync(join(creds, "work-facts.json"), JSON.stringify({ version: 1, myinet }));
		writeFileSync(join(creds, "work.env"), `sid=${SID}\nssid=second-value-0002\n`);
		await setWorkCredentialsFolder(config, creds);
		const loaded = await loadWorkCredentials(config);
		expect(loaded.sources.myinet?.search).toEqual({ baseUrl: "https://kpi.example.com", path: "/api/v1/kpi/search", apiName: "/kpi/search", account: "owner@example.com", cookie: `sid=${SID}; ssid=second-value-0002` });
		expect(loaded.status).toEqual([expect.objectContaining({ source: "myinet the KPI site", ok: true })]);
		expect(loaded.ready).toBe(false);
		expect(JSON.stringify(loaded.status)).not.toContain(SID);

		writeFileSync(join(creds, "work-facts.json"), JSON.stringify({ version: 1, myinet: { ...myinet, kpiSearchPath: "/api/../admin" } }));
		expect((await loadWorkCredentials(config)).error).toContain("myinet.kpiSearchPath");
	});
});
