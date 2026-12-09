// «Trợ lý trả lời», the suggestions the AI panel shows in place of the AI's
// conversation (opened and folded from reply-assistant-bar.tsx): who asks
// (from the contact profile at once), what they need and mean, the context,
// the facts looked up with their sources, and two or three drafts. A draft
// goes into the chat's composer replying to the message it answers; the user
// sends it, never the AI. What became of a draft (sent, edited, dropped) is
// recorded. The buttons and the status stay on top, above what scrolls:
// «Phân tích kỹ» asks for the strong model, «Phân tích lại» for a new run, and
// the one pressed says it runs and for how long; a button that cannot be
// pressed has its reason beside it. «Thêm vào danh bạ» opens the profile
// dialog filled from the analysis. When only a project's repository can tell,
// the card hands a prompt for that repository's AI and takes its answer back
// for a new run (reply-repo-context.tsx). The machine is the one picked on
// this device, else the newest online one with a new enough tunelo.
import type { Chat } from "@achoo254/chat-core";
import { useEffect, useSyncExternalStore } from "react";
import { useI18n } from "../../i18n/i18n.tsx";
import { clock } from "../data/format.ts";
import { activeRun, type RunStart } from "../data/reply-analyses-store.ts";
import { recordDiscarded } from "../data/reply-outcome.ts";
import { draftIn, followDraft, forgetDraft, watchDrafts } from "../data/reply-draft-source.ts";
import { useServices } from "../data/services.tsx";
import { AskerPart, BehindPart, ResultOwnerPart, ResultParts, WithheldPart, prefillOf, unreadNotice } from "./reply-analysis-parts.tsx";
import { ContextBox, PastedContextPart, RepoPromptPart } from "./reply-repo-context.tsx";
import { Elapsed, ReplyStatus } from "./reply-status.tsx";
import { useUi } from "./ui-context.tsx";
import { useReplyAssistant } from "./use-reply-assistant.ts";
import { useReplyCopy } from "./use-reply-copy.ts";
import { useReplyPeople, type ReplyPanel } from "./use-reply-panel.ts";
import type { ReplyCopy } from "./reply-copy-vi.ts";
import "./reply-assistant.css";

interface ReplyAssistantCardProps {
	readonly chat: Chat;
	readonly topicId: number;
	readonly panel: ReplyPanel;
	/** Puts a draft in the composer replying to `replyToSeq` (0: as it is); resolves true once it is there. */
	readonly onUseDraft: (text: string, replyToSeq: number) => Promise<boolean>;
	/** «Hỏi trên máy»: the repository prompt goes in the panel's box; absent where there is no panel. */
	readonly onAskOnMachine?: ((prompt: string) => void) | undefined;
}

/** "opus" as the status says it: "Opus". */
function modelName(model: string): string {
	return model.charAt(0).toUpperCase() + model.slice(1);
}

/** A button that asks for a run; while the run it asked for goes on, it says so and counts the seconds. */
function RunButton({ label, busyLabel, run, disabled, onClick }: { label: string; busyLabel: string; run: RunStart | null; disabled: boolean; onClick: () => void }) {
	return (
		<button type="button" className="btn btn-sm" disabled={disabled} aria-busy={run !== null} onClick={onClick}>
			{run === null ? (
				label
			) : (
				<>
					<span className="spin" aria-hidden="true" />
					{busyLabel}
					<Elapsed since={run.startedAt} />
				</>
			)}
		</button>
	);
}

/** Whether a draft was sent, or waits in the composer; nothing for the others. */
function DraftState({ t, sent, inComposer }: { t: ReplyCopy; sent: "sent" | "edited" | undefined; inComposer: boolean }) {
	const text = sent === "sent" ? t.reply.draftSent : sent === "edited" ? t.reply.draftSentEdited : inComposer ? t.reply.draftInComposer : "";
	if (text === "") return null;
	return (
		<p className="ra-draft-state" data-state={sent ?? "composer"}>
			{text}
		</p>
	);
}

