// «Nguồn kiến trúc» (ADR 0042), shown in Knowledge › Nguồn dữ liệu: the
// machine that reads the architecture sources (the one reading «Tình báo» is
// suggested, but nothing is saved until the user picks), the seed keywords
// of its source scout, a Telegram channel added by hand, and every source
// with its state, how it reads, its trial's kept ratio and the latest
// decision on it: who made it (the Advisor or the user), how sure the
// Advisor was and why. The Advisor decides by itself; the buttons only
// override it when the user wants. Loaded with its styles only when the page
// opens.
import { useEffect, useId, useState, type FormEvent } from "react";
import { KbError, kbErrorKind } from "../kb/kb-api.ts";
import { kbArchSourcesClient, type KbArchDecisionName, type KbArchSource, type KbArchSourceList } from "../kb/kb-arch-sources-api.ts";
import { errorText } from "../kb/kb-errors.ts";
import { nowSeconds, relativeTime } from "../kb/kb-model.ts";
import { useKbCopy } from "../kb/use-kb-copy.ts";
import { useI18n } from "../i18n/i18n.tsx";
import { useServices } from "../messaging/data/services.tsx";
import { AGENT_ARCH_READER } from "../machines/agent-version.ts";
import { readerOptions, type ReaderOption } from "../machines/intel-sources-model.ts";
import { useHub, useHubPresence, useMachineViews, useNow } from "../machines/use-machines.ts";
import {
	addKeyword,
	confidenceOf,
	decisionOf,
	keptPercent,
	overrideChoices,
	readErrorText,
	readShown,
	removeKeyword,
	sortSources,
	sourceName,
	suggestedReader,
	telegramRef,
	type KeywordRefusal,
} from "./architecture-model.ts";
import type { ArchitectureCopy } from "./copy-vi.ts";
import { useArchitectureCopy } from "./use-architecture-copy.ts";
import "../machines/machines.css";
import "./architecture.css";

type Load = { readonly kind: "loading" } | { readonly kind: "error"; readonly error: KbError } | { readonly kind: "ready"; readonly list: KbArchSourceList };

/** Runs a change of the list, saying in plain words why it failed; true when it went through. */
type Run = (change: () => Promise<KbArchSourceList>) => Promise<boolean>;

export default function ArchitectureSourcesPanel() {
	const copy = useArchitectureCopy();
	const c = copy.panel;
	const kbCopy = useKbCopy();
	const { transport } = useServices();
	const api = kbArchSourcesClient(transport);
	const [load, setLoad] = useState<Load>({ kind: "loading" });
	const [attempt, setAttempt] = useState(0);
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);

	useEffect(() => {
		let live = true;
		api.list().then(
			(list) => live && setLoad({ kind: "ready", list }),
			(err: unknown) => live && setLoad({ kind: "error", error: err instanceof KbError ? err : new KbError("other") }),
		);
		return () => {
			live = false;
		};
	}, [api, attempt]);

	if (load.kind === "loading") return <p className="muted" role="status" aria-busy="true" />;
	if (load.kind === "error") {
		return (
			<p className="note" role="alert">
				{c.loadFailed}{" "}
				<button type="button" className="btn btn-ghost" onClick={() => setAttempt((n) => n + 1)}>
					{c.retry}
				</button>
			</p>
		);
	}
	const run: Run = async (change) => {
		setBusy(true);
		setError("");
		try {
			const list = await change();
			setLoad({ kind: "ready", list });
			return true;
		} catch (err) {
			setError(errorText(kbErrorKind(err), kbCopy));
			return false;
		} finally {
			setBusy(false);
		}
	};
	const list = load.list;
	return (
		<div className="arch-sources" data-id="arch-sources">
			<p className="muted">{c.hint}</p>
			<ReaderPicker list={list} busy={busy} copy={copy} onPick={(machineId) => void run(() => api.setReader(machineId))} />
			<Keywords list={list} busy={busy} copy={copy} onSave={(keywords) => run(() => api.setKeywords(keywords))} />
			<AddSource busy={busy} copy={copy} onAdd={(ref, title) => run(() => api.add({ kind: "telegram", ref, title }))} />
			{error !== "" && (
				<small className="mx-error" role="alert">
					{error}
				</small>
			)}
			<SourceList list={list} busy={busy} copy={copy} onOverride={(id, decision) => void run(() => api.override(id, decision))} />
		</div>
	);
}

