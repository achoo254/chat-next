// The KPI portal of the manifest (`myinet`): exactly one endpoint, its KPI
// search, which only lists entries. The address, path, `api` field and
// account all come from the manifest; the code allows that one path with
// POST and refuses any other path or method before a request. The body is
// built from read parameters only (the month, the page, the rows). The
// session cookies come from the folder's env files; an expired session
// (401, 403, a redirect, a login page) answers «phiên <label> hết hạn» as a
// tool error, so the analysis goes on and names the portal as missing.
// Without the endpoint in the manifest the tool answers «chưa nối <label>».
import { z } from "zod";
import type { ToolRegistrar } from "../groups.ts";
import { failure, ok } from "../mcp-result.ts";
import { redact } from "../redact.ts";
import type { MyinetSearch } from "./work-credentials.ts";

export const MYINET_TOOLS = ["myinet_kpi"] as const;

export type PostFetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; redirect: "manual"; signal: AbortSignal }) => Promise<Response>;

const TIMEOUT_MS = 20_000;
const TEXT_CHARS = 1_500;
/** A result is cut here too (the read-only ticket cuts every result the same way). */
const RESULT_MAX_CHARS = 16 * 1024;
const ENTRY_KEYS = ["monthStr", "target", "result", "description", "difficulty", "status", "note", "createdDate"];

export function notConnected(label: string): string {
	return `chưa nối ${label}: tunelo has no read-only connection to this portal; leave its KPI and OKR out and name it as a missing source.`;
}

export function sessionExpired(label: string): string {
	return `phiên ${label} hết hạn: the owner must renew the portal's session cookies; name it as a missing source.`;
}

/** The session is gone: the portal sent the caller to sign in. */
export class SessionExpired extends Error {}

/** The current month in Asia/Saigon, as YYYY-MM. */
export function currentMonth(now = new Date()): string {
	const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Saigon", year: "numeric", month: "2-digit" }).formatToParts(now);
	return `${parts.find((p) => p.type === "year")?.value ?? "1970"}-${parts.find((p) => p.type === "month")?.value ?? "01"}`;
}

function plain(value: unknown): unknown {
	if (typeof value !== "string") return value;
	const text = value.replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
	return text.length > TEXT_CHARS ? `${text.slice(0, TEXT_CHARS)}…` : text;
}

export class KpiSearchReader {
	constructor(
		private readonly search: MyinetSearch,
		private readonly fetcher: PostFetch = (url, init) => fetch(url, init),
	) {}

	/** The one request the portal may get: POST to the declared search path; anything else throws before it is sent. */
	async request(method: string, path: string, body: Record<string, unknown>): Promise<unknown> {
		if (method !== "POST" || path !== this.search.path) throw new Error("only the portal's KPI search (POST) may be called");
		const res = await this.fetcher(`${this.search.baseUrl}${path}`, {
			method,
			headers: { "content-type": "application/json", accept: "application/json", cookie: this.search.cookie },
			body: JSON.stringify(body),
			redirect: "manual",
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
		const type = res.headers.get("content-type") ?? "";
		if (res.status === 401 || res.status === 403 || (res.status >= 300 && res.status < 400) || res.redirected || /login|signin|dang-nhap/i.test(res.url) || type.includes("text/html")) {
			throw new SessionExpired("the session expired");
		}
		if (!res.ok) throw new Error(`the portal answered ${res.status}`);
		return JSON.parse(await res.text()) as unknown;
	}

	/** The account's KPI entries of `month` (YYYY-MM), one page. */
	async kpi(month: string, page: number, rows: number): Promise<unknown> {
		const [year = "", mm = ""] = month.split("-");
		const body = {
			...(this.search.apiName ? { api: this.search.apiName } : {}),
			account: this.search.account,
			monthStr: `${mm}${year}`,
			page,
			pageSize: rows,
		};
		const answer = await this.request("POST", this.search.path, body);
		const r = typeof answer === "object" && answer !== null ? (answer as Record<string, unknown>) : {};
		const content = Array.isArray(r.content) ? r.content : [];
		return {
			month,
			page: r.number ?? page,
			total: r.totalElements ?? content.length,
			totalPages: r.totalPages,
			entries: content.map((entry) => {
				const e = typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>) : {};
				return Object.fromEntries(ENTRY_KEYS.filter((k) => e[k] !== undefined && e[k] !== "").map((k) => [k, plain(e[k])]));
			}),
		};
	}
}

export function registerMyinetTools(tools: ToolRegistrar, label: string, search?: MyinetSearch, fetcher?: PostFetch): void {
	const reader = search ? new KpiSearchReader(search, fetcher) : undefined;
	tools.registerTool(
		"myinet_kpi",
		{
			title: `KPI and OKR (${label})`,
			description: reader
				? `The owner's KPI and OKR entries on ${label} for one month (target, self-reported result, status). Read-only. Compare total with the entries received; ask the next page when it is larger.`
				: `The owner's KPI and OKR on ${label}. Not connected: it answers that, so name the portal as a missing source.`,
			inputSchema: z.object({
				month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional().describe("YYYY-MM; this month when unset"),
				page: z.number().int().min(0).max(20).optional(),
				rows: z.number().int().min(1).max(100).optional(),
			}),
			annotations: { readOnlyHint: true, openWorldHint: true },
		},
		async (args) => {
			if (!reader) return failure(new Error(notConnected(label)));
			try {
				const value = await reader.kpi(args.month ?? currentMonth(), args.page ?? 0, args.rows ?? 30);
				const result = ok(value);
				const cut = (text: string) => (text.length > RESULT_MAX_CHARS ? `${text.slice(0, RESULT_MAX_CHARS)}
… (cut: ask a later page)` : text);
				return { ...result, content: result.content.map((c) => (c.type === "text" ? { ...c, text: cut(redact(c.text)) } : c)) };
			} catch (err) {
				if (err instanceof SessionExpired) return failure(new Error(sessionExpired(label)));
				return failure(new Error(redact(`${label}: ${err instanceof Error ? err.message : String(err)}`)));
			}
		},
	);
}
