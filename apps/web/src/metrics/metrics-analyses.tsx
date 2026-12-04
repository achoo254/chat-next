// Phân tích: the AI analyses of the board (written on the user's machine,
// which gets aggregated figures only) with their suggestions to watch or
// dismiss, and «Phân tích lại ngay», which asks the machine for one now.
import { useState } from "react";
import { navigate, paths } from "../router.tsx";
import type { Analysis, AnalysisKind, Suggestion, SuggestionStatus } from "./metrics-api.ts";
import { useBoard, useLoad } from "./metrics-data.ts";
import { parseDay } from "./metrics-model.ts";

export function AnalysesTab() {
	const { api, board, copy, toast, errorText } = useBoard();
	const [kind, setKind] = useState<AnalysisKind>("month");
	const [load, reload] = useLoad(`analyses:${board.id}:${kind}`, () => api.analyses(board.id, kind));
	const [picked, setPicked] = useState(0);
	const [busy, setBusy] = useState(false);
	const runNow = () => {
		setBusy(true);
		api.requestAnalysis(board.id).then(
			() => {
				setBusy(false);
				toast(copy.analyses.requested);
			},
			(err: unknown) => {
				setBusy(false);
				toast(errorText(err));
			},
		);
	};
	const list = load.kind === "ready" ? load.data : [];
	const current = list.find((a) => a.id === picked) ?? list[0];
	return (
		<div className="mb-page">
			<div className="mb-filters">
				{(["week", "month"] as const).map((k) => (
					<button key={k} type="button" className="mb-pill" aria-pressed={kind === k} onClick={() => setKind(k)}>
						{copy.analyses[k]}
					</button>
				))}
				<span className="mb-grow" />
				<button type="button" className="btn btn-primary btn-sm" onClick={runNow} aria-busy={busy}>
					{copy.analyses.runNow}
				</button>
			</div>
			{load.kind === "loading" && <p className="mb-muted">{copy.loading}</p>}
			{load.kind === "error" && (
				<div className="mb-state" role="alert">
					<p>{copy.loadFailed}</p>
					<button type="button" className="btn" onClick={reload}>
						{copy.retry}
					</button>
				</div>
			)}
			{load.kind === "ready" && list.length === 0 && (
				<div className="mb-card mb-empty">
					<b>{copy.analyses.emptyTitle}</b>
					<p className="mb-muted">{copy.analyses.emptyBody}</p>
				</div>
			)}
			{current !== undefined && (
				<div className="mb-row2">
					<ul className="mb-card mb-list">
						{list.map((a) => (
							<li key={a.id} className="mb-list-item">
								<button type="button" className="mb-analysis" aria-pressed={a.id === current.id} onClick={() => setPicked(a.id)}>
									{a.suggestions.some((s) => s.status === "new") && <span className="mb-chip acc">{copy.analyses.status.new}</span>}
									<span className="mb-grow">
										<b>{titleOf(a, copy)}</b>
										<span className="mb-muted mb-small"> · {copy.analyses.usedSources(a.sourcesUsed.length)}</span>
									</span>
									{a.needsReview && (
										<span className="mb-chip warn" title={copy.analyses.needsReviewHint}>
											{copy.analyses.needsReview}
										</span>
									)}
								</button>
								{a.kbDocumentId !== "" && (
									<button type="button" className="mb-link" onClick={() => navigate(paths.kb(`/d/${a.kbDocumentId}`))}>
										{copy.analyses.openInKb}
									</button>
								)}
							</li>
						))}
					</ul>
					<Suggestions analysis={current} onChanged={reload} />
				</div>
			)}
		</div>
	);
}

function titleOf(a: Analysis, copy: ReturnType<typeof useBoard>["copy"]): string {
	const d = parseDay(a.periodStart);
	if (d === null) return a.periodStart;
	return a.kind === "month" ? copy.analyses.monthOf(d.month, d.year) : copy.analyses.weekOf(`${d.day}/${d.month}`);
}

function Suggestions({ analysis, onChanged }: { analysis: Analysis; onChanged: () => void }) {
	const { api, copy, toast, errorText } = useBoard();
	const set = (s: Suggestion, status: SuggestionStatus) => {
		api.setSuggestionStatus(s.id, status).then(onChanged, (err: unknown) => toast(errorText(err)));
	};
	return (
		<section className="mb-card" aria-labelledby="mb-sugg">
			<h3 id="mb-sugg">{copy.analyses.suggestions}</h3>
			{analysis.suggestions.length === 0 ? (
				<p className="mb-muted">{copy.analyses.noSuggestions}</p>
			) : (
				analysis.suggestions.map((s) => (
					<div key={s.id} className="mb-sugg">
						<p>{s.text}</p>
						<div className="mb-acts">
							<span className={`mb-chip${s.status === "new" ? " acc" : ""}`}>{copy.analyses.status[s.status]}</span>
							{s.status !== "watching" && s.status !== "dismissed" && (
								<button type="button" className="btn btn-sm" onClick={() => set(s, "watching")}>
									{copy.analyses.watch}
								</button>
							)}
							{s.status !== "dismissed" ? (
								<button type="button" className="btn btn-sm" onClick={() => set(s, "dismissed")}>
									{copy.analyses.dismiss}
								</button>
							) : (
								<button type="button" className="btn btn-sm" onClick={() => set(s, "new")}>
									{copy.analyses.restore}
								</button>
							)}
						</div>
					</div>
				))
			)}
			<p className="mb-muted mb-small">{copy.analyses.dismissedNote}</p>
		</section>
	);
}
