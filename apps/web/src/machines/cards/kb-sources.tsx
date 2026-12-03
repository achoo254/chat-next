// The Knowledge Base documents a kb tool answered with (kb_search,
// kb_get_document, kb_recent, kb_list_documents, kb_open_original), as small
// source chips under its tool row. A chip opens the document in this app's
// Knowledge Base, and offers what the document allows: Read, Present (a note,
// a process, slides), Open file (a stored file: its page holds the file and
// asks for its download there, signed in; no file link ever comes from the
// AI). Only links of the Knowledge Base (kb-answer.ts kbTarget) count; any
// other shape or link shows nothing. In the chat's AI panel, reading a
// document opens it beside the conversation (kb-beside-context.ts) instead.
import type { MouseEvent, ReactNode } from "react";
import { useOpenBeside } from "../../kb/kb-beside-context.ts";
import { kbPaths } from "../../kb/kb-paths.ts";
import { followInApp } from "../../router.tsx";
import type { MachinesCopy } from "../copy-vi.ts";
import { answersOf, isKbTool, KB_ORIGINS, type KbOrigins, type KbTarget, kbTarget, record } from "./kb-answer.ts";

/** What a source chip offers, as kb_open_original names them. */
export type KbAction = "read" | "present" | "open_file";

export interface KbSource {
	/** The document's title; "" when the answer gave none (kb_open_original). */
	readonly title: string;
	readonly target: KbTarget;
	/** What the document allows, in order; none for a link that is not one document. */
	readonly actions: readonly KbAction[];
}

/** The tools whose answers name documents, under any client prefix ("mcp__tunelo__kb_search"). */
const KB_TOOLS = ["kb_search", "kb_get_document", "kb_recent", "kb_list_documents", "kb_open_original"];

/** Sources shown under one tool row at most. */
const MAX_SOURCES = 8;

const PPTX = "application/vnd.openxmlformats-officedocument.presentationml.presentation";

export function isKbDocumentsTool(name: string): boolean {
	return isKbTool(name, KB_TOOLS);
}

/** The documents an answer object lists (`results[]`, `documents[]`, one `document`, or itself: kb_get_document). */
function documentsOf(answer: Record<string, unknown>): unknown[] {
	const list = Array.isArray(answer.results) ? answer.results : Array.isArray(answer.documents) ? answer.documents : [];
	const one = answer.document !== undefined ? [answer.document] : typeof answer.id === "string" && typeof answer.url === "string" ? [answer] : [];
	return [...one, ...list];
}

/** What a document of the Knowledge Base allows, from its type and file, as Chat's server decides it for kb_open_original. */
function actionsOf(doc: Record<string, unknown>): KbAction[] {
	const file = record(doc.file);
	const mime = typeof file?.mime === "string" ? file.mime : "";
	const type = typeof doc.type === "string" ? doc.type : "";
	return ["read", ...(file !== null ? ["open_file" as const] : []), ...(type === "note" || type === "process" || mime === PPTX ? ["present" as const] : [])];
}

/** The actions kb_open_original names, in a known order; unknown ones dropped. */
function namedActions(value: unknown): KbAction[] {
	const named = Array.isArray(value) ? value : [];
	return (["read", "open_file", "present"] as const).filter((a) => named.includes(a));
}

/** Document ids, as kb-answer.ts accepts them in links. */
const DOC_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The documents of a kb tool's output with a Knowledge Base link, once each; none for any other output. */
export function kbSources(output: string, origins: KbOrigins = KB_ORIGINS): KbSource[] {
	const seen = new Set<string>();
	const sources: KbSource[] = [];
	const add = (source: KbSource) => {
		if (seen.has(source.target.href)) return;
		seen.add(source.target.href);
		sources.push(source);
	};
	for (const answer of answersOf(output)) {
		// kb_open_original: the document's id and what it allows, no title, no link.
		const open = record(answer.open);
		const openId = typeof open?.document_id === "string" ? open.document_id.toLowerCase() : "";
		if (open !== null && open.action === "open_kb_document" && DOC_ID.test(openId)) {
			add({ title: "", target: { href: kbPaths.doc(openId), inApp: true, documentId: openId }, actions: namedActions(open.actions) });
		}
		for (const entry of documentsOf(answer)) {
			const doc = record(entry);
			const target = doc === null ? null : kbTarget(doc.url, origins);
			if (doc === null || target === null) continue;
			const title = typeof doc.title === "string" ? doc.title.trim() : "";
			add({ title, target, actions: target.documentId === "" ? [] : actionsOf(doc) });
		}
	}
	return sources.slice(0, MAX_SOURCES);
}

/** The in-app page of an action on a document. */
function actionHref(action: KbAction, documentId: string): string {
	return action === "present" ? kbPaths.present(documentId) : kbPaths.doc(documentId);
}

/**
 * A Knowledge Base link: in the app on a plain click (this app's /kb pages), else in a new tab (the previous Knowledge
 * Base). Reading a document from the chat's AI panel shows it beside the conversation.
 */
export function KbAnchor({ target, href = target.href, className, title, children }: { target: KbTarget; href?: string; className?: string; title?: string; children: ReactNode }) {
	const beside = useOpenBeside();
	if (!target.inApp) {
		return (
			<a href={href} className={className} title={title} target="_blank" rel="noopener noreferrer">
				{children}
			</a>
		);
	}
	return (
		<a
			href={href}
			className={className}
			title={title}
			onClick={(event: MouseEvent<HTMLAnchorElement>) => {
				const reads = target.documentId !== "" && href.split("#")[0] === kbPaths.doc(target.documentId);
				if (beside !== null && reads && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
					event.preventDefault();
					beside(target.documentId);
					return;
				}
				followInApp(event, href);
			}}
		>
			{children}
		</a>
	);
}

export function KbSourceChips({ sources, t }: { sources: readonly KbSource[]; t: MachinesCopy }) {
	if (sources.length === 0) return null;
	const k = t.transcript.kb;
	const label: Record<KbAction, string> = { read: k.read, present: k.present, open_file: k.openFile };
	return (
		<ul className="mx-kb-sources" aria-label={t.transcript.kbSources}>
			{sources.map((s) => (
				<li key={s.target.href}>
					<KbAnchor target={s.target} className="doc" title={s.title || k.document}>
						<span aria-hidden="true">📄</span> {s.title || k.document}
					</KbAnchor>
					{s.actions
						.filter((a) => a !== "read" || s.actions.length > 1)
						.map((action) => (
							<KbAnchor key={action} target={s.target} href={actionHref(action, s.target.documentId)} className="act">
								{label[action]}
							</KbAnchor>
						))}
				</li>
			))}
		</ul>
	);
}
