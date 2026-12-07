// Reading a document (approved mockups Main.dc.html and PhoneReader.dc.html):
// the text cut into its passages as the server cuts them (kb-sections.ts),
// with a table of contents that follows the passage being read, the size of
// the text, and the place the user stopped kept in this browser. Beside it:
// who can see it, whether AI may read it and why not, the chat message it was
// saved from, the documents linking to it and those it links, its tags, its
// translation and its classification. Its owner pins it, hides it from AI,
// changes its classification or puts it in the trash; anyone may pin a
// public document they read. Its owner opens
// a note or a process in the editor (kb-editor.tsx, loaded only then) and
// its version history. Anyone who reads a document with text presents it as
// slides (kb-present.tsx); a stored file is viewed or edited from its card
// (kb-file-view.tsx). Sharing and asking AI come later; their buttons are
// not shown.
import { kbPaths } from "./kb-paths.ts";
import { Fragment, useEffect, useRef, useState } from "react";
import { Icon, type IconName } from "../components/screen-icons.tsx";
import { useDialog, useServices } from "../messaging/data/services.tsx";
import { BackLink, Link, navigate, paths } from "../router.tsx";
import { KB_CLASSIFICATIONS, kbErrorKind, newOpId, type KbCollection, type KbDocument, type KbDocumentView } from "./kb-api.ts";
import { KEYS, useCollections, useDocument, useDocuments, useKb, usePins } from "./kb-data.ts";
import { PopMenu } from "./kb-dialogs.tsx";
import { ShareDialog } from "./kb-share-dialog.tsx";
import { errorText } from "./kb-errors.ts";
import { KbMarkdown, resolveWikilinks, type MarkdownContext } from "./kb-markdown.tsx";
import { aiHiddenReason, CollectionTree, nowSeconds, relativeTime, titleOf, type AiHiddenReason } from "./kb-model.ts";
import { readingPlace, saveReadingPlace, setTextSize, TEXT_SIZES, useTextSize } from "./kb-reading.ts";
import { passageAnchor, splitSections, type Section } from "./kb-sections.ts";
import { ErrorState, LoadingState } from "./kb-states.tsx";
import { FileBox } from "./kb-file-view.tsx";
import type { KbCopy } from "./copy-vi.ts";
import { useKbCopy } from "./use-kb-copy.ts";
import { TagSection } from "./kb-tags.tsx";
import { OriginSection } from "./kb-origin.tsx";
import { ClassificationSection, useSetClassification } from "./kb-classification.tsx";
import { Planet } from "./kb-doc-row.tsx";

export function Reader({ id }: { id: string }) {
	const { data } = useKb();
	const view = useDocument(id);
	if (view.status === "loading") return <LoadingState onRetry={() => data.reload(KEYS.document(id))} />;
	if (view.status === "error") {
		return (
			<div className="kb-reader">
				<ReaderBar />
				<ErrorState error={view.error} onRetry={() => data.reload(KEYS.document(id))} />
			</div>
		);
	}
	return <DocumentReader key={id} view={view.value} />;
}

/** The bar alone (phones' way back) above a document that did not open. */
function ReaderBar() {
	const copy = useKbCopy();
	return (
		<div className="kb-reader-bar">
			<BackLink fallback={paths.kb()} className="icon-btn kb-back" label={copy.nav.back}>
				<Icon name="back" />
			</BackLink>
		</div>
	);
}

/** The anchor a location hash names, when it is one of the document's passages. */
function hashPassage(sections: readonly Section[]): string | null {
	const hash = locationAnchor();
	if (hash === null) return null;
	const anchor = passageAnchor(hash);
	return sections.some((s) => s.anchor === anchor) ? anchor : null;
}

