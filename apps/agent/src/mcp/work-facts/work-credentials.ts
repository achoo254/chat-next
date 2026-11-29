// The work credentials of this machine, as one run of the reply assistant
// uses them: the folder set (work-credentials-setting.ts), its manifest
// (work-facts-manifest.ts) and the secret values its env files hold, read
// now and kept only in memory for the run. Every value read is remembered
// by redact() at once, so it never leaves the service in a result, an error
// or a log. `checkWorkCredentials` reports each source as usable or not,
// never a value.
//
// The machine has work credentials (HeartbeatRequest.work_credentials) when
// the folder is set, its manifest is valid and at least one source is usable:
// GitLab, a OneDash server or a local clone. The KPI portal never counts: its
// tool is not connected.
import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { rememberSecret } from "../redact.ts";
import { type WorkFactsManifest, readEnvFiles, readWorkFactsManifest } from "./work-facts-manifest.ts";
import { readWorkCredentialsFolder } from "./work-credentials-setting.ts";

export interface GitlabSource {
	baseUrl: string;
	token: string;
	projects: readonly string[];
}

export interface OnedashSource {
	name: string;
	url: string;
	token: string;
}

export interface MyinetSearch {
	baseUrl: string;
	path: string;
	/** The `api` field of the body, when the portal wants one. */
	apiName?: string;
	account: string;
	/** The Cookie header value. */
	cookie: string;
}

export interface OnedashDirectSource {
	name: string;
	url: string;
}

export interface LocalRepoSource {
	dir: string;
	/** The GitLab project its remote points to. */
	project: string;
}

/** The usable sources of one run. */
export interface WorkSources {
	gitlab?: GitlabSource;
	onedash: OnedashSource[];
	/** OneDash servers the analysis's claude reaches itself, with its own sign-in (no token here). */
	onedashDirect: OnedashDirectSource[];
	/** Declared (the portal's label); `search` set when its KPI search endpoint is configured with every cookie. */
	myinet?: { label: string; search?: MyinetSearch };
	localRepos: LocalRepoSource[];
}

/** One source as `check` reports it. */
export interface SourceStatus {
	source: string;
	ok: boolean;
	detail: string;
}

export interface WorkCredentials {
	folder: string;
	sources: WorkSources;
	status: SourceStatus[];
	/** The manifest or folder problem that keeps every source out; "" when there is none. */
	error: string;
	/** Usable for the reply assistant (see the module comment). */
	ready: boolean;
}

const EMPTY: WorkSources = { onedash: [], onedashDirect: [], localRepos: [] };
const DEFAULT_PORTAL_LABEL = "KPI portal";

/** The `origin` remote of a clone; "" when it has none or git cannot tell. */
function originOf(dir: string): Promise<string> {
	return new Promise((done) => {
		execFile("git", ["-C", dir, "remote", "get-url", "origin"], { timeout: 5_000, windowsHide: true }, (err, stdout) => done(err ? "" : String(stdout).trim()));
	});
}