export default function ReplyAssistantCard({ chat, topicId, panel, onUseDraft, onAskOnMachine }: ReplyAssistantCardProps) {
	const t = useReplyCopy();
	const { locale } = useI18n();
	const ui = useUi();
	const services = useServices();
	const { drafts } = services;
	const assistant = useReplyAssistant(chat.id);
	const { load, run } = assistant.chat;
	const state = load.status === "ready" ? load.value : null;
	const analysis = state?.analysis ?? null;
	const people = useReplyPeople(chat, assistant.chat);
	const { asker, analysed, same, result } = people;
	const { profile } = asker;
	const repo = result?.repoPrompt ?? null;
	const api = assistant.store.api;

	const inComposer = useSyncExternalStore(
		(listener) => watchDrafts(drafts, listener),
		() => draftIn(drafts, chat.id, topicId),
	);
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
		panel.drop(`${analysisId}:${index}`);
		const waiting = draftIn(drafts, chat.id, topicId);
		if (waiting?.analysisId === analysisId && waiting.draftIndex === index) forgetDraft(drafts, chat.id, topicId);
		recordDiscarded(api, analysisId, index).catch(() => undefined);
	};
	const addContact =
		profile === undefined && asker.id !== 0 ? () => ui.dialog.set({ kind: "contactProfile", userId: asker.id, prefill: prefillOf(asker.name, same ? result : null) }) : null;
	const active = activeRun(run);
	const canRun = assistant.machine.status === "ready" && active === null && state?.runsLeft !== 0;
	const deepLeft = state?.opusRunsLeft !== 0;
	const justDone = run?.kind === "done" && run.analysisId === analysisId;
	const done = analysis === null ? "" : justDone ? t.reply.updated(clock(analysis.createdAt, locale), modelName(analysis.model)) : t.reply.doneAt(clock(analysis.createdAt, locale), analysis.model);

	return (
		<section className="ra-card" aria-label={t.reply.title} data-id="reply-assistant">
			<div className="ra-tools">
				<div className="ra-actions">
					<RunButton label={t.reply.again} busyLabel={t.reply.analysing} run={active?.deep === false ? active : null} disabled={!canRun} onClick={() => assistant.analyze(false)} />
					<RunButton label={t.reply.deep} busyLabel={t.reply.analysing} run={active?.deep === true ? active : null} disabled={!canRun || !deepLeft} onClick={() => assistant.analyze(true)} />
					{/* Picking another machine stops following the run, so it waits for the run to end (the status names the machine). */}
					{active === null && assistant.machine.machines.length > 1 && assistant.machine.target !== null && (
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
				{result !== null && (active !== null || people.unread) && <p className="ra-status">{active !== null ? t.reply.replacing : unreadNotice(t, people)}</p>}
				{analysis !== null && state !== null && active === null && <BehindPart t={t} state={state} />}
			</div>
			<div className="ra-scroll">
				{(asker.id !== 0 || profile !== undefined) && (
					<AskerPart
						t={t}
						profile={profile}
						items={state?.openItems.filter((item) => item.profileUserId === asker.id) ?? []}
						name={asker.name}
						summary={profile?.aiSummary ?? (same ? (result?.asker.summary ?? "") : "")}
						onAdd={addContact}
					/>
				)}
				{result !== null && !same && <ResultOwnerPart t={t} name={analysed.name} summary={result.asker.summary} old={people.unread} />}
				{state !== null && state.withheldSummaryIds.length > 0 && (
					<WithheldPart t={t} ids={state.withheldSummaryIds} profiles={state.profiles} onOpen={(userId) => ui.dialog.set({ kind: "contactProfile", userId })} />
				)}
				{result !== null && <ResultParts t={t} result={result} />}
				{result !== null && result.pastedContext !== "" && <PastedContextPart t={t} text={result.pastedContext} />}
				{result !== null && result.drafts.length > 0 && (
					<section className="ra-part" data-id="reply-drafts">
						<h4>{t.reply.drafts}</h4>
						{result.drafts.map((draft, index) =>
							panel.dropped.has(`${analysisId}:${index}`) ? null : (
								<div className="ra-draft" data-state={state?.sentDrafts.has(index) ? "sent" : inComposer?.analysisId === analysisId && inComposer.draftIndex === index ? "composer" : undefined} key={`${analysisId}:${index}`} aria-label={t.reply.draftLabel(index + 1)} role="group">
									{draft.tone !== "" && <p className="muted ra-tone">{draft.tone}</p>}
									<DraftState t={t} sent={state?.sentDrafts.get(index)} inComposer={inComposer?.analysisId === analysisId && inComposer.draftIndex === index} />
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
				{repo !== null && <RepoPromptPart t={t} repo={repo} onAsk={onAskOnMachine} />}
				<ContextBox key={chat.id} t={t} chatId={chat.id} offered={repo !== null} canRun={canRun} deepLeft={deepLeft} onSend={assistant.analyze} />
			</div>
		</section>
	);
}
