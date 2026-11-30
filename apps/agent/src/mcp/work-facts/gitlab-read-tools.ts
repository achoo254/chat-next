// GitLab facts for the reply assistant: REST v4, GET only, and only in the
// projects the manifest declares (any other is refused before a request).
// The token goes in the PRIVATE-TOKEN header, only to the declared address (a
// redirect is refused, never followed, as it could lead the header to another
// host), and never into a result: the host redacts every result and the token
// is a remembered secret. Secret files (secret-file-names.ts) are never read
// or found; merge requests and issues come without their diffs.
import { z } from "zod";
import type { ToolRegistrar } from "../groups.ts";
import { attempt } from "../mcp-result.ts";
import { SECRET_FILE, isSecretProjectPath } from "./secret-file-names.ts";
import type { GitlabSource } from "./work-credentials.ts";

export type FetchLike = (url: string, init: { method: "GET"; headers: Record<string, string>; redirect: "manual"; signal: AbortSignal }) => Promise<Response>;

const REQUEST_TIMEOUT_MS = 15_000;
/** Bytes of a raw file read; the host cuts every result further. */
const MAX_FILE_BYTES = 64 * 1024;
const PER_PAGE = 10;

export const GITLAB_TOOLS = ["gitlab_search", "gitlab_get_file", "gitlab_get_mr", "gitlab_get_issue", "gitlab_pipelines"] as const;

const projectArg = z.string().min(1).max(200).describe("A project path the manifest declares, such as group/project");
const iid = z.number().int().min(1).max(10_000_000);

/** Fields of an MR or issue worth reading; the rest of GitLab's answer is noise for a reply. */
function pick(value: unknown, keys: readonly string[]): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
	const row = value as Record<string, unknown>;
	const out: Record<string, unknown> = {};
	for (const key of keys) if (row[key] !== undefined) out[key] = key === "author" || key === "assignee" ? pick(row[key], ["username", "name"]) : row[key];
	return out;
}

/** A code search hit whose file is named and is no secret file. */
function isReadableBlob(hit: unknown): boolean {
	const { path, filename } = pick(hit, ["path", "filename"]);
	const names = [path, filename].filter((name) => name !== undefined);
	return names.length > 0 && names.every((name) => typeof name === "string" && !isSecretProjectPath(name));
}

const ITEM_KEYS = ["iid", "title", "state", "web_url", "author", "assignee", "labels", "milestone", "created_at", "updated_at", "merged_at", "closed_at", "due_date", "source_branch", "target_branch", "description", "detailed_merge_status", "draft"];
const PIPELINE_KEYS = ["id", "status", "ref", "sha", "web_url", "created_at", "updated_at"];

export class GitlabReader {
	constructor(
		private readonly source: GitlabSource,
		private readonly fetcher: FetchLike = (url, init) => fetch(url, init),
	) {}

	/** The declared project named `given`; throws for any other. */
	project(given: string): string {
		const found = this.source.projects.find((p) => p.toLowerCase() === given.trim().toLowerCase());
		if (!found) throw new Error(`${given} is not one of the projects this machine may read: ${this.source.projects.join(", ")}`);
		return found;
	}

	/** GET `path` (under /api/v4/projects/<project>) with `query`; JSON, or text for a raw file. */
	async get(project: string, path: string, query: Record<string, string> = {}, raw = false): Promise<unknown> {
		const url = new URL(`${this.source.baseUrl}/api/v4/projects/${encodeURIComponent(this.project(project))}${path}`);
		for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
		const headers = { "PRIVATE-TOKEN": this.source.token, accept: raw ? "text/plain" : "application/json" };
		const res = await this.fetcher(url.toString(), { method: "GET", headers, redirect: "manual", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
		if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) throw new Error("GitLab answered with a redirect, which is not followed: check the baseUrl of the manifest");
		if (res.status === 401) throw new Error("GitLab refused the token: it may have expired");
		if (res.status === 404) throw new Error("not found in GitLab");
		if (!res.ok) throw new Error(`GitLab answered ${res.status}`);
		const text = await res.text();
		if (raw) return text.length > MAX_FILE_BYTES ? `${text.slice(0, MAX_FILE_BYTES)}\n… (file cut)` : text;
		return JSON.parse(text) as unknown;
	}
}

/** The GitLab tools of the work facts group. */
export function registerGitlabTools(tools: ToolRegistrar, reader: GitlabReader, projects: readonly string[]): void {
	const known = `Projects: ${projects.join(", ")}.`;
	tools.registerTool(
		"gitlab_search",
		{
			title: "Search GitLab",
			description: `Search one GitLab project for code (blobs), merge requests, issues or commits. Read-only. ${known}`,
			inputSchema: z.object({
				project: projectArg,
				scope: z.enum(["blobs", "merge_requests", "issues", "commits"]),
				query: z.string().min(2).max(200),
			}),
			annotations: { readOnlyHint: true, openWorldHint: true },
		},
		(args) =>
			attempt(async () => {
				const found = await reader.get(args.project, "/search", { scope: args.scope, search: args.query, per_page: String(PER_PAGE) });
				if (!Array.isArray(found) || args.scope === "commits") return found;
				if (args.scope === "blobs") return found.filter(isReadableBlob);
				return found.map((item) => pick(item, ITEM_KEYS.filter((k) => k !== "description")));
			}),
	);
	tools.registerTool(
		"gitlab_get_file",
		{
			title: "Read a GitLab file",
			description: `The raw text of one file of a project at a branch, tag or commit (default branch when unset). Read-only. ${known}`,
			inputSchema: z.object({ project: projectArg, path: z.string().min(1).max(500), ref: z.string().min(1).max(200).optional() }),
			annotations: { readOnlyHint: true, openWorldHint: true },
		},
		(args) =>
			attempt(() => {
				if (isSecretProjectPath(args.path)) throw new Error(SECRET_FILE);
				return reader.get(args.project, `/repository/files/${encodeURIComponent(args.path)}/raw`, args.ref ? { ref: args.ref } : {}, true);
			}),
	);
	tools.registerTool(
		"gitlab_get_mr",
		{
			title: "Read a merge request",
			description: `One merge request of a project by its iid: state, author, branches, merge status, link. Read-only. ${known}`,
			inputSchema: z.object({ project: projectArg, iid }),
			annotations: { readOnlyHint: true, openWorldHint: true },
		},
		(args) => attempt(async () => pick(await reader.get(args.project, `/merge_requests/${args.iid}`), ITEM_KEYS)),
	);
	tools.registerTool(
		"gitlab_get_issue",
		{
			title: "Read an issue",
			description: `One issue of a project by its iid: state, assignee, labels, due date, link. Read-only. ${known}`,
			inputSchema: z.object({ project: projectArg, iid }),
			annotations: { readOnlyHint: true, openWorldHint: true },
		},
		(args) => attempt(async () => pick(await reader.get(args.project, `/issues/${args.iid}`), ITEM_KEYS)),
	);
	tools.registerTool(
		"gitlab_pipelines",
		{
			title: "Recent pipelines",
			description: `The newest CI pipelines of a project, optionally of one branch or tag. Read-only. ${known}`,
			inputSchema: z.object({ project: projectArg, ref: z.string().min(1).max(200).optional() }),
			annotations: { readOnlyHint: true, openWorldHint: true },
		},
		(args) =>
			attempt(async () => {
				const list = await reader.get(args.project, "/pipelines", { per_page: String(PER_PAGE), ...(args.ref ? { ref: args.ref } : {}) });
				return Array.isArray(list) ? list.map((p) => pick(p, PIPELINE_KEYS)) : list;
			}),
	);
}
