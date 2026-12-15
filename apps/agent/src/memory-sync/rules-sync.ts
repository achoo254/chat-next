/**
 * The user's AI rules, the same on every machine (ADR 0047): the files of
 * Claude Code's `~/.claude/rules/` the user wrote or changed, kept on Chat
 * (kb_rules_read, kb_rules_put). Each round, after the memory harvest:
 *
 * - A rule added or changed here goes through the machine-wide review
 *   (global-gate.ts: the machine's AI proposes, Jev decides) and is sent
 *   only when Jev confidently says to share it; refused or unsure, it stays
 *   a rule of this machine only and is not asked about again until it
 *   changes. A rule removed here is removed everywhere (Chat keeps its text).
 * - A rule added, changed or removed elsewhere is written here. A file this
 *   machine changed that another machine changed too: the newer wins, and a
 *   local text it replaces is kept in `<data>/memory-sync/rules-replaced/`.
 * - A file an installer put there as it is (its hash is in an AgentKit
 *   manifest) is the installer's and never sent; when an installer puts its
 *   own text back over a rule the user changed, the user's rule is written
 *   again.
 *
 * Codex and Antigravity read the rules from tunelo's render folder, named
 * in tunelo's block of their instruction file (render.ts). The rules of a
 * repository (its CLAUDE.md, AGENTS.md, .claude/rules) always come first:
 * tunelo's own rule file says so on every machine.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { samePath } from "../accounts/paths.ts";
import type { GateContext, GateDecision, GateItem } from "./global-gate.ts";
import { CallFailed, type KbMemoryCall, type SyncTopic, valueOf } from "./kb-memory-client.ts";
import { errorCode, moveAside, writeTextFile } from "./memory-files.ts";

/** tunelo's own rule file: the order of the rules; written, never synced. */
export const PRECEDENCE_FILE = "tunelo-rules-sync.md";
export const RULE_NAME = /^[a-z0-9][a-z0-9._-]{0,76}\.md$/;
const MAX_RULE_BYTES = 64 * 1024;

export const PRECEDENCE_TEXT = `# Thứ tự ưu tiên quy tắc (tunelo)

Các tệp khác trong thư mục này là quy tắc toàn máy của người dùng, đồng bộ giữa các máy qua Chat; mỗi quy tắc đã qua AI kiểm duyệt và Jev quyết định trước khi đồng bộ.

- Quy tắc và ghi nhớ của repo đang làm (CLAUDE.md, AGENTS.md, .claude/rules và memory của repo) luôn được ưu tiên cao nhất. Khi khác quy tắc toàn máy, làm theo repo.
- Tệp này do tunelo viết lại; không sửa.
`;

/** A rule as Chat keeps it. */
export interface ServerRule {
	name: string;
	body: string;
	version: number;
	deleted: boolean;
	updatedAt: number;
}

/** What this machine last had of a rule in step with Chat. */
export interface RuleMark {
	version: number;
	hash: string;
}

export interface RulesState {
	/** By name: the version and text hash last in step with Chat. */
	rules: Record<string, RuleMark>;
	/** By name: the hash of a text the review kept on this machine. */
	keptHere: Record<string, string>;
}

export interface RulesSyncDeps {
	call: KbMemoryCall;
	machine: string;
	claudeHome: string;
	home: string;
	dataDir: string;
	now: () => number;
	log: (line: string) => void;
	review: (item: GateItem, ctx: GateContext) => Promise<GateDecision>;
	/** The memory as read this round, for the review. */
	topics: readonly SyncTopic[];
}

export interface RulesSyncResult {
	sent: number;
	written: number;
	removed: number;
	keptHere: number;
	/** The rules every machine has now, for Codex and Antigravity. */
	shared: { name: string; body: string }[];
}

export const textHash = (text: string): string => createHash("sha256").update(text.replace(/\r\n/g, "\n")).digest("hex");
const fileHash = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** `record` without `key`. */
function without<T>(record: Record<string, T>, key: string): Record<string, T> {
	return Object.fromEntries(Object.entries(record).filter(([k]) => k !== key));
}

export function ruleOf(raw: unknown): ServerRule | undefined {
	if (!isRecord(raw) || typeof raw.name !== "string" || !RULE_NAME.test(raw.name) || typeof raw.version !== "number") return undefined;
	const at = typeof raw.updated_at === "string" ? Date.parse(raw.updated_at) : Number.NaN;
	return { name: raw.name, body: typeof raw.body === "string" ? raw.body : "", version: raw.version, deleted: raw.deleted === true, updatedAt: Number.isFinite(at) ? at : 0 };
}

export async function readRules(call: KbMemoryCall): Promise<ServerRule[]> {
	const value = valueOf("rules_read", await call("rules_read", {}));
	if (!isRecord(value) || !Array.isArray(value.rules)) throw new CallFailed("rules_read: not a list");
	return value.rules.flatMap((r) => ruleOf(r) ?? []);
}

/** Codes of kb_rules_put that refuse this one rule (a secret, a bad name, the cap): it stays here. */
const RULE_REFUSALS = /kb_secret_detected|kb_invalid|kb_too_large|invalid_arguments/;

