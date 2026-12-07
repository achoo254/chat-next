// «Trí nhớ AI» (approved mockup Memory.dc.html): what the user's AI in Chat
// remembered, one private note per topic, in two groups (every chat, one
// chat), each with how many facts it holds; pausing the memory, letting AI
// keep sensitive topics, deleting a topic or all of them. An undo link from
// Chat (?undo=<token>) shows a card that takes that write back only when its
// button is pressed; the token leaves the address at once, so a reload or a
// copied link never shows it again. «Kiểm tra trí nhớ» runs in the AI's
// session when the user asks it (kb_memory_review, kb_memory_apply): the page
// says how to start it, and its undo link (?undo=<token>&review=1) takes the
// whole batch back. Each topic names where it is true (everywhere, one
// repository, one machine, one chat, ADR 0040) and the list filters by it.
// Under the topics: «AI ghi» with its on/off switch and «Tài liệu ẩn với AI»
// (kb-memory-inbox.tsx), then «Máy đồng bộ trí nhớ», the machines syncing it
// (kb-memory-machines.tsx).
import { useEffect, useId, useState } from "react";
import { useServices } from "../messaging/data/services.tsx";
import { Link, paths } from "../router.tsx";
import { KbError, kbErrorKind, newOpId, type KbErrorKind, type KbMemory, type KbMemorySettings, type KbMemoryTopic } from "./kb-api.ts";
import { KEYS, useKb } from "./kb-data.ts";
import { ConfirmDialog } from "./kb-dialogs.tsx";
import { errorText } from "./kb-errors.ts";
import { PageHead } from "./kb-page-head.tsx";
import { kbPaths } from "./kb-paths.ts";
import { nowSeconds, relativeTime, titleOf } from "./kb-model.ts";
import { ErrorState, LoadingState } from "./kb-states.tsx";
import { AiInbox, HiddenFromAi } from "./kb-memory-inbox.tsx";
import { MemoryMachines } from "./kb-memory-machines.tsx";
import { ALL_SCOPES, GENERAL_SCOPE, matchesScope, scopeOf, scopeOptions, shortRepo, type MemoryScope, type ScopeFilter } from "./kb-memory-scope.ts";
import type { KbCopy } from "./copy-vi.ts";
import { useKbCopy } from "./use-kb-copy.ts";

const UNDO_PARAM = "undo";
/** Set on the undo link of a memory check: the token takes a whole batch back. */
const REVIEW_PARAM = "review";

type Load = { readonly kind: "loading" } | { readonly kind: "error"; readonly error: KbError } | { readonly kind: "ready"; readonly memory: KbMemory };
type Confirm = { readonly kind: "one"; readonly topic: KbMemoryTopic } | { readonly kind: "all" } | null;

