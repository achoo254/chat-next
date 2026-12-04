// «Lịch sử phiên bản» of a document: every version for its owner, newest
// first; one opens with its text, or compared block by block with the
// current version, and its owner restores it as a new version (made from the
// current one, so a version written meanwhile is never overwritten).
import { useEffect, useState } from "react";
import { Icon } from "../components/screen-icons.tsx";
import { useServices } from "../messaging/data/services.tsx";
import { BackLink, navigate } from "../router.tsx";
import { kbErrorKind, newOpId, type KbDocumentView, type KbVersion, type KbVersionInfo } from "./kb-api.ts";
import { KEYS, useDocument, useKb } from "./kb-data.ts";
import { ConfirmDialog } from "./kb-dialogs.tsx";
import { diffBlocks } from "./kb-diff.ts";
import { errorText } from "./kb-errors.ts";
import { KbMarkdown, resolveWikilinks, type MarkdownContext } from "./kb-markdown.tsx";
import { nowSeconds, relativeTime, titleOf } from "./kb-model.ts";
import { kbPaths } from "./kb-paths.ts";
import { ErrorState, LoadingState } from "./kb-states.tsx";
import type { KbCopy } from "./copy-vi.ts";
import { useKbCopy } from "./use-kb-copy.ts";

type Load<T> = { readonly kind: "loading" } | { readonly kind: "error"; readonly error: unknown } | { readonly kind: "ready"; readonly value: T };

export function HistoryPage({ id }: { id: string }) {
	const { data } = useKb();
	const view = useDocument(id);
	if (view.status === "loading") return <LoadingState />;
	if (view.status === "error") return <ErrorState error={view.error} onRetry={() => data.reload(KEYS.document(id))} />;
	return <History view={view.value} />;
}

function versionMeta(v: KbVersionInfo, copy: KbCopy): string {
	const how = v.restoredFrom > 0 ? copy.history.restoredFrom(v.restoredFrom) : (copy.history.via[v.via] ?? v.via);
	return [relativeTime(v.createdAt, nowSeconds(), copy), how, v.aiMade ? copy.history.ai : ""].filter((s) => s !== "").join(" · ");
}