/** The declared project a remote URL points to (https or ssh form, with or without .git). */
export function projectOfRemote(remote: string, projects: readonly string[]): string | undefined {
	const path = remote
		.replace(/\.git\/?$/, "")
		.replace(/^[a-z+]+:\/\/[^/]+\//i, "")
		.replace(/^[^@/]+@[^:/]+:/, "")
		.toLowerCase();
	return projects.find((p) => path === p.toLowerCase());
}

/** Reads the work credentials now. Never throws: a problem is reported in `error` or a source's status. */
export async function loadWorkCredentials(configDir: string): Promise<WorkCredentials> {
	const folder = readWorkCredentialsFolder(configDir);
	const none = (error: string): WorkCredentials => ({ folder, sources: EMPTY, status: [], error, ready: false });
	if (folder === "") return none("no work credentials folder is set: run `tunelo work-credentials set <folder>`");
	let manifest: WorkFactsManifest;
	try {
		manifest = readWorkFactsManifest(folder);
	} catch (err) {
		return none(err instanceof Error ? err.message : String(err));
	}
	const env = readEnvFiles(folder, manifest.envFiles);
	for (const value of env.values.values()) rememberSecret(value);
	const status: SourceStatus[] = env.problems.map((detail) => ({ source: "env files", ok: false, detail }));
	const sources: WorkSources = { onedash: [], onedashDirect: [], localRepos: [] };
	const secret = (name: string): string | undefined => env.values.get(name);

	if (manifest.gitlab) {
		const token = secret(manifest.gitlab.tokenEnv);
		if (token) sources.gitlab = { baseUrl: manifest.gitlab.baseUrl.replace(/\/+$/, ""), token, projects: manifest.gitlab.projects };
		status.push({ source: "gitlab", ok: token !== undefined, detail: token ? `${manifest.gitlab.projects.length} project(s)` : `${manifest.gitlab.tokenEnv} is missing in the env files` });
	}
	for (const server of manifest.onedash ?? []) {
		if (server.tokenEnv === undefined) {
			// Usable as declared: Claude's own sign-in is not checked here (no network).
			sources.onedashDirect.push({ name: server.name, url: server.url });
			status.push({ source: `onedash ${server.name}`, ok: true, detail: "dùng đăng nhập của Claude" });
			continue;
		}
		const token = secret(server.tokenEnv);
		if (token) sources.onedash.push({ name: server.name, url: server.url, token });
		status.push({ source: `onedash ${server.name}`, ok: token !== undefined, detail: token ? "token found" : `${server.tokenEnv} is missing in the env files` });
	}
	if (manifest.myinet) {
		const m = manifest.myinet;
		const label = m.label ?? DEFAULT_PORTAL_LABEL;
		const missing = m.cookieEnvs.filter((name) => secret(name) === undefined);
		const endpoint = m.baseUrl !== undefined && m.kpiSearchPath !== undefined && m.account !== undefined;
		const cookie = m.cookieEnvs.map((name) => `${name}=${secret(name) ?? ""}`).join("; ");
		const search: MyinetSearch | undefined =
			endpoint && missing.length === 0 && m.baseUrl && m.kpiSearchPath && m.account
				? { baseUrl: m.baseUrl.replace(/\/+$/, ""), path: m.kpiSearchPath, account: m.account, cookie, ...(m.kpiApiName ? { apiName: m.kpiApiName } : {}) }
				: undefined;
		sources.myinet = { label, ...(search ? { search } : {}) };
		// Never counted for the work credentials flag (ready): the portal's session expires on its own.
		const detail = search ? "KPI search configured, cookies found (not counted for readiness)" : missing.length > 0 ? `${missing.join(", ")} missing; not connected` : "baseUrl, kpiSearchPath or account missing; not connected";
		status.push({ source: `myinet ${label}`, ok: search !== undefined, detail });
	}
	const projects = manifest.gitlab?.projects ?? [];
	for (const given of manifest.localRepos ?? []) {
		const detail = await localRepoProblem(given, projects);
		if (typeof detail !== "string") sources.localRepos.push(detail);
		status.push({ source: `local repo ${given}`, ok: typeof detail !== "string", detail: typeof detail === "string" ? detail : `clone of ${detail.project}` });
	}
	const ready = sources.gitlab !== undefined || sources.onedash.length > 0 || sources.onedashDirect.length > 0 || sources.localRepos.length > 0;
	return { folder, sources, status, error: "", ready };
}

/** The clone at `given` as a source, or why it is not one. */
async function localRepoProblem(given: string, projects: readonly string[]): Promise<LocalRepoSource | string> {
	if (!isAbsolute(given)) return "not an absolute path";
	const dir = resolve(given);
	try {
		if (!statSync(dir).isDirectory()) return "not a folder";
	} catch {
		return "not found";
	}
	const project = projectOfRemote(await originOf(dir), projects);
	return project ? { dir, project } : "its origin remote is none of the GitLab projects";
}