export function MemoryPage() {
	const copy = useKbCopy();
	const { api, data, status } = useKb();
	const { toasts } = useServices();
	const [token] = useState(() => new URLSearchParams(window.location.search).get(UNDO_PARAM) ?? "");
	const [review] = useState(() => new URLSearchParams(window.location.search).get(REVIEW_PARAM) === "1");
	const [load, setLoad] = useState<Load>({ kind: "loading" });
	const [attempt, setAttempt] = useState(0);
	const [confirm, setConfirm] = useState<Confirm>(null);
	const [scope, setScope] = useState<ScopeFilter>(ALL_SCOPES);
	const scopeId = useId();

	useEffect(() => {
		if (token === "") return;
		const url = new URL(window.location.href);
		url.searchParams.delete(UNDO_PARAM);
		url.searchParams.delete(REVIEW_PARAM);
		window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
	}, [token]);

	useEffect(() => {
		let live = true;
		api.memory().then(
			(memory) => live && setLoad({ kind: "ready", memory }),
			(err: unknown) => live && setLoad((now) => (now.kind === "ready" ? now : { kind: "error", error: err instanceof KbError ? err : new KbError("other") })),
		);
		return () => {
			live = false;
		};
	}, [api, attempt]);
	const reload = () => setAttempt((n) => n + 1);

	const memory = load.kind === "ready" ? load.memory : null;
	const change = (next: Partial<KbMemorySettings>) => {
		if (memory === null) return;
		const before: KbMemorySettings = { paused: memory.paused, sensitive: memory.sensitive };
		const patch = (settings: KbMemorySettings) => setLoad((now) => (now.kind === "ready" ? { kind: "ready", memory: { ...now.memory, ...settings } } : now));
		patch({ ...before, ...next });
		api.setMemorySettings(next, newOpId()).then(patch, () => {
			patch(before);
			toasts.show(copy.memory.saveFailed);
		});
	};

	const run = async () => {
		const target = confirm;
		if (target === null) return;
		try {
			if (target.kind === "one") {
				await api.trashDocument(target.topic.document.id, newOpId());
				toasts.show(copy.memory.deleted(target.topic.document.title));
			} else {
				toasts.show(copy.memory.forgot(await api.forgetMemory(newOpId())));
			}
			data.reload(KEYS.documents, KEYS.trash);
			reload();
		} catch (err) {
			toasts.show(errorText(kbErrorKind(err), copy));
			throw err;
		}
	};

	const writable = status.writable;
	const onDelete = writable ? (topic: KbMemoryTopic) => setConfirm({ kind: "one", topic }) : null;
	const topics = memory?.topics ?? [];
	const options = scopeOptions(topics);
	// A filter whose repository or machine is gone (its last topic deleted) falls back to every topic.
	const filter = scope === ALL_SCOPES || scope === GENERAL_SCOPE || options.some((o) => o.value === scope) ? scope : ALL_SCOPES;
	const shown = topics.filter((t) => matchesScope(t, filter));
	const picked = options.find((o) => o.value === filter);
	return (
		<div className="kb-page kb-memory">
			<PageHead
				title={copy.memory.title}
				lede={copy.memory.lede}
				actions={
					memory !== null && writable ? (
						<button type="button" className="btn" aria-pressed={memory.paused} onClick={() => change({ paused: !memory.paused })}>
							{memory.paused ? copy.memory.resume : copy.memory.pause}
						</button>
					) : undefined
				}
			/>
			{token !== "" && writable && <UndoCard token={token} review={review} copy={copy} onUndone={reload} />}
			{load.kind === "loading" && <LoadingState />}
			{load.kind === "error" && <ErrorState error={load.error} onRetry={reload} />}
			{memory !== null && (
				<>
					{memory.paused && (
						<p className="note warn" role="status">
							{copy.memory.paused}
						</p>
					)}
					{!memory.paused && memory.topics.length > 0 && (
						<p className="muted kb-memory-check">
							<strong>{copy.memory.check}</strong> {copy.memory.checkHint}
						</p>
					)}
					<label className="kb-switch-row">
						<span className="grow">
							<strong>{copy.memory.sensitive}</strong>
							<span className="muted">{copy.memory.sensitiveHint}</span>
						</span>
						<input type="checkbox" role="switch" checked={memory.sensitive} disabled={!writable} onChange={() => change({ sensitive: !memory.sensitive })} />
					</label>
					{memory.topics.length === 0 ? (
						<p className="muted kb-memory-empty">{copy.memory.empty}</p>
					) : (
						<>
							<label className="kb-memory-filter" htmlFor={scopeId}>
								<span>{copy.memory.scope}</span>
								<select id={scopeId} className="input" value={filter} onChange={(event) => setScope(event.target.value)}>
									<option value={ALL_SCOPES}>{copy.memory.scopeAll}</option>
									<option value={GENERAL_SCOPE}>{copy.memory.general}</option>
									{options.map((o) => (
										<option key={o.value} value={o.value}>
											{scopeLabel(o.scope, copy)}
										</option>
									))}
								</select>
							</label>
							{filter === ALL_SCOPES ? (
								<>
									<TopicGroup title={copy.memory.general} hint={copy.memory.generalHint} topics={topics.filter((t) => scopeOf(t).kind === "general")} copy={copy} onDelete={onDelete} />
									{options.length > 0 && (
										<TopicGroup title={copy.memory.scoped} hint={copy.memory.scopedHint} topics={topics.filter((t) => t.repo !== "" || t.machine !== "")} copy={copy} onDelete={onDelete} />
									)}
									<TopicGroup title={copy.memory.chats} hint={copy.memory.chatsHint} topics={topics.filter((t) => scopeOf(t).kind === "chat")} copy={copy} onDelete={onDelete} />
								</>
							) : (
								<TopicGroup
									title={picked === undefined ? copy.memory.general : scopeLabel(picked.scope, copy)}
									hint={picked === undefined ? copy.memory.generalHint : copy.memory.scopedHint}
									topics={shown}
									copy={copy}
									onDelete={onDelete}
								/>
							)}
							{writable && (
								<div className="kb-memory-foot">
									<button type="button" className="btn btn-danger" onClick={() => setConfirm({ kind: "all" })}>
										{copy.memory.forget}
									</button>
								</div>
							)}
						</>
					)}
				</>
			)}
			<AiInbox />
			<HiddenFromAi />
			<MemoryMachines />
			{confirm !== null && (
				<ConfirmDialog
					title={confirm.kind === "one" ? copy.memory.deleteTitle(confirm.topic.document.title) : copy.memory.forgetTitle}
					body={confirm.kind === "one" ? copy.memory.deleteBody : copy.memory.forgetBody}
					confirm={confirm.kind === "one" ? copy.memory.delete : copy.memory.forget}
					cancel={copy.common.cancel}
					onConfirm={run}
					onClose={() => setConfirm(null)}
				/>
			)}
		</div>
	);
}