/** Sends one change; "changed" when another machine changed the rule since it was read, "refused" when Chat refuses this rule. */
async function putRule(call: KbMemoryCall, machine: string, name: string, change: { body: string } | { delete: true }, base: number): Promise<ServerRule | "changed" | "refused"> {
	const args: Record<string, unknown> = { machine, name, base_version: base, ...change };
	args.op_id = `sync:rule:${createHash("sha256").update(JSON.stringify(args)).digest("hex").slice(0, 40)}`;
	try {
		const value = valueOf("rules_put", await call("rules_put", args));
		const rule = isRecord(value) ? ruleOf(value.rule) : undefined;
		if (!rule) throw new CallFailed("rules_put: no rule");
		return rule;
	} catch (err) {
		if (err instanceof CallFailed && err.message.includes("kb_rule_changed")) return "changed";
		if (err instanceof CallFailed && RULE_REFUSALS.test(err.message)) return "refused";
		throw err;
	}
}

/** One AgentKit install (ADR 0047): its runtime and kit, and the hash of every file it wrote, by the file's absolute path. */
export interface AgentKitInstall {
	runtime: string;
	kit: string;
	/** The kit's version from its install manifest; "" when it says none. */
	version: string;
	hashes: Record<string, string>;
}

/** The AgentKit installs of this machine, read from `<home>/.agentkit/adapters/<runtime>/<kit>/.agentkit/`; unreadable ones left out. */
export function agentKitInstalls(home: string): AgentKitInstall[] {
	const out: AgentKitInstall[] = [];
	const adapters = join(home, ".agentkit", "adapters");
	let runtimes: string[];
	try {
		runtimes = readdirSync(adapters);
	} catch {
		return out;
	}
	for (const runtime of runtimes) {
		let kits: string[];
		try {
			kits = readdirSync(join(adapters, runtime));
		} catch {
			continue;
		}
		for (const kit of kits) {
			const meta = join(adapters, runtime, kit, ".agentkit");
			let manifest: unknown;
			try {
				manifest = JSON.parse(readFileSync(join(meta, "native-skill-hashes.json"), "utf8"));
			} catch {
				continue;
			}
			if (!isRecord(manifest)) continue;
			const hashes: Record<string, string> = {};
			for (const [path, hash] of Object.entries(manifest)) if (typeof hash === "string") hashes[path] = hash;
			let version = "";
			try {
				const install: unknown = JSON.parse(readFileSync(join(meta, "install-manifest.json"), "utf8"));
				if (isRecord(install) && typeof install.kit_version === "string") version = install.kit_version;
			} catch {
				// An install without its manifest still names its files.
			}
			out.push({ runtime, kit, version, hashes });
		}
	}
	return out;
}

/** The hashes AgentKit's installs recorded for the files of `rulesDir`, by file name. */
export function installerHashes(home: string, rulesDir: string): Map<string, Set<string>> {
	const out = new Map<string, Set<string>>();
	for (const install of agentKitInstalls(home)) {
		for (const [path, hash] of Object.entries(install.hashes)) {
			if (!samePath(dirname(path), rulesDir)) continue;
			const name = path.split(/[\\/]/).pop() ?? "";
			out.set(name, (out.get(name) ?? new Set()).add(hash.toLowerCase()));
		}
	}
	return out;
}

/** A rule file of this machine. */
interface LocalRule {
	body: string;
	hash: string;
	mtime: number;
	/** Exactly as an installer put it. */
	installers: boolean;
}

function localRules(rulesDir: string, installers: Map<string, Set<string>>, log: (line: string) => void): Map<string, LocalRule> {
	const out = new Map<string, LocalRule>();
	let names: string[];
	try {
		names = readdirSync(rulesDir, { withFileTypes: true }).filter((e) => e.isFile() && RULE_NAME.test(e.name) && e.name !== PRECEDENCE_FILE).map((e) => e.name);
	} catch {
		return out;
	}
	for (const name of names) {
		const path = join(rulesDir, name);
		try {
			const bytes = readFileSync(path);
			if (bytes.length === 0 || bytes.length > MAX_RULE_BYTES) continue;
			const body = bytes.toString("utf8").replace(/\r\n/g, "\n");
			out.set(name, { body, hash: textHash(body), mtime: statSync(path).mtimeMs, installers: installers.get(name)?.has(fileHash(bytes)) === true });
		} catch (err) {
			log(`rules sync: a rule file was not read (${errorCode(err)})`);
		}
	}
	return out;
}

const dayOf = (at: number): string => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Saigon" }).format(at);

/** What a rule is read beside in the review: the other shared rules, the shared memory, the repositories' topics. */
function gateContext(name: string, shared: readonly ServerRule[], topics: readonly SyncTopic[]): GateContext {
	return {
		rules: shared.filter((r) => !r.deleted && r.name !== name).map((r) => ({ name: r.name, body: r.body })),
		general: topics.filter((t) => t.chatId === null && t.repo === "" && t.machine === "" && !t.sensitive).map((t) => ({ title: t.title, lines: t.lines.map((l) => l.text) })),
		repos: topics.filter((t) => t.chatId === null && t.repo !== "" && !t.sensitive).map((t) => ({ repo: t.repo, title: t.title })),
	};
}

