// The source manifest of the work credentials folder (work-facts.json): which
// read-only sources the reply assistant may look facts up in, and the names
// of the variables that hold their secrets. Nothing of a source is known to
// the code: every address, project and variable name comes from here, so
// another person declares their own. Secret values live in env files of the
// same folder (KEY=value lines) and are read at run time only.
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { WORK_FACTS_MANIFEST } from "./work-credentials-setting.ts";
import { type FolderGate, WorkFolderRefused, realWorkPath } from "./work-folder-access.ts";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** https, or http to loopback only (a local stand-in); no credentials in the URL. */
const baseUrl = z
	.string()
	.max(500)
	.refine((value) => {
		try {
			const url = new URL(value);
			if (url.username || url.password) return false;
			return url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname));
		} catch {
			return false;
		}
	}, "must be an https URL without credentials");
const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/, "must be an environment variable name");
const project = z.string().regex(/^[\w.-]+(\/[\w.-]+)+$/, "must be a project path such as group/project");

export const workFactsManifestSchema = z.object({
	version: z.literal(1),
	/** Env files of the folder holding the values (plain names); every *.env file of the folder when unset. */
	envFiles: z.array(z.string().regex(/^[\w-][\w.-]{0,127}$/)).max(20).optional(),
	gitlab: z
		.object({
			baseUrl,
			tokenEnv: envName,
			/** The only projects the tools reach. */
			projects: z.array(project).min(1).max(20),
		})
		.optional(),
	/**
	 * OneDash MCP servers (their admin variants too). With `tokenEnv`, tunelo
	 * proxies the server read-only with that token; without it, the analysis's
	 * claude reaches the server itself with its own sign-in (OAuth done once in
	 * Claude Code), limited to the fixed read list by name.
	 */
	onedash: z
		.array(
			z.object({
				name: z
					.string()
					.regex(/^[a-z0-9][a-z0-9-]{0,63}$/)
					.refine((n) => n !== "tunelo", "is tunelo's own MCP server name"),
				url: baseUrl,
				tokenEnv: envName.optional(),
			}),
		)
		.max(10)
		.optional(),
	/**
	 * The KPI portal: what the user calls it, the variables of its session
	 * cookies (each sent under its variable's name), and its one KPI search
	 * endpoint (POST): the address, the path, the `api` field its body echoes
	 * and the account whose KPI it lists. Without the address, path and
	 * account the portal is declared but not connected.
	 */
	myinet: z
		.object({
			label: z.string().min(1).max(64).optional(),
			cookieEnvs: z.array(envName).min(1).max(10),
			baseUrl: baseUrl.optional(),
			kpiSearchPath: z.string().regex(/^(\/[\w.-]+)+$/, "must be a path such as /api/x/search").refine((p) => !p.split("/").includes(".."), "must not climb").optional(),
			kpiApiName: z.string().regex(/^(\/[\w.-]+)+$/).max(200).optional(),
			account: z.string().email().max(200).optional(),
		})
		.optional(),
	/** Local clones of the GitLab projects (absolute paths). */
	localRepos: z.array(z.string().min(1).max(1024)).max(20).optional(),
});

export type WorkFactsManifest = z.infer<typeof workFactsManifestSchema>;

/** The manifest of `folder`; throws a message naming what is wrong (never a value of an env file). */
export async function readWorkFactsManifest(folder: string, gate: FolderGate): Promise<WorkFactsManifest> {
	let raw: unknown;
	try {
		raw = JSON.parse(await readFile(await realWorkPath(join(folder, WORK_FACTS_MANIFEST), gate), "utf8"));
	} catch (err) {
		if (err instanceof WorkFolderRefused) throw err;
		const missing = (err as NodeJS.ErrnoException).code === "ENOENT";
		throw new Error(missing ? `${WORK_FACTS_MANIFEST} is missing in the folder` : `${WORK_FACTS_MANIFEST} is not valid JSON`, { cause: err });
	}
	const parsed = workFactsManifestSchema.safeParse(raw);
	if (!parsed.success) {
		const first = parsed.error.issues[0];
		throw new Error(`${WORK_FACTS_MANIFEST}: ${first ? `${first.path.join(".") || "(root)"} ${first.message}` : "invalid"}`);
	}
	return parsed.data;
}

/** One `KEY=value` line of an env file (`export KEY=value`, quotes and comments allowed). */
function envLine(line: string): [string, string] | undefined {
	const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
	if (!m?.[1]) return undefined;
	let value = m[2] ?? "";
	const quote = value[0];
	if ((quote === '"' || quote === "'") && value.length >= 2 && value.endsWith(quote)) value = value.slice(1, -1);
	else value = value.replace(/\s+#.*$/, "");
	return [m[1], value];
}

/** The variables of the folder's env files but those of `skip` (later files win); `problems` says why a file could not be read. */
export async function readEnvFiles(folder: string, names: readonly string[] | undefined, gate: FolderGate, skip: ReadonlySet<string> = new Set()): Promise<{ values: Map<string, string>; problems: Map<string, string> }> {
	const values = new Map<string, string>();
	const problems = new Map<string, string>();
	let files: readonly string[];
	try {
		files = names ?? (await readdir(folder)).filter((f) => f.endsWith(".env")).sort();
	} catch {
		return { values, problems: new Map([["", "the folder cannot be read"]]) };
	}
	for (const file of files) {
		if (skip.has(file)) {
			problems.set(file, "cannot be read");
			continue;
		}
		let text: string;
		try {
			text = await readFile(await realWorkPath(join(folder, file), gate), "utf8");
		} catch (err) {
			problems.set(file, err instanceof WorkFolderRefused ? err.message : "cannot be read");
			continue;
		}
		for (const line of text.split(/\r?\n/)) {
			const pair = envLine(line);
			if (pair && pair[1] !== "") values.set(pair[0], pair[1]);
		}
	}
	return { values, problems };
}