/** «Máy đọc kiến trúc»: the machines of the account, those that cannot read greyed with the reason. */
function ReaderPicker({ list, busy, copy, onPick }: { list: KbArchSourceList; busy: boolean; copy: ArchitectureCopy; onPick: (machineId: number) => void }) {
	const c = copy.panel;
	const kbCopy = useKbCopy();
	const hub = useHub();
	useHubPresence(hub);
	const views = useMachineViews(hub, useNow());
	const options = readerOptions(views, AGENT_ARCH_READER);
	const id = useId();
	const { reader, suggested } = suggestedReader(list);
	const shown = reader?.machineId ?? 0;
	// The chosen or suggested machine shows even when the directory no longer lists it.
	const listed: ReaderOption[] =
		reader !== null && !options.some((o) => o.machineId === reader.machineId) ? [...options, { machineId: reader.machineId, name: reader.name, blocked: "offline" }] : options;
	const label = (o: ReaderOption) => (o.blocked === undefined ? o.name : `${o.name} (${c.blocked[o.blocked]})`);
	let status: string;
	if (reader === null) status = c.readerNone;
	else if (suggested) status = c.suggested(reader.name);
	else if (reader.gone) status = c.readerGone(reader.name);
	else status = reader.seenAt === 0 ? c.readerNever : c.readerSeen(relativeTime(reader.seenAt, nowSeconds(), kbCopy));
	const warn = reader === null || suggested || reader.gone;
	return (
		<div className="mx-intel-reader" data-id="arch-reader">
			<label htmlFor={id}>
				<b>{c.reader}</b>
			</label>
			<select id={id} className="input" value={shown} disabled={busy} onChange={(event) => onPick(Number(event.target.value))}>
				<option value={0}>{c.noReader}</option>
				{listed.map((o) => (
					<option key={o.machineId} value={o.machineId} disabled={o.blocked !== undefined && o.machineId !== shown}>
						{label(o)}
					</option>
				))}
			</select>
			<small className="muted">{c.readerHint}</small>
			<small className={warn ? "arch-source-warn" : "muted"} role="status">
				{status}
			</small>
			{suggested && reader !== null && (
				<button type="button" className="btn btn-sm" disabled={busy} onClick={() => onPick(reader.machineId)}>
					{c.save}
				</button>
			)}
		</div>
	);
}

/** «Từ khoá tìm nguồn»: saved on the server at each change. */
function Keywords({ list, busy, copy, onSave }: { list: KbArchSourceList; busy: boolean; copy: ArchitectureCopy; onSave: (keywords: readonly string[]) => Promise<boolean> }) {
	const c = copy.panel;
	const id = useId();
	const [draft, setDraft] = useState("");
	const [refused, setRefused] = useState<KeywordRefusal | null>(null);
	const submit = (event: FormEvent) => {
		event.preventDefault();
		const next = addKeyword(list.keywords, draft, list.maxKeywords);
		if ("refused" in next) {
			setRefused(next.refused);
			return;
		}
		setRefused(null);
		void onSave(next.keywords).then((ok) => ok && setDraft(""));
	};
	const full = list.keywords.length >= list.maxKeywords;
	return (
		<section aria-labelledby={`${id}-title`} data-id="arch-keywords">
			<h3 id={`${id}-title`}>
				{c.keywords} <small className="muted">{c.keywordsCount(list.keywords.length, list.maxKeywords)}</small>
			</h3>
			<p className="muted">{c.keywordsHint(list.maxKeywords)}</p>
			{list.keywords.length === 0 ? (
				<p className="muted">{c.keywordsNone}</p>
			) : (
				<ul className="arch-keywords" aria-label={c.keywords}>
					{list.keywords.map((word, index) => (
						<li key={word} className="kb-tag">
							{word}
							<button type="button" className="kb-tag-x" aria-label={c.keywordRemove(word)} disabled={busy} onClick={() => void onSave(removeKeyword(list.keywords, index))}>
								×
							</button>
						</li>
					))}
				</ul>
			)}
			<form onSubmit={submit}>
				<input
					id={`${id}-input`}
					className="input"
					aria-label={c.keywordInput}
					placeholder={c.keywordInput}
					value={draft}
					disabled={full}
					onChange={(event) => {
						setDraft(event.target.value);
						setRefused(null);
					}}
				/>
				<button type="submit" className="btn btn-sm" disabled={busy || full}>
					{c.keywordAdd}
				</button>
			</form>
			{(refused !== null || full) && (
				<small className="arch-source-warn" role="status">
					{c.keywordRefused[refused ?? "full"]}
				</small>
			)}
		</section>
	);
}

