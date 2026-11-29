// The work credentials folder and its sources: nothing is set by default,
// the manifest names every source, secrets come from the folder's env files
// and never show in a status, GitLab is read with GET only and only in the
// declared projects, OneDash tools need the fixed name list and are dropped
// when their server marks them not read-only, the KPI portal answers that it is not connected.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { runWorkCredentials } from "../../src/commands/work-credentials.ts";
import { ToolTable } from "../../src/mcp/groups.ts";
import { type FetchLike, GitlabReader, registerGitlabTools } from "../../src/mcp/work-facts/gitlab-read-tools.ts";
import { registerMyinetTools } from "../../src/mcp/work-facts/myinet-read-tools.ts";
import { ONEDASH_READ_TOOLS, OnedashReader, readOnlyOffered } from "../../src/mcp/work-facts/onedash-read-proxy.ts";
import { loadWorkCredentials, projectOfRemote } from "../../src/mcp/work-facts/work-credentials.ts";
import { readWorkCredentialsFolder, setWorkCredentialsFolder } from "../../src/mcp/work-facts/work-credentials-setting.ts";
import { type FakeMcpApp, startFakeMcpApp } from "../support/fake-mcp-app.ts";

// Stand-ins put together here, so no token-shaped text sits in the source.
const GITLAB_TOKEN = ["glpat", "SecretValueOfTheTest01"].join("-");
const DASH_TOKEN = "dash-SecretValueOfTheTest02";

function text(result: CallToolResult): string {
	return result.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n");
}

/** A config folder and a credentials folder holding `manifest` and one env file. */
function folders(manifest: unknown, env = `GITLAB_TOKEN=${GITLAB_TOKEN}\nexport DASH_TOKEN="${DASH_TOKEN}"\n# comment\n`): { config: string; creds: string } {
	const root = mkdtempSync(join(tmpdir(), "tunelo-workfacts-"));
	const config = join(root, "config");
	const creds = join(root, "creds");
	mkdirSync(config);
	mkdirSync(creds);
	writeFileSync(join(creds, "work-facts.json"), JSON.stringify(manifest));
	writeFileSync(join(creds, "work.env"), env);
	return { config, creds };
}

const MANIFEST = {
	version: 1,
	gitlab: { baseUrl: "https://gitlab.example.com", tokenEnv: "GITLAB_TOKEN", projects: ["acme/app", "acme/mail"] },
	onedash: [{ name: "dash-prod", url: "https://dash.example.com/mcp", tokenEnv: "DASH_TOKEN" }, { name: "dash-admin", url: "https://dash.example.com/mcp/admin", tokenEnv: "MISSING_TOKEN" }],
	myinet: { label: "the KPI site", cookieEnvs: ["sid"] },
};

describe("the work credentials folder", () => {
	test("is empty by default, and only an existing folder can be set", async () => {
		const { config, creds } = folders(MANIFEST);
		expect(readWorkCredentialsFolder(config)).toBe("");
		expect((await loadWorkCredentials(config)).ready).toBe(false);
		await expect(setWorkCredentialsFolder(config, join(creds, "nope"))).rejects.toThrow("is not a folder");
		expect(await setWorkCredentialsFolder(config, creds)).toBe(creds);
		expect(await setWorkCredentialsFolder(config, "")).toBe("");
	});

	test("reads each declared source from the env files and reports it without its value", async () => {
		const { config, creds } = folders(MANIFEST);
		await setWorkCredentialsFolder(config, creds);
		const loaded = await loadWorkCredentials(config);
		expect(loaded.ready).toBe(true);
		expect(loaded.sources.gitlab?.token).toBe(GITLAB_TOKEN);
		expect(loaded.sources.onedash.map((s) => s.name)).toEqual(["dash-prod"]);
		expect(loaded.status.map((s) => [s.source, s.ok])).toEqual([
			["gitlab", true],
			["onedash dash-prod", true],
			["onedash dash-admin", false],
			["myinet the KPI site", false],
		]);
		const printed: string[] = [];
		expect(await runWorkCredentials("check", undefined, config, (line) => printed.push(line))).toBe(0);
		const out = printed.join("\n");
		expect(out).toContain("MISSING_TOKEN is missing");
		expect(out).not.toContain(GITLAB_TOKEN);
		expect(out).not.toContain(DASH_TOKEN);
		expect(JSON.stringify(loaded.status)).not.toContain(GITLAB_TOKEN);
	});

	test("takes a OneDash server without a token as reached with Claude's own sign-in, and counts it", async () => {
		const { config, creds } = folders({ version: 1, onedash: [{ name: "dash-prod", url: "https://dash.example.com/mcp" }] }, "OTHER=1\n");
		await setWorkCredentialsFolder(config, creds);
		const loaded = await loadWorkCredentials(config);
		expect(loaded.ready).toBe(true);
		expect(loaded.sources.onedash).toEqual([]);
		expect(loaded.sources.onedashDirect).toEqual([{ name: "dash-prod", url: "https://dash.example.com/mcp" }]);
		expect(loaded.status).toEqual([{ source: "onedash dash-prod", ok: true, detail: "dùng đăng nhập của Claude" }]);
		const named = folders({ version: 1, onedash: [{ name: "tunelo", url: "https://dash.example.com/mcp" }] });
		await setWorkCredentialsFolder(named.config, named.creds);
		expect((await loadWorkCredentials(named.config)).error).toContain("tunelo's own MCP server name");
	});

	test("is not ready without a usable source, or with a manifest that is wrong", async () => {
		const missing = folders(MANIFEST, "OTHER=1\n");
		await setWorkCredentialsFolder(missing.config, missing.creds);
		expect((await loadWorkCredentials(missing.config)).ready).toBe(false);
		const bad = folders({ version: 1, gitlab: { baseUrl: "http://gitlab.example.com", tokenEnv: "GITLAB_TOKEN", projects: ["acme/app"] } });
		await setWorkCredentialsFolder(bad.config, bad.creds);
		const loaded = await loadWorkCredentials(bad.config);
		expect(loaded.ready).toBe(false);
		expect(loaded.error).toContain("gitlab.baseUrl");
	});

	test("matches a clone's remote to a declared project", () => {
		const projects = ["acme/app"];
		expect(projectOfRemote("git@gitlab.example.com:acme/app.git", projects)).toBe("acme/app");
		expect(projectOfRemote("https://gitlab.example.com/acme/app", projects)).toBe("acme/app");
		expect(projectOfRemote("https://gitlab.example.com/acme/app-fork.git", projects)).toBeUndefined();
	});
});

