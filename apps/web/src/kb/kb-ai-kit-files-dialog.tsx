// The files of one version of a plugin, or of two versions side by side
// (a proposal or a version against the one it was made from): the file list
// on the left with what changed in each, the chosen file on the right (its
// text, or its changed lines with a few around them). Size L per the
// workspace's modal rules; both panes scroll on their own.
import { useEffect, useMemo, useState } from "react";
import { DialogHead, Modal, useDomId } from "../messaging/ui/parts.tsx";
import { aiKitCopy as k } from "./kb-ai-kit-copy.ts";
import { changeCounts, entryLines, fileEntries, firstShown, foldedRows, type FileEntry } from "./kb-ai-kit-files.ts";
import { KbError, type KbAiKitFiles } from "./kb-api.ts";
import { useKb } from "./kb-data.ts";
import { ErrorState, LoadingState } from "./kb-states.tsx";

type Load =
	| { readonly kind: "loading" }
	| { readonly kind: "error"; readonly error: KbError }
	| { readonly kind: "ready"; readonly after: KbAiKitFiles; readonly before: KbAiKitFiles | null };

function label(files: KbAiKitFiles): string {
	return files.version.version === "" ? k.proposalLabel : files.version.version;
}

/** `id` shown alone, or against `againstId` (the older one). */
export function KitFilesDialog({ id, againstId, onClose }: { id: number; againstId: number | null; onClose: () => void }) {
	const { api } = useKb();
	const domId = useDomId("kb-kit-files");
	const [load, setLoad] = useState<Load>({ kind: "loading" });
	const [attempt, setAttempt] = useState(0);
	const [chosen, setChosen] = useState("");
	useEffect(() => {
		let live = true;
		Promise.all([api.aiKitFiles(id), againstId === null ? Promise.resolve(null) : api.aiKitFiles(againstId)]).then(
			([after, before]) => live && setLoad({ kind: "ready", after, before }),
			(err: unknown) => live && setLoad({ kind: "error", error: err instanceof KbError ? err : new KbError("other") }),
		);
		return () => {
			live = false;
		};
	}, [api, id, againstId, attempt]);
	const entries = useMemo(() => (load.kind === "ready" ? fileEntries(load.before?.files ?? null, load.after.files) : []), [load]);
	const shown = entries.find((e) => e.path === chosen) ?? entries.find((e) => e.path === firstShown(entries)) ?? null;
	let title = k.fileList;
	if (load.kind === "ready") {
		title = load.before === null ? k.filesTitle(load.after.version.name, label(load.after)) : k.compareTitle(load.after.version.name, label(load.before), label(load.after));
	}
	const counts = changeCounts(entries);
	return (
		<Modal labelledBy={domId} onClose={onClose} className="large kb-kit-files">
			<DialogHead id={domId} title={title} onClose={onClose} />
			{load.kind === "loading" && <LoadingState />}
			{load.kind === "error" && <ErrorState error={load.error} onRetry={() => setAttempt((n) => n + 1)} />}
			{load.kind === "ready" && (
				<div className="dlg-split">
					<div className="dlg-pane kb-kit-file-list">
						{load.before !== null && <p className="muted kb-memory-meta">{k.changeCounts(counts.added, counts.changed, counts.removed)}</p>}
						<ul aria-label={k.fileList}>
							{entries.map((e) => (
								<li key={e.path}>
									<button
										type="button"
										className="kb-kit-file"
										aria-current={shown?.path === e.path || undefined}
										data-change={e.change}
										onClick={() => setChosen(e.path)}
									>
										<span className="grow">{e.path}</span>
										{k.change[e.change] !== "" && <span className={`kb-tag kb-kit-change-${e.change}`}>{k.change[e.change]}</span>}
									</button>
								</li>
							))}
						</ul>
					</div>
					<div className="dlg-pane kb-kit-file-body">
						{load.before !== null && counts.added + counts.changed + counts.removed === 0 && <p className="muted">{k.noChange}</p>}
						{shown !== null && <FileBody entry={shown} compare={load.before !== null} />}
					</div>
				</div>
			)}
		</Modal>
	);
}

function FileBody({ entry, compare }: { entry: FileEntry; compare: boolean }) {
	const file = entry.after ?? entry.before;
	if (file === null) return null;
	const head = (
		<p className="kb-memory-meta">
			<strong>{entry.path}</strong>
			{file.executable && <span className="kb-tag">{k.executable}</span>}
		</p>
	);
	if (file.binary) {
		return (
			<>
				{head}
				<p className="muted">{k.binary(file.size)}</p>
			</>
		);
	}
	if (!compare || entry.change === "same") {
		return (
			<>
				{head}
				{file.text === "" ? <p className="muted">{k.emptyFile}</p> : <pre className="kb-kit-code">{file.text}</pre>}
			</>
		);
	}
	return (
		<>
			{head}
			<pre className="kb-kit-code kb-kit-diff">
				{foldedRows(entryLines(entry)).map((row, i) =>
					row.kind === "gap" ? (
						<span key={i} className="kb-kit-gap">
							{k.sameLines(row.count)}
						</span>
					) : (
						<span key={i} className={`kb-kit-line kb-kit-line-${row.op}`}>
							{row.op === "added" ? "+ " : row.op === "removed" ? "- " : "  "}
							{row.text}
						</span>
					),
				)}
			</pre>
		</>
	);
}