/** «Thêm nguồn»: a public Telegram channel by name or t.me link; other kinds come later. */
function AddSource({ busy, copy, onAdd }: { busy: boolean; copy: ArchitectureCopy; onAdd: (ref: string, title: string) => Promise<boolean> }) {
	const c = copy.panel;
	const { toasts } = useServices();
	const id = useId();
	const [ref, setRef] = useState("");
	const [title, setTitle] = useState("");
	const [invalid, setInvalid] = useState(false);
	const submit = (event: FormEvent) => {
		event.preventDefault();
		const name = telegramRef(ref);
		if (name === null) {
			setInvalid(true);
			return;
		}
		setInvalid(false);
		void onAdd(name, title.trim()).then((ok) => {
			if (!ok) return;
			setRef("");
			setTitle("");
			toasts.show(c.added);
		});
	};
	return (
		<section aria-labelledby={`${id}-title`} data-id="arch-add">
			<h3 id={`${id}-title`}>{c.add}</h3>
			<p className="muted">{c.addHint}</p>
			<form onSubmit={submit}>
				<input
					className="input"
					aria-label={c.addInput}
					placeholder="@ten_kenh"
					value={ref}
					aria-invalid={invalid || undefined}
					onChange={(event) => {
						setRef(event.target.value);
						setInvalid(false);
					}}
				/>
				<input className="input" aria-label={c.addTitle} placeholder={c.addTitle} value={title} maxLength={120} onChange={(event) => setTitle(event.target.value)} />
				<button type="submit" className="btn btn-sm" disabled={busy || ref.trim() === ""}>
					{c.addSubmit}
				</button>
			</form>
			{invalid && (
				<small className="mx-error" role="alert">
					{c.addInvalid}
				</small>
			)}
		</section>
	);
}

function SourceList({ list, busy, copy, onOverride }: { list: KbArchSourceList; busy: boolean; copy: ArchitectureCopy; onOverride: (id: number, decision: KbArchDecisionName) => void }) {
	const c = copy.panel;
	if (list.sources.length === 0) return <p className="muted">{c.empty}</p>;
	const hasReader = list.reader !== null && !list.reader.gone;
	return (
		<ul className="mx-contact-rows" aria-label={c.listLabel}>
			{sortSources(list.sources).map((source) => (
				<SourceRow key={source.id} source={source} hasReader={hasReader} busy={busy} copy={copy} onOverride={(decision) => onOverride(source.id, decision)} />
			))}
		</ul>
	);
}

function SourceRow({ source, hasReader, busy, copy, onOverride }: { source: KbArchSource; hasReader: boolean; busy: boolean; copy: ArchitectureCopy; onOverride: (decision: KbArchDecisionName) => void }) {
	const c = copy.panel;
	const kbCopy = useKbCopy();
	const { locale } = useI18n();
	const now = nowSeconds();
	const name = sourceName(source);
	const read = readShown(source, hasReader);
	const decision = decisionOf(source);
	const p = confidenceOf(source);
	const percent = keptPercent(source);
	const reading = source.state === "trial" || source.state === "active";
	return (
		<li className="mx-contact" data-source={source.id}>
			<div className="mx-contact-main">
				<div className="mx-contact-name">
					<b>{name}</b>
					{source.kind !== null && <span className="mx-tag">{c.kind[source.kind]}</span>}
					{source.state !== null && <span className={source.state === "rejected" || source.state === "dropped" ? "mx-tag" : "mx-tag warn"}>{c.state[source.state]}</span>}
					{source.addedByOwner && <span className="mx-tag">{c.addedByOwner}</span>}
				</div>
				{read !== null && (
					<small className={read === "ok" ? "muted" : "arch-source-warn"} data-read={read}>
						{c.read[read]}
						{read !== "ok" && source.error !== "" && `: ${readErrorText(source.error, copy)}`}
					</small>
				)}
				<span className="arch-source-meta">
					{reading && <span>{percent === null ? c.keptNone : c.kept(source.kept, source.seen, percent)}</span>}
					{source.trialSince !== 0 && <span>{c.trialSince(relativeTime(source.trialSince, now, kbCopy))}</span>}
					{source.score !== null && <span>{c.score(source.score)}</span>}
				</span>
				{decision !== null && (
					<span className="arch-decision" data-decision={decision}>
						<span>
							{c.decisionLog}: <b>{c.decision[decision]}</b>
						</span>
						{source.decidedBy !== null && <span>{c.decider[source.decidedBy]}</span>}
						{p !== null && <span>{c.confidence(p)}</span>}
						{source.decidedAt !== 0 && <span className="muted">{relativeTime(source.decidedAt, now, kbCopy)}</span>}
						{source.decisionReason !== "" && <span className="arch-decision-reason">{source.decisionReason}</span>}
						{decision === "later" && source.nextAskAt !== 0 && (
							<span className="muted">{c.askedLater(source.askCount, new Date(source.nextAskAt * 1000).toLocaleDateString(locale))}</span>
						)}
					</span>
				)}
			</div>
			<div className="mx-contact-acts">
				{overrideChoices(source).map((choice) => (
					<button key={choice} type="button" className="btn btn-sm" disabled={busy} aria-label={c.overrideFor(c.override[choice], name)} onClick={() => onOverride(choice)}>
						{c.override[choice]}
					</button>
				))}
			</div>
		</li>
	);
}
