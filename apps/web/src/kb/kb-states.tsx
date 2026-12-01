// The states of the Knowledge screens (approved mockup States.dc.html): empty,
// loading, error, offline, not found, read-only while data moves. Each has
// the illustration kept from the previous knowledge base where the mockup
// gives one.
import { useEffect, useState, type ReactNode } from "react";
import type { KbError, KbStatus } from "./kb-api.ts";
import { STATE_ART, type StateArt } from "./kb-art.ts";
import { useKbCopy } from "./use-kb-copy.ts";

interface StatePanelProps {
	readonly art?: StateArt;
	readonly title: string;
	readonly body: string;
	readonly action?: ReactNode;
	/** Shown in place of a whole page (role="alert" for failures). */
	readonly alert?: boolean;
	readonly id?: string;
}

export function StatePanel({ art, title, body, action, alert = false, id }: StatePanelProps) {
	return (
		<section className="kb-state" role={alert ? "alert" : undefined} data-id={id}>
			{art !== undefined && <img src={STATE_ART[art]} alt="" width={120} height={120} />}
			<h2>{title}</h2>
			<p>{body}</p>
			{action}
		</section>
	);
}

/** How long a load may take before the loader offers to try again. */
export const SLOW_MS = 10_000;

export function LoadingState({ onRetry }: { onRetry?: () => void }) {
	const copy = useKbCopy();
	const [slow, setSlow] = useState(false);
	useEffect(() => {
		const timer = setTimeout(() => setSlow(true), SLOW_MS);
		return () => clearTimeout(timer);
	}, []);
	return (
		<section className="kb-state kb-loading" aria-busy="true" aria-live="polite">
			<span className="kb-spinner" aria-hidden="true" />
			<p>{copy.states.loading}</p>
			{slow && (
				<>
					<p className="muted">{copy.states.loadingSlow}</p>
					{onRetry !== undefined && (
						<button type="button" className="btn" onClick={onRetry}>
							{copy.common.retry}
						</button>
					)}
				</>
			)}
		</section>
	);
}

/** A failed load: offline, gone, held for maintenance, or the server failing. */
export function ErrorState({ error, onRetry }: { error: KbError; onRetry: () => void }) {
	const copy = useKbCopy();
	const retry = (
		<button type="button" className="btn btn-primary" onClick={onRetry}>
			{copy.common.retry}
		</button>
	);
	const offline = error.kind === "network" && typeof navigator !== "undefined" && !navigator.onLine;
	if (offline) return <StatePanel art="offline" title={copy.states.offlineTitle} body={copy.states.offlineBody} action={retry} alert id="kb-offline" />;
	switch (error.kind) {
		case "not_found":
			return <StatePanel art="gone" title={copy.states.notFoundTitle} body={copy.states.notFoundBody} alert id="kb-not-found" />;
		case "closed":
			return <StatePanel art="error" title={copy.states.closedTitle} body={copy.states.closedBody} action={retry} alert id="kb-closed" />;
		case "disabled":
			return <StatePanel art="error" title={copy.states.disabledTitle} body={copy.states.disabledBody} alert id="kb-disabled" />;
		default:
			return <StatePanel art="error" title={copy.states.errorTitle} body={copy.states.errorBody} action={retry} alert id="kb-error" />;
	}
}

/** "Tạm thời chỉ xem được": the knowledge base reads but does not write now. */
export function ReadOnlyBanner({ status }: { status: KbStatus }) {
	const copy = useKbCopy();
	if (status.writable) return null;
	const title = status.hold ? copy.states.holdTitle : copy.states.migratingTitle;
	const body = status.hold ? copy.states.holdBody : copy.states.migratingBody;
	return (
		<div className="kb-banner" role="status" data-id="kb-read-only">
			<strong>{title}</strong>
			<span>{body}</span>
		</div>
	);
}
