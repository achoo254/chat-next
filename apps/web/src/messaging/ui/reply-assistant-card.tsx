// «Trợ lý trả lời» at the top of the AI box of a Telegram chat that is not
// hidden from AI: who asks (from the contact profile at once), what they need
// and mean, the context, the facts looked up with their sources, and two or
// three drafts. A draft goes into the chat's composer replying to the message
// it answers; the user sends it, never the AI. What became of a draft (sent,
// edited, dropped) is recorded. «Phân tích kỹ» asks for the strong model,
// «Phân tích lại» for a new run, «Thêm vào danh bạ» opens the profile dialog
// filled from the analysis. When only a project's repository can tell, the
// card hands a prompt for that repository's AI and takes its answer back for a
// new run (reply-repo-context.tsx). The machine is the one picked on this
// device, else the newest online one with a new enough tunelo.
import type { Chat } from "@achoo254/chat-core";
import { useEffect, useState } from "react";
import { useI18n } from "../../i18n/i18n.tsx";
import { clock } from "../data/format.ts";
import { parseAnalysis } from "../data/reply-analysis.ts";
import { recordDiscarded } from "../data/reply-outcome.ts";
import { draftIn, followDraft, forgetDraft } from "../data/reply-draft-source.ts";
import { useMessage, useServices, useUser } from "../data/services.tsx";
import { AskerPart, ResultParts, askerId, prefillOf } from "./reply-analysis-parts.tsx";
import { ContextBox, PastedContextPart, RepoPromptPart } from "./reply-repo-context.tsx";
import { ReplyStatus } from "./reply-status.tsx";
import { useUi } from "./ui-context.tsx";
import { useReplyAssistant } from "./use-reply-assistant.ts";
import { useReplyCopy } from "./use-reply-copy.ts";
import "./reply-assistant.css";

interface ReplyAssistantCardProps {
	readonly chat: Chat;
	readonly topicId: number;
	/** Puts a draft in the composer replying to `replyToSeq` (0: as it is); resolves true once it is there. */
	readonly onUseDraft: (text: string, replyToSeq: number) => Promise<boolean>;
}

