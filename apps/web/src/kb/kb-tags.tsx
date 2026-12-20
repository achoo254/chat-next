// Tags: the reader's «Thẻ» section, where each tag opens the documents
// holding it and the owner adds and removes a document's tags and, on a click, gets suggestions (tags the user already
// uses elsewhere whose words are in this document, found on the server
// without AI), and lists of documents with a «Chọn» mode that tags several
// documents at once. Each document is saved with its own request and op id;
// the server trims, drops repeats and keeps at most MAX_TAGS.
import { useState, type FormEvent } from "react";
import { Link } from "../router.tsx";
import { Icon } from "../components/screen-icons.tsx";
import { useServices } from "../messaging/data/services.tsx";
import { DialogHead, Modal, useDomId } from "../messaging/ui/parts.tsx";
import { kbErrorKind, newOpId, type KbDocument } from "./kb-api.ts";
import { DocRow, stateLabel } from "./kb-doc-row.tsx";
import { KEYS, useKb } from "./kb-data.ts";
import { errorText } from "./kb-errors.ts";
import { titleOf, type CollectionTree } from "./kb-model.ts";
import { kbPaths } from "./kb-paths.ts";
import { useKbCopy } from "./use-kb-copy.ts";

/** kb.MaxTags and kb.MaxTagChars on the server. */
export const MAX_TAGS = 32;
export const MAX_TAG_CHARS = 64;

/** A tag as the server keeps it: inner runs of spaces made one, ends trimmed. */
export function cleanTag(tag: string): string {
	return tag.split(/\s+/).filter((part) => part !== "").join(" ");
}

/** current with add appended and remove taken out, case aside; the first spelling of a tag stays. */
export function withTags(current: readonly string[], add: readonly string[], remove: readonly string[]): string[] {
	const removed = new Set(remove.map((t) => cleanTag(t).toLowerCase()));
	const out: string[] = [];
	const seen = new Set<string>();
	for (const tag of [...current, ...add]) {
		const clean = cleanTag(tag);
		const key = clean.toLowerCase();
		if (clean === "" || seen.has(key) || removed.has(key)) continue;
		seen.add(key);
		out.push(clean);
	}
	return out;
}

type Suggestions = { readonly kind: "idle" } | { readonly kind: "loading" } | { readonly kind: "ready"; readonly tags: readonly string[] };

/** The reader's «Thẻ»: read-only unless the document is the user's own and Knowledge takes writes. */
export function TagSection({ document: doc, editable }: { document: KbDocument; editable: boolean }) {
	const copy = useKbCopy();
	const { api, data } = useKb();
	const { toasts } = useServices();
	const inputId = useDomId("kb-tag");
	const [draft, setDraft] = useState("");
	const [busy, setBusy] = useState(false);
	const [note, setNote] = useState("");
	const [suggestions, setSuggestions] = useState<Suggestions>({ kind: "idle" });
	if (!editable && doc.tags.length === 0) return null;

	const save = (next: readonly string[]) => {
		if (next.length > MAX_TAGS) {
			setNote(copy.tags.tooMany(MAX_TAGS));
			return;
		}
		setBusy(true);
		setNote("");
		api.setTags(doc.id, next, newOpId()).then(
			() => {
				setBusy(false);
				data.reload(KEYS.document(doc.id), KEYS.documents);
			},
			(err: unknown) => {
				setBusy(false);
				toasts.show(errorText(kbErrorKind(err), copy));
			},
		);
	};

	const add = (event: FormEvent) => {
		event.preventDefault();
		const tags = draft.split(",").map(cleanTag).filter((t) => t !== "");
		if (tags.length === 0) return;
		if (tags.some((t) => [...t].length > MAX_TAG_CHARS)) {
			setNote(copy.tags.tooLong(MAX_TAG_CHARS));
			return;
		}
		setDraft("");
		save(withTags(doc.tags, tags, []));
	};

	const suggest = () => {
		setSuggestions({ kind: "loading" });
		api.suggestTags(doc.id).then(
			(tags) => setSuggestions({ kind: "ready", tags }),
			(err: unknown) => {
				setSuggestions({ kind: "idle" });
				toasts.show(errorText(kbErrorKind(err), copy));
			},
		);
	};
	const has = new Set(doc.tags.map((t) => t.toLowerCase()));
	const offered = suggestions.kind === "ready" ? suggestions.tags.filter((t) => !has.has(t.toLowerCase())) : [];

	return (
		<section className="kb-side-sec kb-tags-sec" aria-busy={busy}>
			<h3>{copy.tags.title}</h3>
			{doc.tags.length === 0 ? (
				<span className="muted">{copy.tags.none}</span>
			) : (
				<ul className="kb-tags">
					{doc.tags.map((tag) => (
						<li key={tag} className="kb-tag">
							<Link to={kbPaths.tag(tag)} className="kb-tag-link" title={copy.tags.open(tag)}>
								{tag}
							</Link>
							{editable && (
								<button type="button" className="kb-tag-x" aria-label={copy.tags.remove(tag)} title={copy.tags.remove(tag)} disabled={busy} onClick={() => save(withTags(doc.tags, [], [tag]))}>
									<Icon name="x" small />
								</button>
							)}
						</li>
					))}
				</ul>
			)}
			{editable && (
				<>
					<form className="kb-tag-form" onSubmit={add}>
						<label htmlFor={inputId} className="sr-only">
							{copy.tags.add}
						</label>
						<input id={inputId} value={draft} placeholder={copy.tags.addPlaceholder} maxLength={MAX_TAG_CHARS * 4} enterKeyHint="done" onChange={(event) => setDraft(event.target.value)} />
						<button type="submit" className="kb-tag-add" aria-label={copy.tags.add} title={copy.tags.add} disabled={busy || cleanTag(draft) === ""}>
							<Icon name="plus" small />
						</button>
					</form>
					{note !== "" && (
						<p className="note warn" role="alert">
							{note}
						</p>
					)}
					<button type="button" className="kb-tag-suggest" onClick={suggest} disabled={suggestions.kind === "loading"}>
						<Icon name="bulb" small />
						{suggestions.kind === "loading" ? copy.tags.suggesting : copy.tags.suggest}
					</button>
					{suggestions.kind === "ready" &&
						(offered.length === 0 ? (
							<span className="muted">{copy.tags.suggestNone}</span>
						) : (
							<>
								<ul className="kb-tags" aria-label={copy.tags.suggest}>
									{offered.map((tag) => (
										<li key={tag}>
											<button type="button" className="kb-tag kb-tag-offer" aria-label={copy.tags.addSuggested(tag)} disabled={busy} onClick={() => save(withTags(doc.tags, [tag], []))}>
												<Icon name="plus" small />
												{tag}
											</button>
										</li>
									))}
								</ul>
								<span className="muted kb-tag-note">{copy.tags.suggestNote}</span>
							</>
						))}
				</>
			)}
		</section>
	);
}

