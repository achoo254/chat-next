// The sources of one board, as Knowledge › Nguồn dữ liệu manages them (ADR
// 0040; the metric boards only show figures): one card per source (its chat,
// filter, status with «Im lặng», last message read, templates, metrics and
// messages to check) with «Dạy mẫu», pause or resume and removal; a file
// source lists its versions, a webhook source shows its URL, a manual source
// its notes and entry log. The last card adds a source.
import { useId, useState } from "react";
import { useServices } from "../messaging/data/services.tsx";
import { DialogHead, Modal } from "../messaging/ui/parts.tsx";
import { navigate, paths } from "../router.tsx";
import type { Source, SourceKind } from "./metrics-api.ts";
import { useBoard } from "./metrics-data.ts";
import { NotesDialog, VersionsDialog, WebhookDialog } from "./metrics-feed-dialogs.tsx";
import { refreshSourceChats } from "./metrics-gate.ts";

const ICONS: Readonly<Record<SourceKind, string>> = { chat: "💬", file: "📄", webhook: "🔗", manual: "✍️" };

function lastSeen(ms: number, locale: string): string {
	return new Intl.DateTimeFormat(locale, { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Ho_Chi_Minh" }).format(
		new Date(ms),
	);
}

/** The sources of the board in context, under its name, with «Thêm nguồn» (Knowledge › Nguồn dữ liệu shows one per board). */
export function BoardSources() {
	const { copy, sources, openAddSource, board } = useBoard();
	return (
		<section className="mb-hub-board" aria-label={board.name}>
			<div className="mb-filters">
				<h3>{board.name}</h3>
				<span className="mb-grow" />
				<button type="button" className="btn btn-primary btn-sm" onClick={() => openAddSource({ boardId: board.id, chatId: 0, seq: 0, sourceId: 0 })}>
					{copy.sources.add}
				</button>
			</div>
			<div className="mb-src-grid">
				{sources.map((s) => (
					<SourceCard key={s.id} source={s} />
				))}
				<button type="button" className="mb-card mb-src-add" onClick={() => openAddSource({ boardId: board.id, chatId: 0, seq: 0, sourceId: 0 })}>
					<span className="mb-plus" aria-hidden="true">
						+
					</span>
					<b>{copy.sources.add}</b>
					<span className="mb-small">{copy.sources.addHint}</span>
				</button>
			</div>
		</section>
	);
}

function SourceCard({ source }: { source: Source }) {
	const { api, copy, locale, reloadSources, openAddSource, toast, errorText, board } = useBoard();
	const { transport, self } = useServices();
	const [busy, setBusy] = useState(false);
	const [removing, setRemoving] = useState(false);
	const [open, setOpen] = useState<"" | "versions" | "webhook" | "notes">("");
	const filter =
		source.filter.mode === "keyword" ? copy.sources.filter.keyword(source.filter.keyword) : copy.sources.filter[source.filter.mode];
	const status = source.paused ? "paused" : source.status;
	const tone = status === "ok" ? "ok" : status === "paused" ? "" : "bad";
	const togglePause = () => {
		setBusy(true);
		api.setSourcePaused(source.id, !source.paused).then(
			() => {
				setBusy(false);
				reloadSources();
				refreshSourceChats(transport, self.id);
			},
			(err: unknown) => {
				setBusy(false);
				toast(errorText(err));
			},
		);
	};
	return (
		<article className="mb-card mb-src-card">
			<div className="mb-src-top">
				<span className="mb-src-icon" aria-hidden="true">
					{ICONS[source.kind]}
				</span>
				<div className="mb-grow">
					<b>{source.name}</b>
					<div className="mb-muted mb-small">
						{copy.sources.kinds[source.kind]}
						{source.kind === "chat" && ` · ${filter}`}
					</div>
				</div>
				<span className={`mb-chip ${tone}`}>{copy.sources.status[status]}</span>
			</div>
			{source.status === "error" && source.error !== "" && <p className="mb-small bad">{copy.sources.errors[source.error] ?? source.error}</p>}
			<div className="mb-src-meta mb-small mb-muted">
				<span>{source.lastItemAt === 0 ? copy.sources.noItem : copy.sources.lastItem(lastSeen(source.lastItemAt, locale))}</span>
				<span>{copy.sources.templates(source.templateCount)}</span>
				<span>{copy.sources.metrics(source.metricCount)}</span>
				{source.unmatchedCount > 0 && <span className="bad">{copy.sources.unmatched(source.unmatchedCount)}</span>}
			</div>
			<div className="mb-acts">
				{source.kind !== "manual" && (
					<button type="button" className="btn btn-sm" onClick={() => openAddSource({ boardId: board.id, chatId: source.chatId, seq: 0, sourceId: source.id })}>
						{copy.sources.teach}
					</button>
				)}
				{source.kind === "file" && (
					<button type="button" className="btn btn-sm" onClick={() => setOpen("versions")}>
						{copy.feeds.versions}
					</button>
				)}
				{source.kind === "webhook" && (
					<button type="button" className="btn btn-sm" onClick={() => setOpen("webhook")}>
						{copy.feeds.url}
					</button>
				)}
				{source.kind === "manual" && (
					<button type="button" className="btn btn-sm" onClick={() => setOpen("notes")}>
						{copy.feeds.notes}
					</button>
				)}
				{source.kind === "chat" && (
					<button type="button" className="btn btn-sm" onClick={() => navigate(paths.chat(source.chatId))}>
						{copy.sources.openChat}
					</button>
				)}
				<button type="button" className="btn btn-sm" onClick={togglePause} aria-busy={busy}>
					{source.paused ? copy.sources.resume : copy.sources.pause}
				</button>
				<button type="button" className="btn-danger-text" onClick={() => setRemoving(true)}>
					{copy.sources.remove}
				</button>
			</div>
			{removing && <RemoveDialog source={source} onClose={() => setRemoving(false)} />}
			{open === "versions" && <VersionsDialog source={source} onClose={() => setOpen("")} />}
			{open === "webhook" && <WebhookDialog source={source} onClose={() => setOpen("")} />}
			{open === "notes" && <NotesDialog source={source} onClose={() => setOpen("")} />}
		</article>
	);
}

function RemoveDialog({ source, onClose }: { source: Source; onClose: () => void }) {
	const { api, copy, reloadSources, reloadMetrics, toast, errorText } = useBoard();
	const { transport, self } = useServices();
	const id = useId();
	const [busy, setBusy] = useState(false);
	const remove = () => {
		setBusy(true);
		api.deleteSource(source.id).then(
			() => {
				onClose();
				reloadSources();
				reloadMetrics();
				refreshSourceChats(transport, self.id);
			},
			(err: unknown) => {
				setBusy(false);
				toast(errorText(err));
			},
		);
	};
	return (
		<Modal labelledBy={id} onClose={onClose} className="narrow">
			<DialogHead id={id} title={copy.sources.removeTitle} onClose={onClose} />
			<div className="dlg-body stack">
				<p className="dlg-lede">{source.kind === "webhook" ? copy.feeds.removeWebhookBody : copy.sources.removeBody}</p>
			</div>
			<div className="dlg-foot">
				<button type="button" className="btn" onClick={onClose}>
					{copy.cancel}
				</button>
				<button type="button" className="btn btn-danger" onClick={remove} aria-busy={busy}>
					{copy.sources.removeConfirm}
				</button>
			</div>
		</Modal>
	);
}
