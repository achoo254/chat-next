// The reply card's way to a project's repository: when only that repository
// can tell (its code, logs, history), the analysis hands a prompt the owner
// copies to the AI working in it; the owner pastes that AI's answer back and
// asks for a new run with it as context (ChatAnalyze.context, one run like
// «Phân tích lại»). What was pasted is kept with the analysis it went into,
// so every device sees it. Everything from the AI or pasted is plain text.
import { REPLY_ANALYSIS_MAX_CONTEXT } from "@achoo254/chat-remote-protocol";
import { useEffect, useState } from "react";
import type { AnalysisRepoPrompt } from "../data/reply-analysis.ts";
import { copyText, useDomId } from "./parts.tsx";
import type { ReplyCopy } from "./reply-copy-vi.ts";

/** What was typed in each chat's paste box and not sent yet; lasts until the tab closes. */
const typed = new Map<number, string>();
/** Paste boxes shown, told when the panel hands a chat's box an answer. */
const boxes = new Set<() => void>();

/**
 * The panel's «Dùng cho thẻ gợi ý»: the AI's answer goes in the chat's paste box, after what is there, whole: a text
 * over the limit is shown so, for the owner to pick what to leave out, never cut at its end unseen.
 */
export function offerContext(chatId: number, text: string): void {
	const before = typed.get(chatId) ?? "";
	typed.set(chatId, before.trim() === "" ? text : `${before.trimEnd()}\n\n${text}`);
	for (const box of boxes) box();
}

type Copied = "idle" | "copied" | "failed";

/** «Cần hỏi AI của repo»: the project, why, the prompt in a read-only box, and how to use it. */
/** `onAsk`: puts the prompt in the panel's box (the user reads and sends it); absent where there is no panel. */
export function RepoPromptPart({ t, repo, onAsk }: { t: ReplyCopy; repo: AnalysisRepoPrompt; onAsk?: ((prompt: string) => void) | undefined }) {
	const id = useDomId("reply-repo-prompt");
	const [copied, setCopied] = useState<Copied>("idle");
	useEffect(() => {
		if (copied === "idle") return;
		const timer = setTimeout(() => setCopied("idle"), 2000);
		return () => clearTimeout(timer);
	}, [copied]);
	const copy = () => {
		void copyText(repo.prompt).then((ok) => setCopied(ok ? "copied" : "failed"));
	};
	return (
		<section className="ra-part" data-id="reply-repo-prompt" aria-labelledby={`${id}-title`}>
			<h4 id={`${id}-title`}>{t.reply.repoPrompt}</h4>
			{repo.project !== "" && <p>{t.reply.repoProject(repo.project)}</p>}
			{repo.why !== "" && <p className="muted">{repo.why}</p>}
			<textarea className="input ra-prompt" rows={6} readOnly aria-label={t.reply.repoPromptBox} value={repo.prompt} />
			<div className="ra-actions">
				{onAsk !== undefined && (
					<button type="button" className="btn btn-sm btn-primary" onClick={() => onAsk(repo.prompt)}>
						{t.reply.askOnMachine}
					</button>
				)}
				<button type="button" className="btn btn-sm" onClick={copy}>
					{t.reply.copyPrompt}
				</button>
				<span className="ra-status" role="status" data-tone={copied === "failed" ? "warn" : undefined}>
					{copied === "copied" ? t.reply.promptCopied : copied === "failed" ? t.reply.copyFailed : ""}
				</span>
			</div>
			<p className="muted">{onAsk !== undefined ? t.reply.askOnMachineHint : t.reply.repoHint(repo.project)}</p>
		</section>
	);
}

/** «Bối cảnh bạn đã dán»: what the analysis shown was given, folded. */
export function PastedContextPart({ t, text }: { t: ReplyCopy; text: string }) {
	return (
		<details className="ra-part ra-pasted" data-id="reply-pasted-context">
			<summary>{t.reply.pastedContext}</summary>
			<p>{text}</p>
		</details>
	);
}

interface ContextBoxProps {
	readonly t: ReplyCopy;
	readonly chatId: number;
	/** The analysis shown handed a repository prompt: the box shows without asking. */
	readonly offered: boolean;
	/** A run may be asked for now (a ready machine, none under way). */
	readonly canRun: boolean;
	/** Runs on the strong model are left today. */
	readonly deepLeft: boolean;
	/** Asks for a run with the pasted context; false when none was asked. */
	readonly onSend: (deep: boolean, context: string) => boolean;
}

/**
 * «Dán kết quả từ AI của repo» and «Phân tích lại với bối cảnh này»; behind
 * «Thêm bối cảnh» unless the analysis offered a prompt or something is typed.
 * Render it keyed by the chat: what is typed is kept per chat until it is sent.
 */
export function ContextBox({ t, chatId, offered, canRun, deepLeft, onSend }: ContextBoxProps) {
	const id = useDomId("reply-context");
	const [text, setText] = useState(() => typed.get(chatId) ?? "");
	const [opened, setOpened] = useState(false);
	const [deep, setDeep] = useState(false);
	useEffect(() => {
		const take = () => {
			const next = typed.get(chatId) ?? "";
			setText(next);
			if (next !== "") setOpened(true);
		};
		boxes.add(take);
		return () => void boxes.delete(take);
	}, [chatId]);

	if (!offered && !opened && text === "") {
		return (
			<div className="ra-actions">
				<button type="button" className="chip" aria-expanded={false} aria-controls={`${id}-box`} onClick={() => setOpened(true)}>
					{t.reply.addContext}
				</button>
			</div>
		);
	}
	const change = (value: string) => {
		setText(value);
		if (value === "") typed.delete(chatId);
		else typed.set(chatId, value);
	};
	const context = text.trim();
	// A pasted or handed text keeps all of itself; the owner takes out what the run does not need.
	const tooLong = text.length > REPLY_ANALYSIS_MAX_CONTEXT;
	const send = () => {
		if (context === "" || tooLong || !onSend(deep && deepLeft, context)) return;
		change("");
		setOpened(false);
	};
	return (
		<section className="ra-part" id={`${id}-box`} data-id="reply-context-box">
			<label className="ra-label" htmlFor={`${id}-text`}>
				{t.reply.pasteBox}
			</label>
			<textarea
				id={`${id}-text`}
				className="input ra-paste"
				rows={5}
				aria-describedby={`${id}-count`}
				aria-invalid={tooLong}
				value={text}
				onChange={(event) => change(event.target.value)}
			/>
			<p className="ra-status" id={`${id}-count`} data-tone={tooLong ? "warn" : undefined}>
				{tooLong ? t.reply.pasteTooLong(text.length, REPLY_ANALYSIS_MAX_CONTEXT) : t.reply.pasteCount(text.length, REPLY_ANALYSIS_MAX_CONTEXT)}
			</p>
			<div className="ra-actions">
				<label className="ra-check">
					<input type="checkbox" checked={deep && deepLeft} disabled={!deepLeft} onChange={(event) => setDeep(event.target.checked)} /> {t.reply.pasteDeep}
				</label>
				<button type="button" className="btn btn-sm btn-primary" disabled={!canRun || context === "" || tooLong} onClick={send}>
					{t.reply.againWithContext}
				</button>
			</div>
		</section>
	);
}
