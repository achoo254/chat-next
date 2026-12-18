// What a message of a chat that sends on to another app (Chat Bridge, ADR 0022)
// says about its way there: the mark on its time line, the row under a failed one,
// and a notice when the app refuses a pin or a change (the composer's placeholder names the app). Loaded on demand (only a connected chat needs
// it), with its own copy, so none of it weighs on the startup chunk.
import { useEffect, useState } from "react";
import type { BridgeOutboxItem } from "../settings/bridge-api.ts";
import { bridgeClient } from "../settings/bridge-delivery.ts";
import { useBridgeCopy } from "../settings/use-bridge-copy.ts";
import { useCopy } from "../copy/use-copy.ts";
import { useServices } from "../data/services.tsx";
import { bridgeAppName, itemOf, useDeliveryContext } from "./bridge-delivery.tsx";
import { LabelledIcon } from "./chat-row.tsx";

export { watchDelivery } from "./bridge-delivery-watch.ts";

type Copy = ReturnType<typeof useBridgeCopy>["delivery"];

/** The feature a refused change belongs to, for the notice. */
const STATE_OP_FEATURE: Partial<Record<BridgeOutboxItem["op"], string>> = {
	set_topic: "topics",
	set_info: "info",
	set_mute: "notify",
	set_dialog_pin: "dialog",
	set_unread_mark: "dialog",
};

const unfinished = (item: BridgeOutboxItem): boolean => item.status === "failed" || item.status === "unknown";

/** What a message that did not go out says, for the time line and the row under it. */
function noteOf(t: Copy, item: BridgeOutboxItem, app: string): string {
	if (item.status === "unknown") return t.unknown(app);
	return item.op === "send" ? (fileReason(t, item.lastError, app) ?? t.failed(app)) : t.editFailed(app);
}

/** Why a file was refused, from the reason the server keeps (the adapter's error), or null for any other failure. */
function fileReason(t: Copy, lastError: string, app: string): string | null {
	if (lastError.includes("file too large")) return t.fileTooLarge(app);
	if (lastError.includes("file_caption")) return t.fileCaption(app);
	if (lastError.includes("file_not_sendable")) return t.fileNotSendable(app);
	return null;
}

/** The mark that replaces the "sent" tick while a message is on its way or did not go out. */
export function BridgeStamp({ item, app }: { item: BridgeOutboxItem; app: string }) {
	"use no memo";
	const t = useBridgeCopy().delivery;
	const name = bridgeAppName(app);
	return unfinished(item) ? (
		<LabelledIcon name="alert" label={noteOf(t, item, name)} className="fail" />
	) : (
		<LabelledIcon name="clock" label={t.sending(name)} />
	);
}

/** The row under a message that failed or whose result is unknown: why, and what to do (resend; delete a send, dismiss an edit). */
export function BridgeFailedRow({ chatId, seq }: { chatId: number; seq: number }) {
	"use no memo";
	const t = useBridgeCopy().delivery;
	const copy = useCopy();
	const { source, toasts } = useServices();
	const delivery = useDeliveryContext();
	const item = itemOf(delivery, seq);
	if (delivery === null || item === null || !unfinished(item)) return null;
	return (
		<div className="failed-row" role="status">
			{noteOf(t, item, bridgeAppName(delivery.app))}
			<button type="button" className="btn btn-sm" onClick={() => delivery.retry(seq)}>
				{t.resend}
			</button>
			{item.op === "send" ? (
				<button
					type="button"
					className="btn btn-sm btn-quiet"
					onClick={() => {
						source.deleteMessages(chatId, [seq], true).catch(() => toasts.show(copy.common.failed));
					}}
				>
					{t.discard}
				</button>
			) : (
				<button type="button" className="btn btn-sm btn-quiet" onClick={() => delivery.dismiss(seq)}>
					{t.dismiss}
				</button>
			)}
		</div>
	);
}

/** How long the row says the file is on its way before it offers to ask again (the message changes by itself once the file is back). */
const RESTORE_WAIT_MS = 60_000;

/** The row under a synced message whose file Chat dropped after 7 days: says so, and asks the app for the file again. */
export function BridgeRestoreRow({ chatId, seq, app }: { chatId: number; seq: number; app: string }) {
	"use no memo";
	const t = useBridgeCopy().delivery;
	const { transport, toasts } = useServices();
	const [asked, setAsked] = useState(false);
	useEffect(() => {
		if (!asked) return;
		const timer = setTimeout(() => setAsked(false), RESTORE_WAIT_MS);
		return () => clearTimeout(timer);
	}, [asked]);
	const name = bridgeAppName(app);
	const restore = () => {
		setAsked(true);
		bridgeClient(transport)
			.restoreFile(chatId, seq)
			.catch(() => {
				setAsked(false);
				toasts.show(t.restoreFailed);
			});
	};
	return (
		<div className="failed-row" role="status">
			<span>{asked ? t.restoring(name) : t.fileExpired(name)}</span>
			{!asked && (
				<button type="button" className="btn btn-sm" onClick={restore}>
					{t.restoreFile}
				</button>
			)}
		</div>
	);
}

/** Tells, once each, a pin or a change the app refused; it draws nothing. */
export function BridgeRefusals({ app, refused }: { app: string; refused: readonly BridgeOutboxItem[] }) {
	"use no memo";
	const copy = useBridgeCopy();
	const t = copy.delivery;
	const { toasts } = useServices();
	useEffect(() => {
		for (const item of refused) {
			const app_ = bridgeAppName(app);
			if (item.op === "pin_message" || item.op === "pin_topic") toasts.show(t.pinRefused(app_, item.op === "pin_topic"));
			else toasts.show(t.changeRefused(app_, copy.features.name[STATE_OP_FEATURE[item.op] ?? ""] ?? STATE_OP_FEATURE[item.op] ?? ""));
		}
	}, [refused, toasts, t, copy, app]);
	return null;
}
