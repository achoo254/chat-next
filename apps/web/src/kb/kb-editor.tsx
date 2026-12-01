// Editing a note or a process (approved mockups Editor.dc.html and
// States.dc.html), loaded on demand in a chunk of its own: TipTap with the
// knowledge base's Markdown (kb-md-doc.ts, kb-editor-schema.ts). A document
// the editor cannot keep whole opens as its Markdown text instead, so opening
// and saving never loses anything.
//
// Every change is kept on this device at once and sent a moment later from
// the version it was made from (kb-autosave.ts). Another device's newer
// version is never overwritten: the banner offers to keep both, take the
// other copy, or compare and merge. Without network the edit waits here and
// goes up when the network is back; signed in as someone else, it never goes.
import { Editor } from "@tiptap/core";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Icon } from "../components/screen-icons.tsx";
import { useServices } from "../messaging/data/services.tsx";
import { BackLink, Link, navigate, paths } from "../router.tsx";
import { kbErrorKind, newOpId, type KbDocument, type KbDocumentView } from "./kb-api.ts";
import { DocumentSaver, type SaveState } from "./kb-autosave.ts";
import { KEYS, useDocument, useKb } from "./kb-data.ts";
import { draftStore, type KbDraft } from "./kb-drafts.ts";
import { EditorToolbar } from "./kb-editor-toolbar.tsx";
import { editorExtensions } from "./kb-editor-schema.ts";
import { errorText } from "./kb-errors.ts";
import { resolveWikilinks, type MarkdownContext } from "./kb-markdown.tsx";
import { docToMarkdown, markdownToDoc, roundTrips } from "./kb-md-doc.ts";
import { clockTime, MergePanel, type TheirCopy } from "./kb-merge.tsx";
import { kbPaths } from "./kb-paths.ts";
import { ErrorState, LoadingState, StatePanel } from "./kb-states.tsx";
import type { KbCopy } from "./copy-vi.ts";
import { useKbCopy } from "./use-kb-copy.ts";

/** Kinds written in Chat; the imported ones stay read-only here for now (kb.proto). */
const EDITABLE_KINDS = new Set(["note", "process"]);
/** How long typing pauses before the editor's document is written as Markdown. */
const CONVERT_DELAY = 250;

interface Opening {
	readonly view: KbDocumentView | null;
	readonly draft: KbDraft | null;
}

/**
 * The editor of document `id`, or of a new note when id is null (its
 * collection and an unsent draft from the query). It keeps the document it
 * opened: a new note getting its id changes the address, not the editor.
 */
export default function KbEditor({ id }: { id: string | null }) {
	const [openedId] = useState(id);
	return openedId === null ? <NewNote /> : <ExistingDocument id={openedId} />;
}

function query(name: string): string {
	return new URLSearchParams(window.location.search).get(name) ?? "";
}

function NewNote() {
	const { selfId } = useKb();
	const [opening, setOpening] = useState<Opening | null>(null);
	const [draftKey] = useState(() => query("draft"));
	useEffect(() => {
		let live = true;
		const done = (draft: KbDraft | null) => {
			if (!live) return;
			// A draft of a note that exists since edits that note.
			if (draft !== null && draft.documentId !== "") navigate(kbPaths.edit(draft.documentId), { replace: true });
			else setOpening({ view: null, draft });
		};
		if (draftKey === "") done(null);
		else draftStore().get(selfId, draftKey).then(done, () => done(null));
		return () => {
			live = false;
		};
	}, [selfId, draftKey]);
	if (opening === null) return <LoadingState />;
	return <EditorBody opening={opening} collectionId={opening.draft?.collectionId ?? query("c")} />;
}

function ExistingDocument({ id }: { id: string }) {
	const copy = useKbCopy();
	const { data, selfId, status } = useKb();
	const view = useDocument(id);
	const [draft, setDraft] = useState<{ readonly value: KbDraft | null } | null>(null);
	useEffect(() => {
		let live = true;
		draftStore()
			.get(selfId, id)
			.then(
				(value) => live && setDraft({ value }),
				() => live && setDraft({ value: null }),
			);
		return () => {
			live = false;
		};
	}, [selfId, id]);
	if (view.status === "loading" || draft === null) return <LoadingState onRetry={() => data.reload(KEYS.document(id))} />;
	if (view.status === "error") return <ErrorState error={view.error} onRetry={() => data.reload(KEYS.document(id))} />;
	const doc = view.value.document;
	if (doc.ownerId !== selfId || !EDITABLE_KINDS.has(doc.kind) || doc.file !== null || !status.writable) {
		const text = doc.ownerId !== selfId ? copy.errors.forbidden : !status.writable ? copy.states.migratingBody : copy.editor.readOnlyKind;
		return (
			<div className="kb-editor">
				<StatePanel title={doc.title} body={text} action={<Link to={kbPaths.doc(doc.id)}>{copy.editor.back}</Link>} />
			</div>
		);
	}
	return <EditorBody opening={{ view: view.value, draft: draft.value }} collectionId={doc.collectionId} />;
}