function History({ view }: { view: KbDocumentView }) {
	const copy = useKbCopy();
	const { api, data, selfId, status } = useKb();
	const { toasts } = useServices();
	const doc = view.document;
	const [attempt, setAttempt] = useState(0);
	const [versions, setVersions] = useState<Load<readonly KbVersionInfo[]>>({ kind: "loading" });
	const [picked, setPicked] = useState(0);
	/** The version last loaded (or failing), for `picked` only when its number says so. */
	const [loaded, setShown] = useState<{ readonly picked: number; readonly load: Load<KbVersion> } | null>(null);
	const [compare, setCompare] = useState(true);
	const [confirming, setConfirming] = useState(false);

	useEffect(() => {
		let live = true;
		api.versions(doc.id).then(
			(value) => {
				if (!live) return;
				setVersions({ kind: "ready", value });
				// The version before the current one is the one most often looked for.
				setPicked((now) => (now !== 0 ? now : (value[1]?.version ?? value[0]?.version ?? 0)));
			},
			(error: unknown) => live && setVersions({ kind: "error", error }),
		);
		return () => {
			live = false;
		};
	}, [api, doc.id, doc.version, attempt]);

	useEffect(() => {
		if (picked === 0) return;
		let live = true;
		api.version(doc.id, picked).then(
			(value) => live && setShown({ picked, load: { kind: "ready", value } }),
			(error: unknown) => live && setShown({ picked, load: { kind: "error", error } }),
		);
		return () => {
			live = false;
		};
	}, [api, doc.id, picked]);

	const restore = async () => {
		try {
			await api.restoreVersion(doc.id, picked, doc.version, newOpId());
			data.reload(KEYS.document(doc.id), KEYS.documents);
			toasts.show(copy.history.restored);
			navigate(kbPaths.doc(doc.id));
		} catch (err) {
			const kind = kbErrorKind(err);
			if (kind === "conflict") {
				data.reload(KEYS.document(doc.id));
				setAttempt((n) => n + 1);
				toasts.show(copy.history.changedSince);
			} else toasts.show(errorText(kind, copy));
			throw err;
		}
	};

	const shown: Load<KbVersion> | null = picked === 0 ? null : loaded?.picked === picked ? loaded.load : { kind: "loading" };
	const context: MarkdownContext = { copy, wikilink: resolveWikilinks(view.outgoing), imageUrls: view.imageUrls };
	const own = doc.ownerId === selfId;
	return (
		<div className="kb-history">
			<div className="kb-reader-bar">
				<BackLink fallback={kbPaths.doc(doc.id)} className="icon-btn kb-back" label={copy.editor.back}>
					<Icon name="back" />
				</BackLink>
				<div className="grow">
					<h1>{copy.history.title}</h1>
					<span className="muted">{titleOf(doc, copy)}</span>
				</div>
			</div>
			<p className="muted kb-history-lede">{copy.history.lede}</p>
			<div className="kb-history-main">
				<nav className="kb-history-list" aria-label={copy.history.list}>
					{versions.kind === "loading" && <LoadingState />}
					{versions.kind === "error" && <p role="alert">{errorText(kbErrorKind(versions.error), copy)}</p>}
					{versions.kind === "ready" && (
						<ol>
							{versions.value.map((v) => (
								<li key={v.version}>
									<button type="button" aria-current={picked === v.version ? "true" : undefined} onClick={() => setPicked(v.version)}>
										<strong>
											{copy.history.version(v.version)}
											{v.version === doc.version && ` · ${copy.history.current}`}
										</strong>
										<span className="muted">{versionMeta(v, copy)}</span>
										{v.summary !== "" && <span className="muted">{v.summary}</span>}
									</button>
								</li>
							))}
						</ol>
					)}
				</nav>
				<section className="kb-history-view" aria-live="polite">
					{shown === null && <p className="muted">{copy.history.pick}</p>}
					{shown?.kind === "loading" && <LoadingState />}
					{shown?.kind === "error" && <p role="alert">{errorText(kbErrorKind(shown.error), copy)}</p>}
					{shown?.kind === "ready" && (
						<>
							<div className="kb-history-head">
								<h2 className="grow">{copy.history.version(shown.value.info.version)}</h2>
								{shown.value.info.version !== doc.version && (
									<div className="kb-size" role="group" aria-label={copy.history.compare}>
										<button type="button" aria-pressed={compare} onClick={() => setCompare(true)}>
											{copy.history.compare}
										</button>
										<button type="button" aria-pressed={!compare} onClick={() => setCompare(false)}>
											{copy.history.showText}
										</button>
									</div>
								)}
								{own && status.writable && shown.value.info.version !== doc.version && (
									<button type="button" className="btn btn-primary btn-sm" onClick={() => setConfirming(true)}>
										{copy.history.restore}
									</button>
								)}
							</div>
							<VersionText version={shown.value} current={view.markdown} compare={compare && shown.value.info.version !== doc.version} context={context} copy={copy} />
						</>
					)}
				</section>
			</div>
			{confirming && (
				<ConfirmDialog
					title={copy.history.restoreTitle(picked)}
					body={copy.history.restoreBody}
					confirm={copy.history.restore}
					cancel={copy.common.cancel}
					onConfirm={restore}
					onClose={() => setConfirming(false)}
				/>
			)}
		</div>
	);
}

/** A version's text, or what the current version added (+) and no longer has (−) since it. */
function VersionText({ version, current, compare, context, copy }: { version: KbVersion; current: string; compare: boolean; context: MarkdownContext; copy: KbCopy }) {
	if (!compare) {
		return (
			<article className="kb-article">
				{version.info.title !== "" && <h1>{version.info.title}</h1>}
				<KbMarkdown markdown={version.markdown} context={context} />
			</article>
		);
	}
	const blocks = diffBlocks(version.markdown, current);
	if (blocks.every((b) => b.op === "same")) return <p className="muted">{copy.history.noChanges}</p>;
	return (
		<article className="kb-article">
			{blocks.map((block, i) => (
				<div key={i} className={`kb-diff kb-diff-${block.op}`}>
					{block.op !== "same" && <span className="kb-diff-label">{block.op === "added" ? copy.history.added : copy.history.removed}</span>}
					<KbMarkdown markdown={block.text} context={context} />
				</div>
			))}
		</article>
	);
}
