// Cài đặt: the board's name, the rhythm of its analyses and where they go,
// its alerts (quiet sources, pushes), pausing it, and deleting it in two
// steps (a confirmation, then its name typed).
import { useId, useState } from "react";
import { DialogHead, Modal, Switch } from "../messaging/ui/parts.tsx";
import { navigate, paths } from "../router.tsx";
import type { BoardSettings } from "./metrics-api.ts";
import { useBoard, useLoad } from "./metrics-data.ts";

export function SettingsTab() {
	const { api, board, copy, toast, errorText, reloadBoards } = useBoard();
	const [load, reload] = useLoad(`settings:${board.id}`, () => api.settings(board.id));
	const [renaming, setRenaming] = useState(false);
	const [deleting, setDeleting] = useState(false);
	const [pending, setPending] = useState<BoardSettings | null>(null);
	if (load.kind === "loading") return <p className="mb-state">{copy.loading}</p>;
	if (load.kind === "error") {
		return (
			<div className="mb-state" role="alert">
				<p>{copy.loadFailed}</p>
				<button type="button" className="btn" onClick={reload}>
					{copy.retry}
				</button>
			</div>
		);
	}
	const set = pending ?? load.data;
	const change = (next: BoardSettings) => {
		setPending(next);
		api.saveSettings(board.id, next).then(
			() => {
				setPending(null);
				reload();
				if (next.paused !== set.paused) reloadBoards();
			},
			(err: unknown) => {
				setPending(null);
				toast(errorText(err));
			},
		);
	};
	const row = (title: string, hint: string, checked: boolean, onChange: (v: boolean) => void) => (
		<div className="mb-set">
			<div className="mb-grow">
				<b>{title}</b>
				<div className="mb-muted mb-small">{hint}</div>
			</div>
			<Switch checked={checked} label={`${title}: ${hint}`} onChange={onChange} />
		</div>
	);
	return (
		<div className="mb-page">
			<section className="mb-card mb-settings">
				<div className="mb-set">
					<div className="mb-grow">
						<b>{copy.settings.name}</b>
						<div className="mb-muted">{board.name}</div>
					</div>
					<button type="button" className="btn btn-sm" onClick={() => setRenaming(true)}>
						{copy.settings.rename}
					</button>
				</div>
				{row(copy.settings.cadence, copy.settings.weekly, set.analysisWeekly, (v) => change({ ...set, analysisWeekly: v }))}
				{row(copy.settings.cadence, copy.settings.monthly, set.analysisMonthly, (v) => change({ ...set, analysisMonthly: v }))}
				{row(copy.settings.toChat, copy.settings.toChatHint, set.analysisToChat, (v) => change({ ...set, analysisToChat: v }))}
				{row(copy.settings.silence, copy.settings.silenceHint, set.silenceAlerts, (v) => change({ ...set, silenceAlerts: v }))}
				{row(copy.settings.push, copy.settings.pushHint, set.alertPush, (v) => change({ ...set, alertPush: v }))}
				{row(copy.settings.pause, copy.settings.pauseHint, set.paused, (v) => change({ ...set, paused: v }))}
				<div className="mb-set">
					<div className="mb-grow">
						<b>{copy.settings.delete}</b>
						<div className="mb-muted mb-small">{copy.settings.deleteHint}</div>
					</div>
					<button type="button" className="btn btn-sm bad" onClick={() => setDeleting(true)}>
						{copy.settings.deleteAction}
					</button>
				</div>
			</section>
			{renaming && <RenameDialog onClose={() => setRenaming(false)} />}
			{deleting && <DeleteDialog onClose={() => setDeleting(false)} />}
		</div>
	);
}

function RenameDialog({ onClose }: { onClose: () => void }) {
	const { api, board, copy, reloadBoards, toast, errorText } = useBoard();
	const id = useId();
	const [name, setName] = useState(board.name);
	const [busy, setBusy] = useState(false);
	const submit = () => {
		if (name.trim() === "" || busy) return;
		setBusy(true);
		api.renameBoard(board.id, name.trim()).then(
			() => {
				reloadBoards();
				onClose();
			},
			(err: unknown) => {
				setBusy(false);
				toast(errorText(err));
			},
		);
	};
	return (
		<Modal labelledBy={id} onClose={onClose} className="narrow">
			<form
				onSubmit={(e) => {
					e.preventDefault();
					submit();
				}}
			>
				<DialogHead id={id} title={copy.settings.rename} onClose={onClose} />
				<div className="dlg-body stack">
					<label className="mb-field">
						<span>{copy.settings.name}</span>
						<input value={name} maxLength={80} onChange={(e) => setName(e.target.value)} />
					</label>
				</div>
				<div className="dlg-foot">
					<button type="button" className="btn" onClick={onClose}>
						{copy.cancel}
					</button>
					<button type="submit" className="btn btn-primary" disabled={name.trim() === ""} aria-busy={busy}>
						{copy.save}
					</button>
				</div>
			</form>
		</Modal>
	);
}

/** Deleting a board: first what goes, then the board's name typed. */
function DeleteDialog({ onClose }: { onClose: () => void }) {
	const { api, board, copy, toast, errorText, reloadBoards } = useBoard();
	const id = useId();
	const [step, setStep] = useState<1 | 2>(1);
	const [typed, setTyped] = useState("");
	const [busy, setBusy] = useState(false);
	const remove = () => {
		if (typed.trim() !== board.name || busy) return;
		setBusy(true);
		api.deleteBoard(board.id).then(
			() => {
				onClose();
				reloadBoards();
				navigate(paths.metrics(), { replace: true });
			},
			(err: unknown) => {
				setBusy(false);
				toast(errorText(err));
			},
		);
	};
	return (
		<Modal labelledBy={id} onClose={onClose} className="narrow">
			<DialogHead id={id} title={copy.settings.deleteTitle} onClose={onClose} />
			<div className="dlg-body stack">
				{step === 1 ? (
					<p className="dlg-lede">{copy.settings.deleteStep1}</p>
				) : (
					<label className="mb-field">
						<span>{copy.settings.deleteStep2(board.name)}</span>
						<input value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" />
					</label>
				)}
			</div>
			<div className="dlg-foot">
				<button type="button" className="btn" onClick={onClose}>
					{copy.cancel}
				</button>
				{step === 1 ? (
					<button type="button" className="btn btn-danger" onClick={() => setStep(2)}>
						{copy.next}
					</button>
				) : (
					<button type="button" className="btn btn-danger" disabled={typed.trim() !== board.name} onClick={remove} aria-busy={busy}>
						{copy.settings.deleteConfirm}
					</button>
				)}
			</div>
		</Modal>
	);
}