function TopicGroup({
	title,
	hint,
	topics,
	copy,
	onDelete,
}: {
	title: string;
	hint: string;
	topics: readonly KbMemoryTopic[];
	copy: KbCopy;
	onDelete: ((topic: KbMemoryTopic) => void) | null;
}) {
	return (
		<section className="kb-memory-group">
			<h2>
				{title} <span className="kb-count">{topics.length}</span>
			</h2>
			<p className="muted">{hint}</p>
			{topics.length === 0 ? (
				<p className="muted">{copy.memory.groupEmpty}</p>
			) : (
				<ul className="kb-memory-list">
					{topics.map((topic) => (
						<li key={topic.document.id} className="kb-memory-row">
							<div className="grow">
								<Link to={kbPaths.doc(topic.document.id)} className="kb-memory-title">
									{titleOf(topic.document, copy)}
								</Link>
								{topic.summary !== "" && <p className="kb-memory-summary">{topic.summary}</p>}
								<span className="muted kb-memory-meta">
									<span className="kb-tag kb-memory-scope">{scopeLabel(scopeOf(topic), copy)}</span>{" "}
									{copy.memory.items(topic.items)}
									{topic.chatId !== 0 && (
										<>
											{" · "}
											<Link to={paths.chat(topic.chatId)}>{copy.memory.chat(`#${topic.chatId}`)}</Link>
										</>
									)}
									{topic.sensitive && ` · ${copy.memory.sensitiveBadge}`}
									{` · ${relativeTime(topic.document.updatedAt, nowSeconds(), copy)}`}
								</span>
							</div>
							{onDelete !== null && (
								<button type="button" className="btn btn-sm" onClick={() => onDelete(topic)}>
									{copy.memory.delete}
								</button>
							)}
						</li>
					))}
				</ul>
			)}
		</section>
	);
}

/** What a topic's scope reads as: «Chung», «Repo owner/name», «Máy <name>» or «Hội thoại». */
export function scopeLabel(scope: MemoryScope, copy: KbCopy): string {
	switch (scope.kind) {
		case "general":
			return copy.memory.general;
		case "repo":
			return copy.memory.scopeRepo(shortRepo(scope.repo));
		case "machine":
			return copy.memory.scopeMachine(scope.machine);
		case "chat":
			return copy.memory.scopeChat;
	}
}

function undoFailure(kind: KbErrorKind, copy: KbCopy, review: boolean): { text: string; retry: boolean } {
	switch (kind) {
		case "undo_expired":
			return { text: copy.memory.undoExpired, retry: false };
		case "undo_used":
			return { text: review ? copy.memory.reviewUndoUsed : copy.memory.undoUsed, retry: false };
		case "undo_stale":
			return { text: review ? copy.memory.reviewUndoStale : copy.memory.undoStale, retry: false };
		case "not_found":
			return { text: copy.memory.undoInvalid, retry: false };
		default:
			return { text: copy.memory.undoFailed, retry: true };
	}
}

type UndoState = { readonly kind: "idle" } | { readonly kind: "working" } | { readonly kind: "done"; readonly text: string; readonly ok: boolean; readonly retry: boolean };

/**
 * Opening the page never undoes anything: only the button sends the token. `review`: the token is a memory check's,
 * which takes all the topics of that check back at once.
 */
function UndoCard({ token, review, copy, onUndone }: { token: string; review: boolean; copy: KbCopy; onUndone: () => void }) {
	const { api, data } = useKb();
	const [state, setState] = useState<UndoState>({ kind: "idle" });
	const [opId] = useState(newOpId);
	const [closed, setClosed] = useState(false);
	if (closed) return null;
	const undo = () => {
		setState({ kind: "working" });
		api.undoMemory(token, opId).then(
			(result) => {
				const text = review ? copy.memory.reviewUndone : result.trashed ? copy.memory.undoTrashed : copy.memory.undoReverted;
				setState({ kind: "done", text, ok: true, retry: false });
				data.reload(KEYS.documents, KEYS.trash, KEYS.document(result.documentId));
				onUndone();
			},
			(err: unknown) => setState({ kind: "done", ok: false, ...undoFailure(kbErrorKind(err), copy, review) }),
		);
	};
	const canUndo = state.kind === "idle" || state.kind === "working" || (state.kind === "done" && state.retry);
	return (
		<section className={state.kind === "done" && !state.ok ? "kb-undo-card warn" : "kb-undo-card"} aria-label={review ? copy.memory.reviewUndoTitle : copy.memory.undoTitle}>
			<div className="grow">
				<strong>{review ? copy.memory.reviewUndoTitle : copy.memory.undoTitle}</strong>
				<span role="status">{state.kind === "done" ? state.text : review ? copy.memory.reviewUndoText : copy.memory.undoText}</span>
			</div>
			{canUndo && (
				<button type="button" className="btn" disabled={state.kind === "working"} onClick={undo}>
					{state.kind === "working" ? copy.memory.undoing : copy.memory.undo}
				</button>
			)}
			<button type="button" className="btn" onClick={() => setClosed(true)}>
				{copy.common.close}
			</button>
		</section>
	);
}