describe("the GitLab tools", () => {
	const calls: { url: string; method: string; token: string | undefined }[] = [];
	const fetcher: FetchLike = async (url, init) => {
		calls.push({ url, method: init.method, token: init.headers["PRIVATE-TOKEN"] });
		return new Response(JSON.stringify({ iid: 12, title: "Fix login", state: "merged", web_url: "https://gitlab.example.com/acme/app/-/merge_requests/12", secret_field: "x" }), { status: 200 });
	};
	const table = new ToolTable();
	registerGitlabTools(table, new GitlabReader({ baseUrl: "https://gitlab.example.com", token: GITLAB_TOKEN, projects: ["acme/app"] }, fetcher), ["acme/app"]);

	test("read with GET only, in a declared project, with the fields of a reply", async () => {
		const result = await table.call("gitlab_get_mr", { project: "acme/app", iid: 12 });
		expect(result.isError).toBeUndefined();
		expect(JSON.parse(text(result))).toEqual({ iid: 12, title: "Fix login", state: "merged", web_url: "https://gitlab.example.com/acme/app/-/merge_requests/12" });
		await table.call("gitlab_pipelines", { project: "acme/app" });
		await table.call("gitlab_search", { project: "acme/app", scope: "issues", query: "login" });
		expect(calls.map((c) => c.method)).toEqual(["GET", "GET", "GET"]);
		expect(calls[0]?.url).toBe("https://gitlab.example.com/api/v4/projects/acme%2Fapp/merge_requests/12");
		expect(calls.every((c) => c.token === GITLAB_TOKEN)).toBe(true);
	});

	test("refuse a project the manifest does not declare, without a request", async () => {
		calls.length = 0;
		const result = await table.call("gitlab_get_issue", { project: "acme/other", iid: 1 });
		expect(result.isError).toBe(true);
		expect(text(result)).toContain("not one of the projects");
		expect(calls).toEqual([]);
	});
});

describe("the OneDash proxy", () => {
	let app: FakeMcpApp;
	beforeAll(async () => {
		app = await startFakeMcpApp();
		app.accepted.add(DASH_TOKEN);
	});
	afterAll(() => app.close());

	test("offers a tool only when its name is listed and its server does not mark it as a write", () => {
		expect(readOnlyOffered({ name: "list_hosts", annotations: { readOnlyHint: true } })).toBe(true);
		expect(readOnlyOffered({ name: "list_hosts" })).toBe(true);
		expect(readOnlyOffered({ name: "list_hosts", annotations: { destructiveHint: true } })).toBe(false);
		expect(readOnlyOffered({ name: "list_hosts", annotations: { readOnlyHint: false } })).toBe(false);
		expect(readOnlyOffered({ name: "delete_project", annotations: { readOnlyHint: true } })).toBe(false);
		for (const name of ONEDASH_READ_TOOLS) expect(name).toMatch(/^(admin_)?(list|get|find|search)_/);
	});

	test("drops a server's tools that are not on the list, and refuses to call them", async () => {
		const reader = new OnedashReader([{ name: "dash-test", url: app.url, token: DASH_TOKEN }]);
		try {
			// The stand-in marks list_chats read-only, but the list does not name it.
			expect(await reader.tools("dash-test")).toEqual([]);
			const result = await reader.call("dash-test", "list_chats", {});
			expect(result.isError).toBe(true);
			expect(app.calls.some((c) => c.name === "list_chats")).toBe(false);
			expect(app.seen.every((bearer) => bearer === DASH_TOKEN)).toBe(true);
		} finally {
			await reader.close();
		}
	});
});

describe("the KPI portal tool", () => {
	test("answers that the portal is not connected", async () => {
		const table = new ToolTable();
		registerMyinetTools(table, "the KPI site");
		const result = await table.call("myinet_kpi", undefined);
		expect(result.isError).toBe(true);
		expect(text(result)).toContain("chưa nối the KPI site");
	});
});