/** The location's #anchor, decoded; null when none or malformed. */
function locationAnchor(): string | null {
	try {
		const hash = decodeURIComponent(window.location.hash.replace(/^#/, ""));
		return hash === "" ? null : hash;
	} catch {
		return null;
	}
}

function scrollToPassage(anchor: string, smooth: boolean): void {
	const target = document.getElementById(`kb-p-${anchor}`);
	if (target !== null && typeof target.scrollIntoView === "function") target.scrollIntoView({ block: "start", behavior: smooth ? "smooth" : "auto" });
}

function DocumentReader({ view }: { view: KbDocumentView }) {
	const copy = useKbCopy();
	const { selfId, status } = useKb();
	const doc = view.document;
	const sections = splitSections(view.markdown, doc.lang);
	const titled = sections.filter((s) => s.heading !== "");
	const size = useTextSize();
	const [current, setCurrent] = useState<string | null>(() => hashPassage(sections));
	const [resumeAt] = useState(() => {
		const place = readingPlace(selfId, doc.id);
		return place !== null && place !== sections[0]?.anchor && sections.some((s) => s.anchor === place) && hashPassage(sections) === null ? place : null;
	});
	const [resumeShown, setResumeShown] = useState(true);
	const body = useRef<HTMLDivElement>(null);
	const own = doc.ownerId === selfId;
	const context: MarkdownContext = { copy, wikilink: resolveWikilinks(view.outgoing), imageUrls: view.imageUrls };

	// A link to a passage (#anchor, a search hit) lands on it once the text is laid out.
	const sectionsKey = sections.map((s) => s.anchor).join("\n");
	useEffect(() => {
		const hash = locationAnchor();
		const anchor = hash === null ? null : passageAnchor(hash);
		if (anchor !== null && sectionsKey.split("\n").includes(anchor)) scrollToPassage(anchor, false);
	}, [sectionsKey]);

	// The passage at the top of the reading area is the current one: lit in the contents and kept as the place read.
	useEffect(() => {
		const root = body.current;
		if (root === null || typeof IntersectionObserver !== "function") return;
		const visible = new Map<string, number>();
		const observer = new IntersectionObserver(
			(entries) => {
				for (const entry of entries) {
					const anchor = (entry.target as HTMLElement).dataset.anchor ?? "";
					if (entry.isIntersecting) visible.set(anchor, entry.boundingClientRect.top);
					else visible.delete(anchor);
				}
				let top: string | null = null;
				let best = Number.POSITIVE_INFINITY;
				for (const [anchor, y] of visible) {
					if (y < best) {
						best = y;
						top = anchor;
					}
				}
				if (top !== null) setCurrent(top);
			},
			{ root: root.closest(".kb-reader-scroll"), rootMargin: "0px 0px -60% 0px" },
		);
		for (const section of root.querySelectorAll<HTMLElement>("[data-anchor]")) observer.observe(section);
		return () => observer.disconnect();
	}, [sectionsKey]);

	useEffect(() => {
		if (current !== null) saveReadingPlace(selfId, doc.id, current);
	}, [current, selfId, doc.id]);

	const goTo = (anchor: string) => {
		window.history.replaceState(window.history.state, "", `#${encodeURIComponent(anchor)}`);
		setCurrent(anchor);
		scrollToPassage(anchor, true);
	};

	return (
		<div className="kb-reader" data-size={size}>
			<div className="kb-reader-bar">
				<BackLink fallback={paths.kb()} className="icon-btn kb-back" label={copy.nav.back}>
					<Icon name="back" />
				</BackLink>
				<Crumbs document={doc} />
				<div className="kb-size" role="group" aria-label={copy.reader.textSize}>
					{TEXT_SIZES.map((s) => (
						<button key={s} type="button" className={`kb-size-${s}`} aria-pressed={size === s} title={copy.reader.textSizes[s]} onClick={() => setTextSize(s)}>
							<span aria-hidden="true">A</span>
							<span className="sr-only">{copy.reader.textSizes[s]}</span>
						</button>
					))}
				</div>
				{sections.length > 0 && (
					<Link to={kbPaths.present(doc.id)} className="btn btn-sm kb-present-open" title={copy.present.openHint}>
						{copy.present.open}
					</Link>
				)}
				{status.writable ? <DocumentActions view={view} own={own} /> : own && <ShareButton document={doc} />}
			</div>
			<div className="kb-reader-scroll">
				<div className="kb-reader-body">
					<article className="kb-article" ref={body}>
						<Planet document={doc} size={72} />
						<h1>{titleOf(doc, copy)}</h1>
						{resumeAt !== null && resumeShown && (
							<button
								type="button"
								className="btn btn-sm kb-resume"
								onClick={() => {
									setResumeShown(false);
									goTo(resumeAt);
								}}
							>
								{copy.reader.resume}
							</button>
						)}
						{doc.file !== null && <FileBox document={doc} />}
						{sections.length === 0 && doc.file === null && <p className="muted">{copy.reader.noText}</p>}
						{sections.map((section) => (
							<section key={section.anchor} id={`kb-p-${section.anchor}`} data-anchor={section.anchor} className="kb-passage">
								{section.heading !== "" &&
									(section.depth === 2 ? <h2 id={section.anchor}>{section.heading}</h2> : <h3 id={section.anchor}>{section.heading}</h3>)}
								<KbMarkdown markdown={section.body} context={context} />
							</section>
						))}
					</article>
					<aside className="kb-side" aria-label={titleOf(doc, copy)}>
						{titled.length > 1 && (
							<nav className="kb-side-sec kb-toc" aria-label={copy.reader.toc}>
								<h3>{copy.reader.toc}</h3>
								<ol>
									{titled.map((s) => (
										<li key={s.anchor} className={s.depth === 3 ? "sub" : undefined}>
											<a
												href={`#${encodeURIComponent(s.anchor)}`}
												aria-current={current === s.anchor ? "location" : undefined}
												onClick={(event) => {
													event.preventDefault();
													goTo(s.anchor);
												}}
											>
												{s.heading}
											</a>
										</li>
									))}
								</ol>
							</nav>
						)}
						<WhoSees document={doc} own={own} />
						{own && <ClassificationSection document={doc} />}
						<OriginSection document={doc} />
						{own && <AiSection view={view} />}
						{view.sources.length > 0 && (
							<section className="kb-side-sec">
								<h3>{copy.reader.source}</h3>
								{view.sources.map((s) => (
									<div key={`${s.chatId}:${s.seq}`} className="kb-side-line">
										<span className="muted">{copy.reader.sourceSaved(relativeTime(s.savedAt, nowSeconds(), copy))}</span>
										<Link to={kbPaths.source(s.chatId, s.seq)}>{copy.reader.openSource}</Link>
									</div>
								))}
							</section>
						)}
						<LinkList title={copy.reader.backlinks} links={view.backlinks} copy={copy} />
						<LinkList title={copy.reader.links} links={view.outgoing} copy={copy} />
						<TagSection document={doc} editable={own && status.writable} />
						<Translation document={doc} />
					</aside>
				</div>
			</div>
		</div>
	);
}

/** Where a system collection opens: «AI ghi» its section of «Trí nhớ AI», the memory that page. */
function systemPath(collection: KbCollection): string {
	return collection.purpose === "ai_inbox" ? kbPaths.aiInbox() : kbPaths.memory();
}

/** A memory topic or a capture of «AI ghi» shows where it sits; the top of it opens «Trí nhớ AI». */
function Crumbs({ document: doc }: { document: KbDocument }) {
	const copy = useKbCopy();
	const collections = useCollections();
	const path = collections.status === "ready" && doc.collectionId !== "" ? new CollectionTree(collections.value).path(doc.collectionId) : [];
	return (
		<nav className="kb-crumbs grow" aria-label={copy.reader.breadcrumb}>
			{path.map((c, i) => (
				<span key={c.id}>
					{i > 0 && " / "}
					{i === 0 ? <Link to={systemPath(c)}>{c.name}</Link> : c.name}
				</span>
			))}
			{path.length > 0 && " / "}
			<span className="kb-crumb-here">{titleOf(doc, copy)}</span>
		</nav>
	);
}

function WhoSees({ document: doc, own }: { document: KbDocument; own: boolean }) {
	const copy = useKbCopy();
	if (!own) {
		return (
			<section className="kb-side-sec">
				<h3>{copy.reader.who}</h3>
				<span>{copy.reader.everyone}</span>
				<span className="muted">{copy.reader.othersDoc(doc.authorName)}</span>
			</section>
		);
	}
	return (
		<section className="kb-side-sec" data-id={doc.isPublic ? "kb-public" : "kb-private"}>
			<h3>{copy.reader.who}</h3>
			<span>{doc.isPublic ? copy.reader.everyone : copy.reader.onlyYou}</span>
			<span className="muted">{doc.isPublic ? (doc.indexable ? copy.reader.everyoneIndexed : copy.reader.everyoneNote) : copy.reader.onlyYouNote}</span>
		</section>
	);
}

function reasonText(reason: AiHiddenReason, copy: KbCopy): string {
	switch (reason.kind) {
		case "self":
			return copy.reader.hiddenSelf;
		case "system":
			return copy.reader.hiddenSystem(reason.collection.name);
		case "chat":
			return copy.reader.hiddenChat;
	}
}

/** Whether AI reads the document, and the one reason it does not. */
function AiSection({ view }: { view: KbDocumentView }) {
	const copy = useKbCopy();
	const { store } = useServices();
	const collections = useCollections();
	// Re-renders when the first source chat is hidden or shown from AI.
	useDialog(view.sources[0]?.chatId ?? 0);
	const tree = new CollectionTree(collections.status === "ready" ? collections.value : []);
	const reason = aiHiddenReason(view.document, tree, view.sources, (chatId) => store.dialog(chatId)?.dialog.hiddenFromAi === true);
	return (
		<section className="kb-side-sec" data-id={reason === null ? "kb-ai-visible" : "kb-ai-hidden"}>
			<h3>{copy.reader.aiTitle}</h3>
			{reason === null ? (
				<span className="muted">{copy.reader.aiVisible}</span>
			) : (
				<>
					<span>{reasonText(reason, copy)}</span>
					<span className="muted">{copy.reader.hiddenNote}</span>
					{reason.kind === "system" && <Link to={systemPath(reason.collection)}>{copy.reader.openSystem(reason.collection.name)}</Link>}
				</>
			)}
		</section>
	);
}

function LinkList({ title, links, copy }: { title: string; links: KbDocumentView["backlinks"]; copy: KbCopy }) {
	if (links.length === 0) return null;
	return (
		<section className="kb-side-sec">
			<h3>{title}</h3>
			<ul>
				{links.map((l, i) => (
					<li key={`${l.documentId}:${i}`}>
						{l.documentId === "" ? (
							<span className="muted">
								{titleOf(l, copy)} ({copy.reader.missingLink})
							</span>
						) : (
							<Link to={kbPaths.doc(l.documentId)}>{titleOf(l, copy)}</Link>
						)}
					</li>
				))}
			</ul>
		</section>
	);
}

/** The other language's version, when the user has it among their documents. */
function Translation({ document: doc }: { document: KbDocument }) {
	const copy = useKbCopy();
	const documents = useDocuments();
	if (doc.translationGroupId === "" || documents.status !== "ready") return null;
	const twins = documents.value.filter((d) => d.translationGroupId === doc.translationGroupId && d.id !== doc.id);
	if (twins.length === 0) return null;
	return (
		<section className="kb-side-sec">
			<h3>{copy.reader.translation}</h3>
			{twins.map((t) => (
				<Link key={t.id} to={kbPaths.doc(t.id)}>
					{copy.reader.translationTo(t.lang)}
				</Link>
			))}
		</section>
	);
}

function markdownFile(doc: KbDocument, markdown: string): void {
	const blob = new Blob([markdown], { type: "text/markdown;charset=utf-8" });
	const url = URL.createObjectURL(blob);
	const link = document.createElement("a");
	link.href = url;
	link.download = `${doc.title.replace(/[\\/:*?"<>|]+/g, " ").trim() || "document"}.md`;
	document.body.append(link);
	link.click();
	link.remove();
	setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Opens the share dialog. Shown while the knowledge base is read-only too: the dialog then shows the share state with its switches locked and says why. */
function ShareButton({ document: doc }: { document: KbDocument }) {
	const copy = useKbCopy();
	const [sharing, setSharing] = useState(false);
	return (
		<>
			<button type="button" className="btn btn-sm" onClick={() => setSharing(true)}>
				{copy.share.open}
			</button>
			{sharing && <ShareDialog document={doc} onClose={() => setSharing(false)} />}
		</>
	);
}

function DocumentActions({ view, own }: { view: KbDocumentView; own: boolean }) {
	const copy = useKbCopy();
	const { api, data } = useKb();
	const { toasts } = useServices();
	const pins = usePins();
	const doc = view.document;
	const pinned = pins.status === "ready" && pins.value.some((p) => p.id === doc.id);
	const failed = (err: unknown) => toasts.show(errorText(kbErrorKind(err), copy));
	const pin = () =>
		api.setPinned(doc.id, !pinned, newOpId()).then(() => {
			data.reload(KEYS.pins);
			toasts.show(pinned ? copy.reader.unpinned : copy.reader.pinned);
		}, failed);
	const hide = (hidden: boolean) =>
		api.setDocumentHidden(doc.id, hidden, newOpId()).then(() => {
			data.reload(KEYS.document(doc.id), KEYS.documents);
			toasts.show(hidden ? copy.reader.hidden : copy.reader.shown);
		}, failed);
	const trash = () =>
		api.trashDocument(doc.id, newOpId()).then(() => {
			data.forget(KEYS.document(doc.id));
			data.reload(KEYS.documents, KEYS.pins, KEYS.trash);
			toasts.show(copy.reader.trashed);
			navigate(paths.kb(), { replace: true });
		}, failed);
	const setClassification = useSetClassification();
	const editable = own && doc.file === null && (doc.kind === "note" || doc.kind === "process");
	return (
		<>
			{editable && (
				<Link to={kbPaths.edit(doc.id)} className="btn btn-sm kb-edit">
					{copy.editor.edit}
				</Link>
			)}
			{own && <ShareButton document={doc} />}
			<PopMenu label={copy.common.more}>
				{(close) => {
					const item = (label: string, icon: IconName, run: () => void, danger = false) => (
						<button
							type="button"
							className={danger ? "kb-menu-item danger" : "kb-menu-item"}
							onClick={() => {
								close();
								run();
							}}
						>
							<Icon name={icon} small />
							{label}
						</button>
					);
					return (
						<>
							{item(pinned ? copy.reader.unpin : copy.reader.pin, "pin", () => void pin())}
							{own && item(copy.editor.history, "refresh", () => navigate(kbPaths.history(doc.id)))}
							{doc.file === null && item(copy.reader.downloadMd, "arrow-down", () => markdownFile(doc, view.markdown))}
							{own && item(doc.hiddenFromAi ? copy.reader.show : copy.reader.hide, "eye", () => void hide(!doc.hiddenFromAi))}
							{own &&
								KB_CLASSIFICATIONS.filter((level) => level !== doc.classification).map((level) => (
									<Fragment key={level}>{item(copy.classification.setTo(copy.classification.levels[level]), "shield", () => void setClassification(doc, level))}</Fragment>
								))}
							{own && item(copy.reader.trash, "trash", () => void trash(), true)}
						</>
					);
				}}
			</PopMenu>
		</>
	);
}