function statusText(state: SaveState, copy: KbCopy): string {
	switch (state.kind) {
		case "saved":
			return copy.editor.status.saved;
		case "saving":
			return copy.editor.status.saving;
		case "local":
			return state.offline ? copy.editor.status.offline : copy.editor.status.local;
		case "refused":
			return copy.editor.status.refused(errorText(state.error, copy));
		case "conflict":
		case "wrong-account":
			return copy.editor.status.local;
	}
}

type Mode = "rich" | "markdown";

function EditorBody({ opening, collectionId }: { opening: Opening; collectionId: string }) {
	const copy = useKbCopy();
	const { api, data, selfId } = useKb();
	const { toasts } = useServices();
	const view = opening.view;
	const doc = view?.document ?? null;
	const startTitle = opening.draft?.title ?? doc?.title ?? "";
	const startMarkdown = opening.draft?.markdown ?? view?.markdown ?? "";
	const [title, setTitle] = useState(startTitle);
	const [mode, setMode] = useState<Mode>(() => (roundTrips(startMarkdown) ? "rich" : "markdown"));
	const [lossyNote, setLossyNote] = useState(() => !roundTrips(startMarkdown));
	const [markdown, setMarkdown] = useState(startMarkdown);
	/** null until the saver reports a change: its own state then. */
	const [reported, setSaveState] = useState<SaveState | null>(null);
	const [editor, setEditor] = useState<Editor | null>(null);
	const [theirs, setTheirs] = useState<TheirCopy | null>(null);
	const [merging, setMerging] = useState(false);
	const [keepFailed, setKeepFailed] = useState(false);
	const [current, setCurrent] = useState<KbDocument | null>(doc);
	/** The user's copy as it stands, for the merge view. */
	const [live, setLive] = useState(startMarkdown);
	/** The document «Giữ cả hai bản» made of the user's copy. */
	const [copyId, setCopyId] = useState("");
	const host = useRef<HTMLDivElement>(null);
	const text = useRef({ title: startTitle, markdown: startMarkdown });
	const copyOp = useRef(newOpId());

	const [saver] = useState(
		() =>
			new DocumentSaver({
				api,
				store: draftStore(),
				userId: selfId,
				document: doc,
				title: startTitle,
				markdown: startMarkdown,
				baseVersion: opening.draft?.baseVersion ?? doc?.version ?? 0,
				serverTitle: doc?.title ?? "",
				serverMarkdown: view?.markdown ?? "",
				collectionId,
				lang: doc?.lang ?? (copy.locale.startsWith("en") ? "en" : "vi"),
				draftKey: opening.draft?.key,
				onState: setSaveState,
				onSaved: (saved) => {
					setCurrent(saved);
					data.reload(KEYS.documents, KEYS.document(saved.id));
					if (doc === null && window.location.pathname !== kbPaths.edit(saved.id)) navigate(kbPaths.edit(saved.id), { replace: true });
				},
			}),
	);
	const saveState = reported ?? saver.current();

	const change = (next: { title?: string; markdown?: string }) => {
		text.current = { ...text.current, ...next };
		if (next.markdown !== undefined) setLive(next.markdown);
		saver.change(text.current.title, text.current.markdown);
	};

	// The draft is kept when the tab hides or closes; the session is checked again when it shows or the network is back.
	useEffect(() => {
		const keep = () => {
			saver.keepDraft().then(
				() => setKeepFailed(false),
				() => setKeepFailed(true),
			);
		};
		const onVisibility = () => {
			if (document.visibilityState === "hidden") keep();
			else saver.recheck();
		};
		const onOnline = () => saver.recheck();
		window.addEventListener("pagehide", keep);
		window.addEventListener("online", onOnline);
		document.addEventListener("visibilitychange", onVisibility);
		return () => {
			window.removeEventListener("pagehide", keep);
			window.removeEventListener("online", onOnline);
			document.removeEventListener("visibilitychange", onVisibility);
		};
	}, [saver]);

	// Leaving the editor sends what is left (the draft stays until the server has it).
	useEffect(
		() => () => {
			void saver.flush().finally(() => saver.stop());
		},
		[saver],
	);

	// TipTap lives while the rich mode is on; the Markdown is written from it after a pause in typing.
	useEffect(() => {
		if (mode !== "rich" || host.current === null) return;
		let timer: ReturnType<typeof setTimeout> | null = null;
		const instance = new Editor({
			element: host.current,
			extensions: editorExtensions({
				placeholder: copy.editor.placeholder,
				calloutLabel: (kind) => copy.reader[kind],
				imageUrl: (src) => (view !== null && Object.hasOwn(view.imageUrls, src) ? view.imageUrls[src] : undefined),
				imageLabel: (alt) => copy.reader.image(alt),
				rawLabel: copy.editor.rawBlock,
			}),
			content: markdownToDoc(text.current.markdown).doc,
			editorProps: { attributes: { class: "kb-article kb-ed-surface", "aria-label": copy.editor.markdownLabel, "aria-multiline": "true", role: "textbox" } },
			onUpdate: () => {
				if (timer !== null) clearTimeout(timer);
				timer = setTimeout(() => {
					timer = null;
					change({ markdown: docToMarkdown(instance.getJSON()) });
				}, CONVERT_DELAY);
			},
		});
		setEditor(instance);
		return () => {
			if (timer !== null) {
				clearTimeout(timer);
				change({ markdown: docToMarkdown(instance.getJSON()) });
			}
			setEditor(null);
			instance.destroy();
		};
		// The editor is made once per mode: the copy and the view only feed its labels and image URLs.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [mode]);

	// A conflict: fetch the other device's copy to show beside the user's.
	const conflictAt = saveState.kind === "conflict" ? saveState.current : 0;
	const docId = current?.id ?? "";
	useEffect(() => {
		if (conflictAt === 0 || docId === "") return;
		let live = true;
		api.document(docId).then(
			(latest) => {
				if (live) setTheirs({ version: latest.document.version, title: latest.document.title, markdown: latest.markdown, updatedAt: latest.document.updatedAt });
			},
			(err: unknown) => toasts.show(errorText(kbErrorKind(err), copy)),
		);
		return () => {
			live = false;
		};
	}, [api, docId, conflictAt, toasts, copy]);

	const setContent = (next: { title: string; markdown: string }) => {
		text.current = next;
		setTitle(next.title);
		setMarkdown(next.markdown);
		setLive(next.markdown);
		if (editor !== null) editor.commands.setContent(markdownToDoc(next.markdown).doc, { emitUpdate: false });
	};

	const takeTheirs = () => {
		if (theirs === null) return;
		const server = { title: theirs.title, markdown: theirs.markdown };
		setContent(server);
		setTheirs(null);
		setMerging(false);
		void saver.rebase(theirs.version, server, server);
	};

	const keepBoth = () => {
		if (theirs === null) return;
		const mine = text.current;
		api
			.createDocument({ title: copy.conflict.copyTitle(mine.title || copy.editor.untitled), markdown: mine.markdown, collectionId, lang: current?.lang ?? "vi", opId: copyOp.current })
			.then((made) => {
				data.reload(KEYS.documents);
				setCopyId(made.id);
				takeTheirs();
			}, (err: unknown) => toasts.show(errorText(kbErrorKind(err), copy)));
	};

	const saveMerged = () => {
		if (theirs === null) return;
		const merged = text.current;
		setTheirs(null);
		setMerging(false);
		void saver.rebase(theirs.version, { title: theirs.title, markdown: theirs.markdown }, merged);
	};

	const insertBlock = (block: string) => {
		if (editor !== null) {
			const end = editor.state.doc.content.size;
			editor.chain().insertContentAt(end, markdownToDoc(block).doc.content ?? []).focus().run();
		} else {
			const next = `${text.current.markdown.trimEnd()}\n\n${block}`;
			setMarkdown(next);
			change({ markdown: next });
		}
	};

	const switchMode = () => {
		if (mode === "rich") {
			setMarkdown(text.current.markdown);
			setMode("markdown");
			return;
		}
		if (!roundTrips(text.current.markdown)) {
			setLossyNote(true);
			toasts.show(copy.editor.lossyStay);
			return;
		}
		setLossyNote(false);
		setMode("rich");
	};

	const finish = () => {
		void saver.flush().then(() => {
			const target = current?.id ?? "";
			navigate(target === "" ? paths.kb() : kbPaths.doc(target));
		});
	};

	const context: MarkdownContext = { copy, wikilink: resolveWikilinks(view?.outgoing ?? []), imageUrls: view?.imageUrls ?? {} };
	const restored = opening.draft !== null;
	let banner: ReactNode = null;
	if (saveState.kind === "conflict") {
		banner = (
			<section role="alert" className="kb-conflict">
				<div className="kb-conflict-text">
					<strong>{theirs === null ? copy.conflict.loading : copy.conflict.title(clockTime(theirs.updatedAt, copy.locale))}</strong>
					<span>{copy.conflict.body}</span>
				</div>
				<button type="button" className="btn" disabled={theirs === null} onClick={keepBoth}>
					{copy.conflict.keepBoth}
				</button>
				<button type="button" className="btn" disabled={theirs === null} onClick={takeTheirs}>
					{copy.conflict.useTheirs}
				</button>
				{merging ? (
					<button type="button" className="btn btn-primary" onClick={saveMerged}>
						{copy.conflict.saveMerged}
					</button>
				) : (
					<button type="button" className="btn btn-primary" disabled={theirs === null} onClick={() => setMerging(true)}>
						{copy.conflict.merge}
					</button>
				)}
			</section>
		);
	} else if (saveState.kind === "wrong-account") {
		banner = (
			<section role="alert" className="kb-conflict">
				<div className="kb-conflict-text">
					<strong>{copy.editor.wrongAccountTitle}</strong>
					<span>{copy.editor.wrongAccountBody}</span>
				</div>
			</section>
		);
	}

	return (
		<div className="kb-editor" data-state={saveState.kind}>
			<div className="kb-editor-bar">
				<BackLink fallback={current === null ? paths.kb() : kbPaths.doc(current.id)} className="icon-btn kb-back" label={copy.editor.back}>
					<Icon name="back" />
				</BackLink>
				<span className={saveState.kind === "saved" ? "kb-save-status" : "kb-save-status pending"} role="status">
					{statusText(saveState, copy)}
				</span>
				{current !== null && (
					<Link to={kbPaths.history(current.id)} className="btn btn-sm">
						{copy.editor.history}
					</Link>
				)}
				<button type="button" className="btn btn-sm" onClick={switchMode} aria-pressed={mode === "markdown"}>
					{mode === "rich" ? copy.editor.markdownMode : copy.editor.richMode}
				</button>
				<button
					type="button"
					className="btn btn-sm"
					disabled={saveState.kind === "saved" || saveState.kind === "conflict" || saveState.kind === "wrong-account"}
					onClick={() => void saver.flush()}
				>
					{copy.editor.save}
				</button>
				<button type="button" className="btn btn-sm btn-primary" onClick={finish}>
					{copy.editor.done}
				</button>
			</div>
			{banner}
			{keepFailed && (
				<p className="note warn kb-editor-note" role="alert">
					{copy.editor.keepFailed}
				</p>
			)}
			{copyId !== "" && (
				<p className="note kb-editor-note" role="status">
					{copy.conflict.keptBoth} <Link to={kbPaths.doc(copyId)}>{copy.conflict.openCopy}</Link>
				</p>
			)}
			{restored && saveState.kind !== "saved" && <p className="note kb-editor-note">{copy.editor.restoredDraft}</p>}
			{lossyNote && mode === "markdown" && <p className="note kb-editor-note">{copy.editor.lossy}</p>}
			{merging && theirs !== null && <p className="note kb-editor-note">{copy.conflict.mergeHint}</p>}
			<div className={merging && theirs !== null ? "kb-editor-main kb-merging" : "kb-editor-main"}>
				<section className="kb-editor-mine" aria-label={copy.conflict.mine}>
					{merging && <h2 className="kb-merge-head">{copy.conflict.mine}</h2>}
					<label className="sr-only" htmlFor="kb-editor-title">
						{copy.editor.titleLabel}
					</label>
					<input
						id="kb-editor-title"
						className="kb-editor-title"
						value={title}
						maxLength={200}
						placeholder={copy.editor.titlePlaceholder}
						onChange={(event) => {
							setTitle(event.target.value);
							change({ title: event.target.value });
						}}
					/>
					{mode === "rich" && editor !== null && <EditorToolbar editor={editor} copy={copy} />}
					{mode === "rich" ? (
						<div ref={host} className="kb-editor-host" />
					) : (
						<textarea
							className="kb-editor-markdown mono"
							aria-label={copy.editor.markdownLabel}
							value={markdown}
							spellCheck={false}
							onChange={(event) => {
								setMarkdown(event.target.value);
								change({ markdown: event.target.value });
							}}
						/>
					)}
				</section>
				{merging && theirs !== null && <MergePanel mine={live} theirs={theirs} context={context} copy={copy} onInsert={insertBlock} />}
			</div>
		</div>
	);
}
