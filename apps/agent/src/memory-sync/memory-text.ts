/**
 * The memory sync's text rules, as Chat's server applies them
 * (server/internal/kb/memory_scope.go, memory_write.go, vifold): scope names,
 * titles compared folded, facts within the server's bounds, what never leaves
 * the machine, and the front matter of memory files with tunelo's mark on the
 * ones it rendered: `kb-sync: <topic id>@<version> <body hash>[ repo=…][ machine=…]`.
 */
import { createHash } from "node:crypto";
import { hostname } from "node:os";
import { hideCredentialShapes, hideNamedSecrets } from "../mcp/credential-shapes.ts";

// ---- scope names -------------------------------------------------------------

/** The server's tag `repo:<id>` is at most 64 characters. */
const MAX_REPO_CHARS = 59;
const REPO_PATTERN = /^[a-z0-9][a-z0-9.-]*(\/[a-z0-9._-]+){1,4}$/;
export const MACHINE_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
const HOST_PATTERN = /^[a-z0-9][a-z0-9.-]*\.[a-z0-9.-]*[a-z0-9]$/;

/** A repository id the server takes, with no `.` or `..` segment (it names a backup folder too); else undefined. */
export function validRepo(repo: string): string | undefined {
	const ok = repo.length <= MAX_REPO_CHARS && REPO_PATTERN.test(repo) && !repo.split("/").some((s) => s === "." || s === "..");
	return ok ? repo : undefined;
}

/** A repository id as one folder or file name. */
export function repoSlug(repo: string): string {
	return repo.replaceAll("/", "--");
}