/** One round of the rules sync; a failed call throws and leaves the rest for the next round. */
export async function syncRules(state: RulesState, deps: RulesSyncDeps): Promise<RulesSyncResult> {
	const result: RulesSyncResult = { sent: 0, written: 0, removed: 0, keptHere: 0, shared: [] };
	const rulesDir = join(deps.claudeHome, "rules");
	const server = new Map((await readRules(deps.call)).map((r) => [r.name, r]));
	const local = existsSync(rulesDir) ? localRules(rulesDir, installerHashes(deps.home, rulesDir), deps.log) : new Map<string, LocalRule>();
	const names = [...new Set([...server.keys(), ...local.keys(), ...Object.keys(state.rules)])].sort();
	// A rule kept here and then deleted from this machine leaves nothing to keep.
	for (const name of Object.keys(state.keptHere)) if (!local.has(name)) state.keptHere = without(state.keptHere, name);

	const mark = (r: ServerRule) => {
		if (r.deleted) state.rules = without(state.rules, r.name);
		else state.rules[r.name] = { version: r.version, hash: textHash(r.body) };
		state.keptHere = without(state.keptHere, r.name);
	};
	const write = (r: ServerRule, replaced: LocalRule | undefined) => {
		const path = join(rulesDir, r.name);
		if (replaced && !replaced.installers && replaced.hash !== state.rules[r.name]?.hash) {
			moveAside(path, join(deps.dataDir, "memory-sync", "rules-replaced", `${dayOf(deps.now())}-${r.name}`));
		}
		writeTextFile(path, () => r.body);
		mark(r);
		result.written++;
	};
	/** Sends a rule added or changed here, once the review says to share it. */
	const offer = async (name: string, l: LocalRule, s: ServerRule | undefined) => {
		if (state.keptHere[name] === l.hash) return;
		const decision = await deps.review({ kind: "rule", title: name, text: l.body }, gateContext(name, [...server.values()], deps.topics));
		if (decision === "unavailable") return;
		if (decision !== "share") {
			state.keptHere[name] = l.hash;
			result.keptHere++;
			deps.log(`rules sync: a rule stays on this machine only (${decision})`);
			return;
		}
		const sent = await putRule(deps.call, deps.machine, name, { body: l.body }, s?.version ?? 0);
		if (sent === "changed") return;
		if (sent === "refused") {
			state.keptHere[name] = l.hash;
			result.keptHere++;
			deps.log("rules sync: Chat refused a rule; it stays on this machine only");
			return;
		}
		server.set(name, sent);
		mark(sent);
		result.sent++;
	};

	for (const name of names) {
		const s = server.get(name);
		const l = local.get(name);
		const st = state.rules[name];
		try {
			if (l && !l.installers) {
				if (st && l.hash === st.hash) {
					// Unchanged here: Chat's change, if any, comes in.
					if (!s) await offer(name, l, undefined);
					else if (s.deleted) {
						rmSync(join(rulesDir, name), { force: true });
						state.rules = without(state.rules, name);
						result.removed++;
					} else if (s.version !== st.version) write(s, l);
					continue;
				}
				if (s && !s.deleted && textHash(s.body) === l.hash) {
					mark(s);
					continue;
				}
				// Changed here since this machine last synced it, and in Chat too: the later change wins.
				// A rule this machine never synced, or one kept here, is never overwritten: Chat's time is
				// when another machine sent its copy, not when that copy was written, so it says nothing
				// of which is newer; this machine's copy goes to the review instead.
				const elsewhere = st !== undefined && s !== undefined && !s.deleted && s.version !== st.version;
				if (elsewhere && s.updatedAt >= l.mtime && state.keptHere[name] !== l.hash) write(s, l);
				else await offer(name, l, s);
				continue;
			}
			if (l?.installers) {
				// An installer put its own text back: the user's shared rule is written again.
				if (s && !s.deleted) write(s, l);
				continue;
			}
			// No file here.
			if (st && s && !s.deleted) {
				if (s.version === st.version) {
					const gone = await putRule(deps.call, deps.machine, name, { delete: true }, st.version);
					if (gone !== "changed" && gone !== "refused") {
						server.set(name, gone);
						state.rules = without(state.rules, name);
						result.removed++;
					}
				} else write(s, undefined);
			} else if (s && !s.deleted) write(s, undefined);
			else state.rules = without(state.rules, name);
		} catch (err) {
			if (err instanceof CallFailed) throw err;
			deps.log(`rules sync: a rule was not synced (${errorCode(err)})`);
		}
	}

	if (existsSync(rulesDir) || server.size > 0) {
		try {
			writeTextFile(join(rulesDir, PRECEDENCE_FILE), () => PRECEDENCE_TEXT);
		} catch (err) {
			deps.log(`rules sync: the precedence rule was not written (${errorCode(err)})`);
		}
	}
	result.shared = [...server.values()].filter((r) => !r.deleted).map((r) => ({ name: r.name, body: r.body }));
	return result;
}
