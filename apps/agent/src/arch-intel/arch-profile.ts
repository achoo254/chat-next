/**
 * What the owner works with, as Jev is told it: the names of the direct
 * dependencies in go.mod and package.json under the folders AI may use on this
 * machine (the chat access settings' `folders`, minus `blockedFolders` and
 * sensitive paths), plus the owner's keywords from Chat. Only names leave the
 * machine: never a path, a version, a file's content, or a dependency that
 * points at the owner's own code (workspace, file, link or git references, and
 * Go modules under the folder's own module path's owner). Built at most once a
 * day.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";

export const PROFILE_TTL_MS = 24 * 60 * 60_000;
/** Most dependency names kept. */
export const PROFILE_MAX_NAMES = 80;
/** How deep under an allowed folder manifests are looked for (0 = the folder itself). */
const MAX_DEPTH = 2;
const MAX_DIRS = 400;
const MAX_MANIFEST_BYTES = 512 * 1024;
const SKIP_DIRS = new Set(["node_modules", "vendor", "dist", "build", "out", "coverage", "target", "gen", "testdata", "fixtures"]);
const MANIFESTS = ["go.mod", "package.json"];

export interface ArchProfileDeps {
	/** The folders AI may use on the machine. */
	folders: () => readonly string[];
	/** Folders no AI may enter, even inside an allowed one. */
	blockedFolders: () => readonly string[];
	isSensitive: (path: string) => boolean;
	now?: () => number;
	log?: (line: string) => void;
}

/** A dependency spec that points at the owner's own code rather than a published package. */
function isLocalSpec(spec: unknown): boolean {
	if (typeof spec !== "string") return true;
	return /^(workspace:|file:|link:|portal:|git\+|git:|github:|https?:|ssh:)/.test(spec) || (spec.includes("/") && !spec.startsWith("npm:"));
}

/** The direct dependency names of a package.json (dependencies, devDependencies, peerDependencies); published packages only. */
export function packageNames(json: string): string[] {
	let raw: unknown;
	try {
		raw = JSON.parse(json) as unknown;
	} catch {
		return [];
	}
	if (typeof raw !== "object" || raw === null) return [];
	const own = (raw as Record<string, unknown>).name;
	const ownScope = typeof own === "string" && own.startsWith("@") ? own.split("/")[0] : undefined;
	const out: string[] = [];
	for (const field of ["dependencies", "devDependencies", "peerDependencies"]) {
		const deps = (raw as Record<string, unknown>)[field];
		if (typeof deps !== "object" || deps === null) continue;
		for (const [name, spec] of Object.entries(deps as Record<string, unknown>)) {
			if (isLocalSpec(spec)) continue;
			// Type stubs say nothing a package's own name does not; the owner's own scope names the owner.
			if (name.startsWith("@types/") || (ownScope !== undefined && name.startsWith(`${ownScope}/`))) continue;
			if (/^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i.test(name)) out.push(name);
		}
	}
	return out;
}

/** A Go module path as a short name: no host, no /vN suffix (github.com/jackc/pgx/v5 → jackc/pgx, golang.org/x/sync → x/sync). */
export function goName(path: string): string {
	const parts = path.split("/").filter((p) => p !== "");
	if (parts.length > 1 && parts[0]?.includes(".")) parts.shift();
	if (parts.length > 1 && /^v\d+$/.test(parts.at(-1) ?? "")) parts.pop();
	return parts.join("/");
}