export default function ReplyAssistantCard({ chat, topicId, onUseDraft }: ReplyAssistantCardProps) {
	const t = useReplyCopy();
	const { locale } = useI18n();
	const ui = useUi();
	const services = useServices();
	const { drafts } = services;
	const assistant = useReplyAssistant(chat.id);
	const { load, run } = assistant.chat;
	const state = load.status === "ready" ? load.value : null;
	const analysis = state?.analysis ?? null;
	const result = analysis === null ? null : parseAnalysis(analysis.resultJson);
	const repo = result?.repoPrompt ?? null;
	const newestPending = state?.pendingSeqs.at(-1) ?? 0;
	const pendingMessage = useMessage(chat.id, newestPending);
	const asker = askerId(pendingMessage?.fromId ?? 0, result, chat.type === "private" ? chat.peerUserId : 0);
	const askerUser = useUser(asker);
	const profile = state?.profiles.find((p) => p.userId === asker);
	const askerName = askerUser?.name ?? result?.asker.name ?? "";
	// Drafts thrown away here, by analysis and index.
	const [dropped, setDropped] = useState<ReadonlySet<string>>(() => new Set());
	const api = assistant.store.api;

	// A newer analysis replaces the one whose draft waits in the composer: that draft is dropped.
	const analysisId = analysis?.id ?? 0;
	useEffect(() => {
		const waiting = draftIn(drafts, chat.id, topicId);
		if (analysisId === 0 || waiting === null || waiting.analysisId === analysisId) return;
		forgetDraft(drafts, chat.id, topicId);
		recordDiscarded(api, waiting.analysisId, waiting.draftIndex).catch(() => undefined);
	}, [analysisId, chat.id, topicId, api, drafts]);

	if (load.status === "refused") return null;
	const offerDraft = (index: number, text: string, replyToSeq: number) => {
		// Read first: putting the text in the composer forgets the draft it takes the place of.
		const before = draftIn(drafts, chat.id, topicId);
		void onUseDraft(text, replyToSeq).then((filled) => {
			if (!filled || analysisId === 0) return;
			followDraft(services, { chatId: chat.id, topicId, analysisId, draftIndex: index, text });
			if (before === null || (before.analysisId === analysisId && before.draftIndex === index)) return;
			recordDiscarded(api, before.analysisId, before.draftIndex).catch(() => undefined);
		});
	};
	const drop = (index: number) => {
		setDropped((current) => new Set(current).add(`${analysisId}:${index}`));
		const waiting = draftIn(drafts, chat.id, topicId);
		if (waiting?.analysisId === analysisId && waiting.draftIndex === index) forgetDraft(drafts, chat.id, topicId);
		recordDiscarded(api, analysisId, index).catch(() => undefined);
	};
	const addContact =
		profile === undefined && asker !== 0 ? () => ui.dialog.set({ kind: "contactProfile", userId: asker, prefill: prefillOf(askerName, result) }) : null;
	const busy = run?.kind === "asking" || run?.kind === "running";
	const canRun = assistant.machine.status === "ready" && !busy;
	const done = analysis === null ? "" : t.reply.doneAt(clock(analysis.createdAt, locale), analysis.model);

	return (
		<section className="ra-card" aria-label={t.reply.title} data-id="reply-assistant">
			<div className="ra-head">
				<h3>{t.reply.title}</h3>
				{assistant.machine.machines.length > 1 && assistant.machine.target !== null && (
					<select className="input" aria-label={t.reply.machine} value={assistant.machine.target.entry.ref} onChange={(event) => assistant.machine.pick(event.target.value)}>
						{assistant.machine.machines.map((m) => (
							<option key={m.entry.ref} value={m.entry.ref}>
								{m.entry.name}
							</option>
						))}
					</select>
				)}
			</div>
			<ReplyStatus t={t} load={load} run={run} machine={assistant.machine} done={done} onRetry={() => void assistant.store.refresh(chat.id)} />
			{(asker !== 0 || profile !== undefined) && (
				<AskerPart
					t={t}
					profile={profile}
					items={state?.openItems.filter((item) => item.profileUserId === asker) ?? []}
					name={askerName}
					summary={profile?.aiSummary ?? result?.asker.summary ?? ""}
					onAdd={addContact}
				/>
			)}
			{result !== null && <ResultParts t={t} result={result} />}
			{result !== null && result.pastedContext !== "" && <PastedContextPart t={t} text={result.pastedContext} />}
			{result !== null && result.drafts.length > 0 && (
				<section className="ra-part" data-id="reply-drafts">
					<h4>{t.reply.drafts}</h4>
					{result.drafts.map((draft, index) =>
						dropped.has(`${analysisId}:${index}`) ? null : (
							<div className="ra-draft" key={`${analysisId}:${index}`} aria-label={t.reply.draftLabel(index + 1)} role="group">
								{draft.tone !== "" && <p className="muted ra-tone">{draft.tone}</p>}
								<p>{draft.text}</p>
								<div className="ra-actions">
									<button type="button" className="btn btn-sm btn-primary" onClick={() => offerDraft(index, draft.text, draft.replyToSeq)}>
										{t.reply.useDraft}
									</button>
									<button type="button" className="btn btn-sm" onClick={() => drop(index)}>
										{t.reply.discard}
									</button>
								</div>
							</div>
						),
					)}
				</section>
			)}
			{repo !== null && <RepoPromptPart t={t} repo={repo} />}
			<ContextBox key={chat.id} t={t} chatId={chat.id} offered={repo !== null} canRun={canRun} onSend={assistant.analyze} />
			<div className="ra-actions">
				<button type="button" className="chip" disabled={!canRun} onClick={() => assistant.analyze(false)}>
					{t.reply.again}
				</button>
				<button type="button" className="chip" disabled={!canRun} onClick={() => assistant.analyze(true)}>
					{t.reply.deep}
				</button>
			</div>
		</section>
	);
}
