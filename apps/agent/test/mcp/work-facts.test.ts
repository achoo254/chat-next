// The work credentials folder and its sources: nothing is set by default,
// the manifest names every source, secrets come from the folder's env files
// and never show in a status, GitLab is read with GET only and only in the
// declared projects, OneDash tools need the fixed name list and are dropped
// when their server marks them not read-only, the KPI portal answers that it is not connected.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { forgetSecrets, redact } from "../../src/mcp/redact.ts";
import { isSecretProjectPath } from "../../src/mcp/work-facts/secret-file-names.ts";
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

	test("hides the declared credentials only: an ordinary value of the folder changes nothing anywhere", async () => {
		forgetSecrets();
		const SID = "sid-SecretValueOfTheTest03";
		const { config, creds } = folders(MANIFEST, `APP_ENV=dev\nDB_USER=root\nFLAG=true\nOTHER_TOKEN=undeclared-value-0004\nGITLAB_TOKEN=${GITLAB_TOKEN}\nDASH_TOKEN=${DASH_TOKEN}\nsid=${SID}\n`);
		await setWorkCredentialsFolder(config, creds);
		await loadWorkCredentials(config);
		const ordinary = "run as root in dev: true (undeclared-value-0004)";
		expect(redact(ordinary)).toBe(ordinary);
		expect(redact(`a ${GITLAB_TOKEN} b ${DASH_TOKEN} c ${SID} d`)).toBe("a [hidden] b [hidden] c [hidden] d");
	});

	test("refuses a declared value too short to be a credential, without showing or hiding it", async () => {
		forgetSecrets();
		const { config, creds } = folders(MANIFEST, "GITLAB_TOKEN=devel01\nDASH_TOKEN=root\nsid=true\n");
		await setWorkCredentialsFolder(config, creds);
		const loaded = await loadWorkCredentials(config);
		expect(loaded.ready).toBe(false);
		expect(loaded.sources.gitlab).toBeUndefined();
		expect(loaded.sources.onedash).toEqual([]);
		expect(loaded.status.find((s) => s.source === "gitlab")?.detail).toBe("GITLAB_TOKEN is too short to be a credential (at least 8 characters)");
		expect(JSON.stringify(loaded.status)).not.toContain("devel01");
		expect(redact("devel01 root true")).toBe("devel01 root true");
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

describe("the GitLab tools and secrets", () => {
	const servers: http.Server[] = [];
	afterEach(() => {
		for (const server of servers.splice(0)) server.close();
	});
	async function serve(handler: http.RequestListener): Promise<string> {
		const server = http.createServer(handler);
		servers.push(server);
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	}
	const tableAt = (baseUrl: string, fetcher?: FetchLike): ToolTable => {
		const tools = new ToolTable();
		registerGitlabTools(tools, new GitlabReader({ baseUrl, token: GITLAB_TOKEN, projects: ["acme/app"] }, fetcher), ["acme/app"]);
		return tools;
	};

	test.each([301, 302, 303, 307, 308])("a %i redirect is refused, and its target gets no request", async (status) => {
		const reached: http.IncomingHttpHeaders[] = [];
		const target = await serve((req, res) => {
			reached.push(req.headers);
			res.end("{}");
		});
		const gitlab = await serve((_req, res) => res.writeHead(status, { location: `${target}/steal` }).end());
		const result = await tableAt(gitlab).call("gitlab_get_mr", { project: "acme/app", iid: 12 });
		expect(result.isError).toBe(true);
		expect(text(result)).toContain("redirect");
		expect(reached).toEqual([]);
	});

	test.each([".env", "config/.env.production", ".npmrc", "certs/server.key", ".ssh/config", "config/credentials.yml", "deploy/secrets.prod.yaml", "modules/user/credentials/seed.json", "secrets/token"])("never asks for %s", async (path) => {
		const asked: string[] = [];
		const result = await tableAt("https://gitlab.example.com", async (url) => {
			asked.push(url);
			return new Response("x");
		}).call("gitlab_get_file", { project: "acme/app", path });
		expect(result.isError).toBe(true);
		expect(text(result)).toContain("secret file");
		expect(asked).toEqual([]);
	});

	test("drop every code search hit in a secret file, or without a file name; a merge request comes without its changes", async () => {
		const hits = [
			{ path: "src/a.ts", filename: "src/a.ts", data: "kept" },
			{ path: "deploy/.env.production", filename: "deploy/.env.production", data: "hidden1" },
			{ path: "src/b.ts", filename: "keys/id_rsa", data: "hidden2" },
			{ path: "modules/user/credentials/service/login.ts", filename: "modules/user/credentials/service/login.ts", data: "shown" },
			{ path: "modules/user/credentials/fixtures.json", filename: "modules/user/credentials/fixtures.json", data: "hidden4" },
			{ path: "deploy/credentials.production.json", filename: "deploy/credentials.production.json", data: "hidden5" },
			{ data: "hidden3" },
		];
		const blobs = await tableAt("https://gitlab.example.com", async () => Response.json(hits)).call("gitlab_search", { project: "acme/app", scope: "blobs", query: "xy" });
		expect(text(blobs)).toContain("kept");
		expect(text(blobs)).toContain("shown");
		const source = await tableAt("https://gitlab.example.com", async () => new Response("export class Login {}")).call("gitlab_get_file", { project: "acme/app", path: "modules/user/credentials/service/login.ts" });
		expect(text(source)).toContain("class Login");
		expect(text(blobs)).not.toContain("hidden");
		const mr = await tableAt("https://gitlab.example.com", async () => Response.json({ iid: 1, title: "t", changes: [{ diff: "+SECRET=1" }], diffs: ["+SECRET=1"] })).call("gitlab_get_mr", { project: "acme/app", iid: 1 });
		expect(text(mr)).not.toContain("SECRET");
	});
});

describe("secret files by name", () => {
	test.each([
		".env", ".env.local", "app/.env.production", "prod.env", ".npmrc", ".netrc", ".pypirc", "tls/server.pem", "a.key", "a.p12", "a.pfx",
		"id_rsa", "keys/id_ed25519", "id_ecdsa.bak", "credentials", ".aws/credentials", "credentials.json", "config/credentials.yml", "secrets.yaml",
		"app.secrets.toml", "client_secret.json", "config/secrets/db", "Config\\.ENV",
		// With a suffix, of an environment or a copy.
		"secrets.prod.yaml", "credentials.production.json", "secrets-staging.yml", "credentials_dev.toml", "Secrets.Prod.YAML", "credentials.json.bak", "secrets.prod", "clientsecrets.csv",
		// In a folder of them: data, files without an extension, scripts, notes.
		"modules/credentials/seed.json", "modules/Credentials/db.yaml", "secrets/token", "secrets/prod/api.txt", "credentials/README.md", "credentials/load.sh", "secrets-prod/db.yml", "credentials/.ts",
		// Stores and keys at any depth, whatever the file, also below such a folder.
		"a/.ssh/x.ts", "a/.aws/x.ts", "x/.docker/y.js", "secrets/.ssh/a.ts", "credentials/tls.key", "credentials/.env", "src/.secrets/a.ts", "credentials/", "credentials/credentials",
	])("%s is secret", (path) => expect(isSecretProjectPath(path)).toBe(true));

	test.each([".env.example", ".env.sample", "app/.env.template", "src/secrets.ts", "src/credentials.go",
		"modules/user/credentials/service/login.service.ts", "modules/user/credentials/index.js", "src/Secrets/Store.php", "pkg/credentials/aws/provider.go", "web/credentials/form.vue", "src/secrets/rotate.py", "secrets-manager/client.ts",
		"docs/secret-rotation.md", "web/credentials-form.css", "id_rsa.pub", "src/environment.ts", "docs/keys.md"])("%s is not", (path) =>
		expect(isSecretProjectPath(path)).toBe(false),
	);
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
