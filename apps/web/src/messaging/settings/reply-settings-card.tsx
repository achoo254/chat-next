// Settings › Kết nối ứng dụng › «Trợ lý trả lời»: how many reply analyses the
// user's machines may run a day (60 by default) and how many of those on the
// strong model (15), with today's count (days in Asia/Saigon). Shown once a
// Telegram account is connected; loaded with that page.
import { useEffect, useState, type FormEvent } from "react";
import type { ReplySettingsState } from "../data/reply-assistant-api.ts";
import { replyAssistantClient } from "../data/reply-assistant-client.ts";
import { useServices } from "../data/services.tsx";
import { useDomId } from "../ui/parts.tsx";
import { useReplyCopy } from "../ui/use-reply-copy.ts";

export const DAILY_CAP_MAX = 500;

/** The caps the server takes: daily 1 to 500, strong model 0 to the daily cap; null otherwise. */
export function validCaps(daily: string, opus: string): { dailyCap: number; opusCap: number } | null {
	const dailyCap = Number(daily);
	const opusCap = Number(opus);
	if (!Number.isInteger(dailyCap) || !Number.isInteger(opusCap) || daily.trim() === "" || opus.trim() === "") return null;
	if (dailyCap < 1 || dailyCap > DAILY_CAP_MAX || opusCap < 0 || opusCap > dailyCap) return null;
	return { dailyCap, opusCap };
}

export default function ReplySettingsCard() {
	const t = useReplyCopy();
	const { transport, toasts } = useServices();
	const api = replyAssistantClient(transport);
	const [state, setState] = useState<ReplySettingsState | null>(null);
	const [daily, setDaily] = useState("");
	const [opus, setOpus] = useState("");
	const [busy, setBusy] = useState(false);
	const [invalid, setInvalid] = useState(false);
	const id = useDomId("reply-settings");

	useEffect(() => {
		let live = true;
		api.settings().then(
			(value) => {
				if (!live) return;
				setState(value);
				setDaily(String(value.settings.dailyCap));
				setOpus(String(value.settings.opusCap));
			},
			() => undefined,
		);
		return () => {
			live = false;
		};
	}, [api]);

	// Not loaded (or the server has no reply assistant): the page shows nothing of it.
	if (state === null) return null;
	const save = (event: FormEvent) => {
		event.preventDefault();
		const caps = validCaps(daily, opus);
		setInvalid(caps === null);
		if (caps === null || busy) return;
		setBusy(true);
		api.setSettings(caps).then(
			(settings) => {
				setState({ ...state, settings });
				toasts.show(t.settings.saved);
				setBusy(false);
			},
			() => {
				toasts.show(t.failed);
				setBusy(false);
			},
		);
	};

	return (
		<section className="card br-account" data-id="reply-settings" aria-labelledby={id}>
			<h2 className="br-title" id={id}>
				{t.settings.title}
			</h2>
			<form className="pad-x stack" onSubmit={save}>
				<p className="note">{t.settings.lede}</p>
				<div className="field">
					<label htmlFor={`${id}-daily`}>{t.settings.dailyCap}</label>
					<input id={`${id}-daily`} className="input" type="number" min={1} max={DAILY_CAP_MAX} value={daily} aria-invalid={invalid} onChange={(event) => setDaily(event.target.value)} />
				</div>
				<div className="field">
					<label htmlFor={`${id}-opus`}>{t.settings.opusCap}</label>
					<input id={`${id}-opus`} className="input" type="number" min={0} max={DAILY_CAP_MAX} value={opus} aria-invalid={invalid} onChange={(event) => setOpus(event.target.value)} />
				</div>
				{invalid && (
					<p className="error-text" role="alert">
						{t.settings.invalid}
					</p>
				)}
				<p className="note">{t.settings.today(state.runsToday, state.opusRunsToday)}</p>
				<div>
					<button type="submit" className="btn btn-primary btn-sm" disabled={busy} aria-busy={busy}>
						{t.settings.save}
					</button>
				</div>
			</form>
		</section>
	);
}
