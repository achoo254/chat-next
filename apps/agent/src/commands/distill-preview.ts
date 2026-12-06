// `tunelo distill-preview`: runs the session distiller (kb/session-distill.ts)
// over this machine's latest quiet AI sessions and only prints what it would
// write into the Knowledge Base, for the owner to look at before the machine
// writes on its own. Nothing is sent to Chat; the drafts go to one Markdown
// file in tunelo's data folder (it holds what the sessions were about, so it
// stays on the machine) and a summary to the terminal.
import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Command } from "commander";
import { isInside } from "../accounts/paths.ts";
import { configDir } from "../config.ts";
import { chatSessionsDir } from "../core/agent-core.ts";
import { CLAUDE_TIER_MODEL } from "../core/model-router.ts";
import { claudeHomesIn, findClaude } from "../providers/claude/index.ts";
import { claudeWriter } from "../providers/claude/one-shot-writer.ts";
import { createSensitiveCheck } from "../safety/sensitive-paths.ts";
import { type Outcome, distillSession, originOf, skipReason } from "../kb/session-distill.ts";
import { findSessions, readTranscript, type SessionRef } from "../kb/session-transcripts.ts";

type Exits = <A extends unknown[]>(run: (...args: A) => Promise<number>) => (...args: A) => Promise<void>;

/** A session is distilled once it has been quiet this long. */
export const DISTILL_IDLE_MS = 30 * 60_000;

export function previewMarkdown(rows: readonly { session: SessionRef; outcome: Outcome }[], now: Date): string {
	const lines = [`# Thử chưng cất phiên AI (chỉ in ra, chưa ghi vào Knowledge)`, "", `Lúc chạy: ${now.toISOString()}`, ""];
	for (const { session, outcome } of rows) {
		const when = new Date(session.mtimeMs).toISOString().slice(0, 16).replace("T", " ");
		const ref = originOf(session).originRef;
		switch (outcome.kind) {
			case "skipped":
				lines.push(`- ${when} · ${ref} · bỏ qua (${outcome.reason})`);
				break;
			case "not_worth":
				lines.push(`- ${when} · ${ref} · không đáng thành bài: ${outcome.topic} (${outcome.reason})`);
				break;
			case "failed":
				lines.push(`- ${when} · ${ref} · lỗi: ${outcome.error}`);
				break;
			case "draft":
				lines.push("", "---", "", `## ${outcome.draft.title}`, "", `Phiên ${ref} (${when}) · độ tin cậy ${Math.round(outcome.draft.confidence * 100)}% · ${outcome.reason}`, "", outcome.draft.markdown, "");
				break;
		}
	}
	return `${lines.join("\n")}\n`;
}

async function runPreview(opts: { limit: string; out?: string }): Promise<number> {
	const limit = Math.min(Math.max(Number.parseInt(opts.limit, 10) || 20, 1), 100);
	const dir = configDir();
	const sessions = findSessions(claudeHomesIn(dir), join(homedir(), ".codex"), { limit, idleMs: DISTILL_IDLE_MS, now: Date.now() });
	if (sessions.length === 0) {
		process.stdout.write("Không có phiên AI nào đã nghỉ quá 30 phút.\n");
		return 0;
	}
	const writer = claudeWriter(findClaude, [CLAUDE_TIER_MODEL.light, CLAUDE_TIER_MODEL.standard]);
	const ai = { judge: writer, judgeModel: CLAUDE_TIER_MODEL.light, write: writer, writeModel: CLAUDE_TIER_MODEL.standard, timeoutMs: 4 * 60_000 };
	const isSensitive = createSensitiveCheck({ configDir: dir });
	const chats = chatSessionsDir(join(dir, "data"));
	const rows: { session: SessionRef; outcome: Outcome }[] = [];
	for (const [i, session] of sessions.entries()) {
		const t = readTranscript(session);
		const outcome = await distillSession(t, skipReason(t, { isSensitive, chatSessionsDir: chats, inside: isInside }), ai);
		rows.push({ session, outcome });
		process.stdout.write(`${i + 1}/${sessions.length} ${originOf(session).originRef}: ${outcome.kind}${outcome.kind === "draft" ? ` «${outcome.draft.title}»` : ""}\n`);
	}
	const out = opts.out ?? join(dir, "data", "kb-distill-preview.md");
	writeFileSync(out, previewMarkdown(rows, new Date()), { mode: 0o600 });
	const drafts = rows.filter((r) => r.outcome.kind === "draft").length;
	process.stdout.write(`\n${drafts}/${rows.length} phiên thành bài nháp. Xem: ${out}\n`);
	return 0;
}

export function registerDistillPreviewCommand(program: Command, exits: Exits): void {
	program
		.command("distill-preview", { hidden: true })
		.description("try the session distiller on this machine's latest quiet AI sessions; prints the drafts, writes nothing to Chat")
		.option("--limit <n>", "how many of the latest sessions (1 to 100)", "20")
		.option("--out <file>", "where the drafts go (default: tunelo's data folder)")
		.action(exits((opts: { limit: string; out?: string }) => runPreview(opts)));
}