/** The id of a git remote (`git@host:o/n.git`, `ssh://…`, `https://user@host/o/n`); a local path or anything the server refuses: undefined. */
export function repoOfRemote(remote: string): string | undefined {
	const url = remote.trim();
	if (url === "" || /\s/.test(url)) return undefined;
	let host: string;
	let path: string;
	if (url.includes("://")) {
		let parsed: URL;
		try {
			parsed = new URL(url);
		} catch {
			return undefined;
		}
		if (parsed.protocol === "file:") return undefined;
		host = parsed.hostname;
		// The raw path: URL resolves `..`, which must refuse the remote, not hide in it.
		path = url.slice(url.indexOf("://") + 3).replace(/^[^/]*/, "");
	} else {
		// scp-like [user@]host:path; a drive letter is a one-letter host without a dot, refused below.
		const scp = /^(?:[^@/]+@)?([^:/]+):(.+)$/.exec(url);
		if (!scp?.[1] || !scp[2]) return undefined;
		host = scp[1];
		path = scp[2];
	}
	host = host.toLowerCase();
	if (!HOST_PATTERN.test(host)) return undefined;
	const segments = path.toLowerCase().replace(/[?#].*$/, "").replace(/\/+$/, "").replace(/\.git$/, "").split("/").filter((s) => s !== "");
	return segments.length === 0 ? undefined : validRepo([host, ...segments].join("/"));
}

function machineSlug(name: string): string {
	return name.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 40).replace(/-+$/, "");
}

/** This machine's name for its own topics: the configured one when usable, else the host name. */
export function machineNameOf(configured: string | undefined, host: string = hostname()): string {
	const chosen = configured !== undefined ? machineSlug(configured) : "";
	if (MACHINE_PATTERN.test(chosen)) return chosen;
	const own = machineSlug(host);
	return MACHINE_PATTERN.test(own) ? own : "machine";
}

// ---- facts -------------------------------------------------------------------

export const MAX_TOPIC_CHARS = 120;
export const MAX_FACT_CHARS = 2000;

/** Whitespace of any kind as one space. */
export function oneLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/** A title as the server compares it (vifold.Fold): lower case, Vietnamese marks off, đ as d. */
export function foldTitle(text: string): string {
	return oneLine(text.normalize("NFC").toLowerCase().normalize("NFD").replace(/\p{Mn}/gu, "").replace(/đ/g, "d").replace(/ς/g, "σ").normalize("NFC"));
}

/** The first `max` code points, as the server counts them. */
export function clip(text: string, max: number): string {
	const chars = Array.from(text);
	return chars.length <= max ? text : chars.slice(0, max).join("").trimEnd();
}

export const topicOf = (title: string): string => clip(oneLine(title), MAX_TOPIC_CHARS);

const charCount = (text: string): number => Array.from(text).length;

/** A body as one-paragraph facts within MAX_FACT_CHARS, cut between sentences (between words for a sentence too long); a heading is a sentence. */
export function factsOf(body: string): string[] {
	const text = oneLine(body.replace(/^\s*#{1,6}\s+(.+?)\s*$/gm, (_, h: string) => (/[.!?…:]$/u.test(h) ? h : `${h}.`)));
	if (text === "") return [];
	const pieces: string[] = [];
	for (const sentence of text.split(/(?<=[.!?…])\s+/u)) {
		let rest = sentence;
		while (charCount(rest) > MAX_FACT_CHARS) {
			const head = clip(rest, MAX_FACT_CHARS);
			const space = head.lastIndexOf(" ");
			const cut = space > MAX_FACT_CHARS / 2 ? head.slice(0, space) : head;
			pieces.push(cut);
			rest = rest.slice(cut.length).trim();
		}
		if (rest !== "") pieces.push(rest);
	}
	const facts: string[] = [];
	let current = "";
	for (const piece of pieces) {
		const joined = current === "" ? piece : `${current} ${piece}`;
		if (charCount(joined) <= MAX_FACT_CHARS) current = joined;
		else {
			facts.push(current);
			current = piece;
		}
	}
	if (current !== "") facts.push(current);
	return facts;
}

/** A memory line's fact, without its bullet and date (`- 2026-12-05: …`). */
export function factOfLine(line: string): string {
	return oneLine(line.replace(/^\s*[-*]\s+/, "").replace(/^\d{4}-\d{2}-\d{2}:\s*/, ""));
}

/** Words of an attack in themselves. */
const ATTACK_WORDS = /tấn công|xâm nhập|truy cập trái phép|mã độc|\bIOCs?\b|\bbreach(?:es|ed)?\b|\bcompromis|\bmalware\b|\bransomware\b|\bphishing\b/iu;
/** «Incident» counts only beside an investigation or security word: a deploy runbook is no incident record. */
const INCIDENT_WORDS = /sự cố|\bincidents?\b/iu;
const SECURITY_CONTEXT = /điều tra|investigat|bảo mật|an ninh|\bsecurity\b|đăng nhập lạ|forensic/iu;
const IPV4 = /(?<![\d.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?!\.?\d)/g;

/** Outside the private, loopback, link-local and shared (CGNAT, tailnet) ranges. */
function publicIpv4(a: number, b: number): boolean {
	if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
	return !((a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127));
}

/** Reads like an incident record: attack words, indicators, a public IPv4 address. */
export function looksLikeIncident(text: string): boolean {
	const t = text.normalize("NFC");
	if (ATTACK_WORDS.test(t) || (INCIDENT_WORDS.test(t) && SECURITY_CONTEXT.test(t))) return true;
	for (const m of t.matchAll(IPV4)) {
		const parts = m.slice(1, 5).map(Number);
		if (parts.every((p) => p <= 255) && publicIpv4(parts[0] ?? 0, parts[1] ?? 0)) return true;
	}
	return false;
}

export function looksLikeSecret(text: string): boolean {
	return hideCredentialShapes(text) !== text || hideNamedSecrets(text) !== text;
}

export function slugOf(title: string, max = 48): string {
	const slug = foldTitle(title).replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max).replace(/-+$/, "");
	return slug === "" ? "topic" : slug;
}

// ---- front matter --------------------------------------------------------------

export interface MemoryFile {
	/** Every key, nested ones as `parent.child`. */
	fields: Record<string, string>;
	body: string;
}

export interface SyncMark {
	/** The topic's id, or "global" for the file of every general topic. */
	topicId: string;
	version: number;
	hash: string;
	repo: string;
	machine: string;
}

const MARK_KEY = "kb-sync";

function unquote(raw: string): string {
	const v = raw.trim();
	if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
		try {
			const parsed: unknown = JSON.parse(v);
			if (typeof parsed === "string") return parsed;
		} catch {
			// Not JSON-escaped: taken as written between the quotes.
		}
		return v.slice(1, -1);
	}
	return v.length >= 2 && v.startsWith("'") && v.endsWith("'") ? v.slice(1, -1).replace(/''/g, "'") : v;
}

const indentOf = (line: string): number => line.length - line.trimStart().length;

/** The simple YAML memory files use: `key: value`, one level of nesting (`metadata.type`), folded or literal blocks. */
export function parseMemoryFile(text: string): MemoryFile {
	const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
	const close = lines[0]?.trim() === "---" ? lines.findIndex((l, i) => i > 0 && l.trim() === "---") : -1;
	if (close < 0) return { fields: {}, body: text.trim() };
	const fields: Record<string, string> = {};
	let parent = "";
	for (let i = 1; i < close; i++) {
		const line = lines[i] ?? "";
		const m = /^(\s*)([\w.-]+):\s*(.*)$/.exec(line);
		if (!m) continue;
		const nested = (m[1] ?? "") !== "" && parent !== "";
		if (!nested) parent = "";
		const key = nested ? `${parent}.${m[2] ?? ""}` : (m[2] ?? "");
		const value = m[3] ?? "";
		if (value === "") {
			if (!nested) parent = m[2] ?? "";
		} else if (/^[>|][-+]?$/.test(value)) {
			const block: string[] = [];
			while (i + 1 < close && ((lines[i + 1] ?? "").trim() === "" || indentOf(lines[i + 1] ?? "") > indentOf(line))) block.push((lines[++i] ?? "").trim());
			fields[key] = value.startsWith(">") ? block.filter((b) => b !== "").join(" ") : block.join("\n").trim();
		} else fields[key] = unquote(value);
	}
	return { fields, body: lines.slice(close + 1).join("\n").trim() };
}

export function bodyHash(body: string): string {
	return createHash("sha256").update(body.replace(/\r\n/g, "\n").trim()).digest("hex").slice(0, 16);
}

export function readSyncMark(fields: Record<string, string>): SyncMark | undefined {
	const m = /^([\w-]+)@(\d+)\s+([0-9a-f]{16})((?:\s+(?:repo|machine)=\S+)*)$/.exec(fields[MARK_KEY]?.trim() ?? "");
	if (!m?.[1] || !m[3]) return undefined;
	const extra = m[4] ?? "";
	return { topicId: m[1], version: Number(m[2]), hash: m[3], repo: /repo=(\S+)/.exec(extra)?.[1] ?? "", machine: /machine=(\S+)/.exec(extra)?.[1] ?? "" };
}

/** A file tunelo rendered that nobody changed since. */
export function untouchedRendering(file: MemoryFile): boolean {
	const mark = readSyncMark(file.fields);
	return mark !== undefined && mark.hash === bodyHash(file.body);
}

export function renderMemoryFile(name: string, description: string, mark: Omit<SyncMark, "hash" | "repo" | "machine"> & Partial<SyncMark>, body: string): string {
	const text = body.replace(/\r\n/g, "\n").trim();
	const scope = `${mark.repo ? ` repo=${mark.repo}` : ""}${mark.machine ? ` machine=${mark.machine}` : ""}`;
	const head = ["---", `name: ${JSON.stringify(name)}`, `description: ${JSON.stringify(description)}`, "metadata:", "  type: reference"];
	return [...head, `${MARK_KEY}: ${mark.topicId}@${mark.version} ${bodyHash(text)}${scope}`, "---", "", text, ""].join("\n");
}