/**
 * A list of documents. While Knowledge takes writes, «Chọn» turns the rows
 * into checkboxes and a bar offers «Gắn thẻ» for the documents picked.
 */
export function DocRows({ documents, tree, current = "" }: { documents: readonly KbDocument[]; tree: CollectionTree; current?: string }) {
	const copy = useKbCopy();
	const { status, selfId } = useKb();
	const [picking, setPicking] = useState(false);
	const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
	const [tagging, setTagging] = useState(false);
	const own = documents.filter((d) => d.ownerId === selfId);
	const canPick = status.writable && own.length > 0;
	const chosen = own.filter((d) => picked.has(d.id));
	const stop = () => {
		setPicking(false);
		setPicked(new Set());
	};
	const toggle = (id: string) =>
		setPicked((before) => {
			const next = new Set(before);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
	return (
		<div className="kb-rows-wrap">
			{canPick && !picking && (
				<div className="kb-rows-tools">
					<button type="button" className="btn btn-sm" onClick={() => setPicking(true)}>
						{copy.tags.select}
					</button>
				</div>
			)}
			<div className="kb-rows">
				{picking
					? own.map((d) => (
							<label key={d.id} className="kb-row kb-row-pick" data-id="kb-row">
								<input type="checkbox" checked={picked.has(d.id)} aria-label={copy.tags.selectRow(titleOf(d, copy))} onChange={() => toggle(d.id)} />
								<span className="kb-row-pick-body">
									<strong>{titleOf(d, copy)}</strong>
									{d.tags.length > 0 && <span className="kb-row-meta">{d.tags.join(", ")}</span>}
									<span className={d.isPublic ? "kb-row-state public" : "kb-row-state"}>{stateLabel(d, tree, copy)}</span>
								</span>
							</label>
						))
					: documents.map((d) => <DocRow key={d.id} document={d} tree={tree} current={d.id === current} />)}
			</div>
			{picking && (
				<div className="kb-pick-bar" role="toolbar" aria-label={copy.tags.selected(chosen.length)}>
					<span aria-live="polite">{copy.tags.selected(chosen.length)}</span>
					<button type="button" className="btn btn-sm btn-primary" disabled={chosen.length === 0} onClick={() => setTagging(true)}>
						{copy.tags.bulk}
					</button>
					<button type="button" className="btn btn-sm" onClick={stop}>
						{copy.tags.selectDone}
					</button>
				</div>
			)}
			{tagging && (
				<BulkTagDialog
					documents={chosen}
					onClose={() => setTagging(false)}
					onDone={() => {
						setTagging(false);
						stop();
					}}
				/>
			)}
		</div>
	);
}

type Run = { readonly kind: "idle" } | { readonly kind: "running"; readonly done: number } | { readonly kind: "failed"; readonly failed: number; readonly skipped: number };

/** «Gắn thẻ» for the documents picked: tags to add, and the tags they hold to take off. */
export function BulkTagDialog({ documents, onClose, onDone }: { documents: readonly KbDocument[]; onClose: () => void; onDone: () => void }) {
	const copy = useKbCopy();
	const { api, data } = useKb();
	const { toasts } = useServices();
	const id = useDomId("kb-bulk-tags");
	const [draft, setDraft] = useState("");
	const [removing, setRemoving] = useState<ReadonlySet<string>>(new Set());
	const [run, setRun] = useState<Run>({ kind: "idle" });
	const held = withTags(
		documents.flatMap((d) => d.tags),
		[],
		[],
	).sort((a, b) => a.localeCompare(b));
	const adding = draft.split(",").map(cleanTag).filter((t) => t !== "");
	const tooLong = adding.some((t) => [...t].length > MAX_TAG_CHARS);
	const nothing = adding.length === 0 && removing.size === 0;

	const apply = async () => {
		let done = 0;
		let failed = 0;
		let skipped = 0;
		setRun({ kind: "running", done });
		for (const d of documents) {
			const next = withTags(d.tags, adding, [...removing]);
			const same = next.length === d.tags.length && next.every((t, i) => t === d.tags[i]);
			if (next.length > MAX_TAGS) skipped++;
			else if (!same) {
				try {
					await api.setTags(d.id, next, newOpId());
				} catch {
					failed++;
				}
			}
			done++;
			setRun({ kind: "running", done });
		}
		data.reload(KEYS.documents, KEYS.pins, KEYS.documentPrefix);
		if (failed > 0 || skipped > 0) {
			setRun({ kind: "failed", failed, skipped });
			return;
		}
		toasts.show(copy.tags.bulkDone(documents.length));
		onDone();
	};

	const toggle = (tag: string) =>
		setRemoving((before) => {
			const next = new Set(before);
			if (next.has(tag)) next.delete(tag);
			else next.add(tag);
			return next;
		});
	const running = run.kind === "running";
	return (
		<Modal labelledBy={id} onClose={running ? () => undefined : onClose} className="narrow">
			{running ? <DialogHead id={id} title={copy.tags.bulkTitle(documents.length)} /> : <DialogHead id={id} title={copy.tags.bulkTitle(documents.length)} onClose={onClose} />}
			<div className="dlg-body stack">
				<label className="field">
					<span>{copy.tags.bulkAdd}</span>
					<input value={draft} onChange={(event) => setDraft(event.target.value)} disabled={running} enterKeyHint="done" />
					<span className="muted">{copy.tags.bulkAddHint}</span>
				</label>
				{tooLong && (
					<p className="note warn" role="alert">
						{copy.tags.tooLong(MAX_TAG_CHARS)}
					</p>
				)}
				<fieldset className="kb-bulk-remove">
					<legend>{copy.tags.bulkRemove}</legend>
					{held.length === 0 ? (
						<span className="muted">{copy.tags.bulkRemoveNone}</span>
					) : (
						held.map((tag) => (
							<label key={tag} className="kb-check">
								<input type="checkbox" checked={removing.has(tag)} disabled={running} onChange={() => toggle(tag)} />
								<Link to={kbPaths.tag(tag)} className="kb-tag-link" title={copy.tags.open(tag)}>
								{tag}
							</Link>
							</label>
						))
					)}
				</fieldset>
				{run.kind === "running" && <p aria-live="polite">{copy.tags.bulkApplying(run.done, documents.length)}</p>}
				{run.kind === "failed" && (
					<p className="note warn" role="alert">
						{[run.failed > 0 ? copy.tags.bulkFailed(run.failed, documents.length) : "", run.skipped > 0 ? copy.tags.bulkSkipped(run.skipped, MAX_TAGS) : ""].filter((s) => s !== "").join(" ")}
					</p>
				)}
			</div>
			<div className="dlg-foot">
				<button type="button" className="btn" onClick={run.kind === "failed" ? onDone : onClose} disabled={running}>
					{run.kind === "failed" ? copy.tags.selectDone : copy.tags.cancel}
				</button>
				<button type="button" className="btn btn-primary" onClick={() => void apply()} disabled={running || nothing || tooLong || run.kind === "failed"}>
					{copy.tags.bulkApply}
				</button>
			</div>
		</Modal>
	);
}
