// A stand-in for the Knowledge Base on Chat's server as the memory sync
// calls it (memory_review pages, remember, memory_apply, memory_sync_report),
// and temp folders for the AI tools' memory files.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/server";
import type { KbMemoryCall, KbMemoryTool, SyncTopic } from "../../src/memory-sync/kb-memory-client.ts";

export function tempDir(prefix = "tunelo-memsync-"): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

export function topic(id: string, title: string, lines: string[], scope: Partial<Pick<SyncTopic, "repo" | "machine" | "chatId" | "version" | "sensitive">> = {}): SyncTopic {
	return {
		id,
		title,
		version: scope.version ?? 1,
		chatId: scope.chatId ?? null,
		sensitive: scope.sensitive ?? false,
		repo: scope.repo ?? "",
		machine: scope.machine ?? "",
		lines: lines.map((text, i) => ({ line: i + 1, date: "2026-12-01", text })),
		linesLeftOut: 0,
	};
}

const json = (value: unknown): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
const error = (text: string): CallToolResult => ({ isError: true, content: [{ type: "text", text }] });

export interface FakeKb {
	call: KbMemoryCall;
	calls: { tool: KbMemoryTool; args: Record<string, unknown> }[];
	topics: SyncTopic[];
	lease: boolean;
	paused: boolean;
	/** The AI rules, by name, as kb_rules_put keeps them. */
	rules: Map<string, { body: string; version: number; deleted: boolean; updatedAt: string; updatedBy: string }>;
	/** Answers the next calls of a tool with this error text. */
	fail: Partial<Record<KbMemoryTool, string>>;
	/** Answers the next call of a tool with the first error text of its queue (once each). */
	failOnce: Partial<Record<KbMemoryTool, string[]>>;
	/** Runs before each call is answered (a file changed meanwhile, the lease lost). */
	before?: (tool: KbMemoryTool, args: Record<string, unknown>) => void;
	of: (tool: KbMemoryTool) => Record<string, unknown>[];
}

/** remember appends to the topic of the same title and scope (or makes one), as the server does. */
export function fakeKb(topics: SyncTopic[] = []): FakeKb {
	const kb: FakeKb = {
		calls: [],
		topics,
		lease: false,
		paused: false,
		rules: new Map(),
		fail: {},
		failOnce: {},
		of: (tool) => kb.calls.filter((c) => c.tool === tool).map((c) => c.args),
		call: async (tool, args) => {
			kb.calls.push({ tool, args });
			kb.before?.(tool, args);
			const once = kb.failOnce[tool]?.shift();
			if (once !== undefined) return error(once);
			const failure = kb.fail[tool];
			if (failure !== undefined) return error(failure);
			switch (tool) {
				case "memory_review": {
					const offset = Number(args.offset ?? 0);
					const page = kb.topics.slice(offset, offset + 20);
					const next = offset + 20 < kb.topics.length ? offset + 20 : 0;
					const wire = page.map((t) => ({ id: t.id, title: t.title, version: t.version, chat_id: t.chatId, sensitive: t.sensitive, repo: t.repo, machine: t.machine, lines: t.lines }));
					return json({ paused: kb.paused, topics: kb.paused ? [] : wire, next_offset: next, rules: "" });
				}
				case "remember": {
					const repo = typeof args.repo === "string" ? args.repo : "";
					const machine = typeof args.machine === "string" ? args.machine : "";
					const title = String(args.topic);
					let t = kb.topics.find((x) => x.title.toLowerCase() === title.toLowerCase() && x.repo === repo && x.machine === machine);
					if (!t) {
						t = topic(`t${kb.topics.length + 100}`, title, [], { repo, machine });
						kb.topics.push(t);
					}
					t.lines.push({ line: t.lines.length + 1, date: "2026-12-05", text: `- 2026-12-05: ${String(args.fact)}` });
					t.version++;
					return json({ remembered: true });
				}
				case "memory_apply":
					return json({ applied: true, changes: (args.changes as unknown[]).length });
				case "memory_sync_report":
					return json(args.want_lease === true ? { lease: kb.lease } : { lease: false });
				case "rules_read":
					return json({
						rules: [...kb.rules].map(([name, r]) => ({ name, version: r.version, updated_by: r.updatedBy, updated_at: r.updatedAt, ...(r.deleted ? { deleted: true } : { body: r.body }) })),
					});
				case "rules_put": {
					const name = String(args.name);
					const cur = kb.rules.get(name);
					const base = Number(args.base_version ?? 0);
					if (!cur && args.delete === true) return json({ rule: { name, version: 0, deleted: true, updated_by: "", updated_at: new Date(0).toISOString() } });
					if (cur ? base !== cur.version && !(base === 0 && cur.deleted) : base !== 0) return error('{"error":{"code":"aborted","message":"kb_rule_changed: the rule changed"}}');
					const next = {
						body: args.delete === true ? (cur?.body ?? "") : String(args.body),
						version: (cur?.version ?? 0) + 1,
						deleted: args.delete === true,
						updatedAt: new Date().toISOString(),
						updatedBy: String(args.machine),
					};
					kb.rules.set(name, next);
					return json({ rule: { name, version: next.version, updated_by: next.updatedBy, updated_at: next.updatedAt, ...(next.deleted ? { deleted: true } : { body: next.body }) } });
				}
			}
		},
	};
	return kb;
}

/** A Claude project folder whose transcript records `cwd`. */
export function claudeProject(claudeHome: string, key: string, cwd: string): string {
	const dir = join(claudeHome, "projects", key);
	mkdirSync(join(dir, "memory"), { recursive: true });
	writeFileSync(join(dir, "s1.jsonl"), `${JSON.stringify({ type: "summary" })}\n${JSON.stringify({ type: "user", cwd, message: {} })}\n`);
	return dir;
}

/** A kb error as Chat's MCP answers it (chatmcp errorResult): the code word starts the message. */
export function kbError(code: string, message: string): string {
	return JSON.stringify({ error: { code: "invalid_argument", message: `${code}: ${message}` } });
}
