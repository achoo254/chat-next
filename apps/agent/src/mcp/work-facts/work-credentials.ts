// The work credentials of this machine, as one run of the reply assistant
// uses them: the folder set (work-credentials-setting.ts), its manifest
// (work-facts-manifest.ts) and the secret values it declares, read now and
// kept only in memory for the run. Only the declared values are remembered by
// redact() at once, so they never leave the service in a result, an error or
// a log. The folder's ordinary variables (an environment name, a user, a
// flag) are not remembered: redact() hides its values everywhere tunelo
// works. Each source is reported as usable or not, never a value.
//
// Nothing is read before tunelo may enter the folder, and no access is
// waited for without end (work-folder-access.ts). The service first checks
// the folder in a child process (work-credentials-status.ts), then loads
// only what that check found usable: it never goes near a clone or a file
// the check could not read.
//
// The machine has work credentials (HeartbeatRequest.work_credentials) when
// the folder is set, its manifest is valid and at least one source is usable:
// GitLab, a OneDash server or a local clone. The KPI portal never counts: its
// tool is not connected.
import { execFile } from "node:child_process";
import { isAbsolute, resolve } from "node:path";
import { rememberSecret } from "../redact.ts";
import { type WorkFactsManifest, readEnvFiles, readWorkFactsManifest } from "./work-facts-manifest.ts";
import { cloneRoot } from "./clone-folder.ts";
import { readWorkCredentialsFolder } from "./work-credentials-setting.ts";
import { type FolderGate, WorkFolderRefused, WorkFolderTimeout, assertWorkFolder, inTime, realWorkPath, savedFolderGate } from "./work-folder-access.ts";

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
/**
 * A declared value shorter than this is no credential and is refused: hiding
 * it everywhere would hide ordinary words (GitLab tokens, OneDash tokens and
 * session cookies are all far longer).
 */
export const MIN_CREDENTIAL_CHARS = 8;
const READ_TIMEOUT_MS = 8_000;
const GIT_TIMEOUT_MS = 5_000;

