// «Hỏi AI» about Knowledge documents (the AI panel of a conversation): the
// documents the next question is about, as chips above the panel's session,
// and the picker that adds them. Only the id and version of each go to the
// AI (machines/chat-question.ts); it reads the text itself with its
// kb_get_document tool, which the server answers only for what the user's AI
// may read, so a document hidden from AI is refused there however it got
// here. The picker does not list those, so the user is not led to pick them.
// Loaded when the panel shows (a chunk of its own), never with the first screen.
import { useEffect, useState } from "react";
import { Icon } from "../components/screen-icons.tsx";
import { useServices } from "../messaging/data/services.tsx";
import { DialogHead, Modal, useDomId } from "../messaging/ui/parts.tsx";
import type { AskedDoc } from "../machines/chat-question.ts";
import type { KbDocument } from "./kb-api.ts";
import { useOpenBeside } from "./kb-beside-context.ts";
import { kbClient } from "./kb-client.ts";
import { byRecent, CollectionTree, kindLabel, listedHidden, nowSeconds, relativeTime, titleOf } from "./kb-model.ts";
import { useKbCopy } from "./use-kb-copy.ts";
import "./kb.css";

/** How many documents one question may be about. */
export const MAX_ASKED_DOCS = 5;

interface KbAskDocsProps {
	readonly docs: readonly AskedDoc[];
	readonly onChange: (docs: readonly AskedDoc[]) => void;
	/** The AI cannot take a question now. */
	readonly disabled: boolean;
}

export default function KbAskDocs({ docs, onChange, disabled }: KbAskDocsProps) {
	const copy = useKbCopy();
	const beside = useOpenBeside();
	const [open, setOpen] = useState(false);
	return (
		<div className="kb-ask">
			{docs.length > 0 && (
				<ul className="kb-ask-chips" aria-label={copy.askAi.bar}>
					{docs.map((d) => (
						<li key={d.id} className="kb-ask-chip">
							<Icon name="file" />
							{beside === null ? (
								<span>{d.title === "" ? copy.editor.untitled : d.title}</span>
							) : (
								<button type="button" className="kb-ask-open" title={copy.beside.openHint(d.title)} onClick={() => beside(d.id)}>
									{d.title === "" ? copy.editor.untitled : d.title}
								</button>
							)}
							<button type="button" className="icon-btn" aria-label={copy.askAi.remove(d.title)} title={copy.askAi.remove(d.title)} disabled={disabled} onClick={() => onChange(docs.filter((x) => x.id !== d.id))}>
								<Icon name="x" />
							</button>
						</li>
					))}
				</ul>
			)}
			<button type="button" className="btn btn-sm" title={copy.askAi.addHint} disabled={disabled} onClick={() => setOpen(true)}>
				<Icon name="plus" />
				{copy.askAi.add}
			</button>
			{open && <Picker docs={docs} onChange={onChange} onClose={() => setOpen(false)} />}
		</div>
	);
}

type Loaded =
	| { readonly status: "loading" }
	| { readonly status: "error" }
	| { readonly status: "ready"; readonly documents: readonly KbDocument[] };

/** Lower case without accents, so "cau hinh" finds "Cấu hình". */
function fold(text: string): string {
	return text
		.normalize("NFD")
		.replace(/\p{M}/gu, "")
		.replace(/đ/g, "d")
		.toLowerCase();
}

function Picker({ docs, onChange, onClose }: { docs: readonly AskedDoc[]; onChange: (docs: readonly AskedDoc[]) => void; onClose: () => void }) {
	const copy = useKbCopy();
	const { transport } = useServices();
	const id = useDomId("kb-ask");
	const [loaded, setLoaded] = useState<Loaded>({ status: "loading" });
	const [filter, setFilter] = useState("");
	useEffect(() => {
		let active = true;
		const api = kbClient(transport);
		Promise.all([api.documents(), api.collections()]).then(
			([documents, collections]) => {
				const tree = new CollectionTree(collections);
				if (active) setLoaded({ status: "ready", documents: byRecent(documents.filter((d) => d.deletedAt === 0 && !listedHidden(d, tree))) });
			},
			() => {
				if (active) setLoaded({ status: "error" });
			},
		);
		return () => {
			active = false;
		};
	}, [transport]);

	const picked = (documentId: string) => docs.some((d) => d.id === documentId);
	const toggle = (d: KbDocument) => {
		if (picked(d.id)) onChange(docs.filter((x) => x.id !== d.id));
		else if (docs.length < MAX_ASKED_DOCS) onChange([...docs, { id: d.id, version: d.version, title: d.title }]);
	};
	const wanted = fold(filter.trim());
	const shown =
		loaded.status !== "ready" ? [] : loaded.documents.filter((d) => wanted === "" || fold(`${d.title} ${d.tags.join(" ")}`).includes(wanted));
	const full = docs.length >= MAX_ASKED_DOCS;
	const now = nowSeconds();

	return (
		<Modal labelledBy={id} onClose={onClose} className="narrow">
			<DialogHead id={id} title={copy.askAi.title} onClose={onClose} />
			<div className="dlg-body stack">
				<p className="note">{copy.askAi.lede}</p>
				<input type="search" className="input" value={filter} placeholder={copy.askAi.search} aria-label={copy.askAi.search} onChange={(event) => setFilter(event.target.value)} />
				{loaded.status === "loading" && <p className="note" role="status">{copy.askAi.loading}</p>}
				{loaded.status === "error" && <p className="note" role="alert">{copy.askAi.failed}</p>}
				{loaded.status === "ready" && shown.length === 0 && <p className="note">{copy.askAi.empty}</p>}
				{shown.length > 0 && (
					<ul className="kb-ask-list">
						{shown.map((d) => {
							const on = picked(d.id);
							return (
								<li key={d.id}>
									<button type="button" role="checkbox" aria-checked={on} className="kb-ask-row" disabled={full && !on} onClick={() => toggle(d)}>
										<strong>{titleOf(d, copy)}</strong>
										<span className="kb-row-meta">{[d.file === null ? "" : kindLabel(d, copy), relativeTime(d.updatedAt, now, copy)].filter((part) => part !== "").join(" · ")}</span>
									</button>
								</li>
							);
						})}
					</ul>
				)}
			</div>
			<div className="dlg-foot">
				<span className="note">{full ? copy.askAi.limit(MAX_ASKED_DOCS) : copy.askAi.picked(docs.length)}</span>
				<button type="button" className="btn btn-primary" onClick={onClose}>
					{copy.askAi.done}
				</button>
			</div>
		</Modal>
	);
}