/** The direct requirements of a go.mod (not `// indirect`), without modules under the folder's own module path's owner. */
export function goModNames(text: string): string[] {
	const lines = text.split(/\r?\n/);
	const module = /^\s*module\s+(\S+)/m.exec(text)?.[1] ?? "";
	const ownPrefix = module.split("/").slice(0, 2).join("/");
	const out: string[] = [];
	let inBlock = false;
	for (const line of lines) {
		const trimmed = line.trim();
		if (/^require\s*\($/.test(trimmed)) {
			inBlock = true;
			continue;
		}
		if (inBlock && trimmed === ")") {
			inBlock = false;
			continue;
		}
		const req = inBlock ? trimmed : /^require\s+(.+)$/.exec(trimmed)?.[1];
		if (req === undefined || req === "" || req.startsWith("//")) continue;
		if (/\/\/\s*indirect\b/.test(req)) continue;
		const path = req.split(/\s+/)[0] ?? "";
		if (!/^[a-z0-9][\w.~-]*(\/[\w.~-]+)+$/i.test(path)) continue;
		if (ownPrefix.includes("/") && (path === ownPrefix || path.startsWith(`${ownPrefix}/`))) continue;
		out.push(goName(path));
	}
	return out;
}

function within(path: string, folder: string): boolean {
	const p = resolve(path);
	const f = resolve(folder);
	return p === f || p.startsWith(f.endsWith(sep) ? f : `${f}${sep}`);
}

export class ArchProfile {
	private cached: { at: number; names: string[] } | undefined;
	private readonly now: () => number;

	constructor(private readonly deps: ArchProfileDeps) {
		this.now = deps.now ?? Date.now;
	}

	/** The interest names: dependency names (a day old at most) and then the owner's keywords, once each. */
	names(keywords: readonly string[]): string[] {
		if (!this.cached || this.now() - this.cached.at >= PROFILE_TTL_MS) this.cached = { at: this.now(), names: this.scan() };
		return [...new Set([...keywords.map((k) => k.trim()).filter((k) => k !== ""), ...this.cached.names])];
	}

	/** Dependency names only, from the folders as they are now (most common first). */
	scan(): string[] {
		const blocked = this.deps.blockedFolders();
		const allowed = (dir: string) => !blocked.some((b) => within(dir, b)) && !this.deps.isSensitive(dir);
		const counts = new Map<string, number>();
		let dirs = 0;
		const visit = (dir: string, depth: number) => {
			if (dirs >= MAX_DIRS || !allowed(dir)) return;
			dirs++;
			let entries;
			try {
				entries = readdirSync(dir, { withFileTypes: true });
			} catch {
				return;
			}
			for (const e of entries) {
				if (e.isFile() && MANIFESTS.includes(e.name)) {
					for (const name of this.read(join(dir, e.name))) counts.set(name, (counts.get(name) ?? 0) + 1);
				}
			}
			if (depth >= MAX_DEPTH) return;
			for (const e of entries) {
				if (e.isDirectory() && !e.name.startsWith(".") && !SKIP_DIRS.has(e.name)) visit(join(dir, e.name), depth + 1);
			}
		};
		for (const folder of this.deps.folders()) visit(resolve(folder), 0);
		return [...counts.entries()]
			.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
			.map(([name]) => name)
			.slice(0, PROFILE_MAX_NAMES);
	}

	private read(file: string): string[] {
		if (this.deps.isSensitive(file)) return [];
		try {
			if (statSync(file).size > MAX_MANIFEST_BYTES) return [];
			const text = readFileSync(file, "utf8");
			return basename(file) === "go.mod" ? goModNames(text) : packageNames(text);
		} catch (err) {
			this.deps.log?.(`architecture: a manifest could not be read (${(err as NodeJS.ErrnoException).code ?? "error"})`);
			return [];
		}
	}
}

/** Whether a text names one of the interest names (whole words, case-insensitive; a scoped or pathed name also by its last part). */
export function mentionsInterest(text: string, names: readonly string[]): boolean {
	const lower = text.toLowerCase();
	return names.some((n) => {
		const last = n.toLowerCase().split("/").at(-1) ?? "";
		const term = last.length >= 3 ? last : n.toLowerCase();
		if (term.length < 3) return false;
		const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		return new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}($|[^\\p{L}\\p{N}])`, "u").test(lower);
	});
}