/** The `origin` remote of a clone; "" when it has none or git cannot tell. */
function originOf(dir: string): Promise<string> {
	return new Promise((done) => {
		execFile("git", ["-C", dir, "remote", "get-url", "origin"], { timeout: GIT_TIMEOUT_MS, killSignal: "SIGKILL", windowsHide: true }, (err, stdout) => done(err ? "" : String(stdout).trim()));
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

const ENV_FILE = "env file ";
const envFileSource = (file: string): string => (file === "" ? "env files" : `${ENV_FILE}${file}`);
const localRepoSource = (given: string): string => `local repo ${given}`;

/**
 * Reads the work credentials now. Never throws: a problem is reported in
 * `error` or a source's status. With the sources a check just reported
 * (`checked`), the clones it did not find usable and the env files it could
 * not read are left alone.
 */
export async function loadWorkCredentials(configDir: string, gate: FolderGate = savedFolderGate(configDir), checked?: readonly SourceStatus[]): Promise<WorkCredentials> {
	const folder = readWorkCredentialsFolder(configDir);
	const none = (error: string): WorkCredentials => ({ folder, sources: EMPTY, status: [], error, ready: false });
	if (folder === "") return none("no work credentials folder is set: run `tunelo work-credentials set <folder>`");
	let manifest: WorkFactsManifest;
	let env: Awaited<ReturnType<typeof readEnvFiles>>;
	try {
		assertWorkFolder(folder, gate);
		({ manifest, env } = await inTime(folder, READ_TIMEOUT_MS, () => readFolder(folder, gate, checked)));
	} catch (err) {
		if (err instanceof WorkFolderTimeout) return none(`the work credentials folder cannot be read: ${err.message}`);
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return none(`${folder} is not there`);
		return none(err instanceof Error ? err.message : String(err));
	}
	const status: SourceStatus[] = [...env.problems].map(([file, detail]) => ({ source: envFileSource(file), ok: false, detail }));
	const sources: WorkSources = { onedash: [], onedashDirect: [], localRepos: [] };
	const secret = (name: string): string | undefined => {
		const value = env.values.get(name);
		return value !== undefined && value.length >= MIN_CREDENTIAL_CHARS ? value : undefined;
	};
	const problem = (name: string): string =>
		env.values.has(name) ? `${name} is too short to be a credential (at least ${MIN_CREDENTIAL_CHARS} characters)` : `${name} is missing in the env files`;
	for (const name of declaredNames(manifest)) {
		const value = secret(name);
		if (value !== undefined) rememberSecret(value);
	}

	if (manifest.gitlab) {
		const token = secret(manifest.gitlab.tokenEnv);
		if (token) sources.gitlab = { baseUrl: manifest.gitlab.baseUrl.replace(/\/+$/, ""), token, projects: manifest.gitlab.projects };
		status.push({ source: "gitlab", ok: token !== undefined, detail: token ? `${manifest.gitlab.projects.length} project(s)` : problem(manifest.gitlab.tokenEnv) });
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
		status.push({ source: `onedash ${server.name}`, ok: token !== undefined, detail: token ? "token found" : problem(server.tokenEnv) });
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
		const detail = search ? "KPI search configured, cookies found (not counted for readiness)" : missing.length > 0 ? `${missing.map(problem).join(", ")}; not connected` : "baseUrl, kpiSearchPath or account missing; not connected";
		status.push({ source: `myinet ${label}`, ok: search !== undefined, detail });
	}
	const projects = manifest.gitlab?.projects ?? [];
	const usable = (given: string): boolean => !checked || checked.some((s) => s.ok && s.source === localRepoSource(given));
	const clones = await Promise.all(
		(manifest.localRepos ?? []).map(async (given) => ({ given, detail: usable(given) ? await localRepo(given, projects, gate) : "not usable when it was checked" })),
	);
	for (const { given, detail } of clones) {
		if (typeof detail !== "string") sources.localRepos.push(detail);
		status.push({ source: localRepoSource(given), ok: typeof detail !== "string", detail: typeof detail === "string" ? detail : `clone of ${detail.project}` });
	}
	const ready = sources.gitlab !== undefined || sources.onedash.length > 0 || sources.onedashDirect.length > 0 || sources.localRepos.length > 0;
	return { folder, sources, status, error: "", ready };
}

async function readFolder(folder: string, gate: FolderGate, checked: readonly SourceStatus[] = []): Promise<{ manifest: WorkFactsManifest; env: Awaited<ReturnType<typeof readEnvFiles>> }> {
	const dir = await realWorkPath(folder, gate);
	const manifest = await readWorkFactsManifest(dir, gate);
	const failed = new Set(checked.filter((s) => !s.ok).map((s) => s.source));
	const skip = new Set([...failed].filter((s) => s.startsWith(ENV_FILE)).map((s) => s.slice(ENV_FILE.length)));
	return { manifest, env: await readEnvFiles(dir, manifest.envFiles, gate, skip) };
}

/** The variables whose values are credentials: the only ones used, and hidden by redact(). */
function declaredNames(manifest: WorkFactsManifest): string[] {
	const servers = (manifest.onedash ?? []).flatMap((server) => (server.tokenEnv === undefined ? [] : [server.tokenEnv]));
	return [...(manifest.gitlab ? [manifest.gitlab.tokenEnv] : []), ...servers, ...(manifest.myinet?.cookieEnvs ?? [])];
}

/** The clone at `given` as a source, or why it is not one. */
async function localRepo(given: string, projects: readonly string[], gate: FolderGate): Promise<LocalRepoSource | string> {
	if (!isAbsolute(given)) return "not an absolute path";
	const dir = resolve(given);
	try {
		const root = await inTime(dir, READ_TIMEOUT_MS, () => cloneRoot(dir, gate));
		if (root === undefined) return "not a folder";
		const project = projectOfRemote(await originOf(root), projects);
		return project ? { dir, project } : "its origin remote is none of the GitLab projects";
	} catch (err) {
		return err instanceof WorkFolderRefused || err instanceof WorkFolderTimeout ? err.message : "not found";
	}
}
