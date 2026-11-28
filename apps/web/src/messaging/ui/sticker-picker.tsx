// The composer's sticker panel: one tab per pack (the built-in packs every
// user has, then the user's own from a synced app), a grid of the pack's
// stickers, and a tap sends one, answering the message being replied to. The
// server copies the pictures of the user's own pack when the panel shows it,
// so the panel asks again while some are still coming. Esc or a press outside
// closes it and the caller returns focus to the button that opened it.
// Loaded when first opened.
import { cryptoRandomId } from "@achoo254/chat-platform";
import { useEffect, useRef, useState } from "react";
import { useScreensCopy } from "../copy/use-screens-copy.ts";
import { useServices } from "../data/services.tsx";
import type { PackSticker, StickerPack } from "../data/remote.ts";
import { useMediaFile, useNearViewport } from "../media/use-media.ts";
import "../../styles/sticker-picker.css";

type Packs = { readonly status: "loading" } | { readonly status: "failed" } | { readonly status: "ok"; readonly packs: readonly StickerPack[] };

/** How often the panel asks again while the shown pack has pictures coming. */
const PENDING_POLL_MS = 3000;

interface StickerPickerProps {
	chatId: number;
	topicId: number;
	/** The message being answered; 0 for none. */
	replyToSeq: number;
	/** The sticker was sent. */
	onSent: () => void;
	onClose: () => void;
}

/** One sticker of the grid: its picture (a still image, or a clip that loops in place) once near the viewport. */
function StickerCell({ setName, sticker, disabled, onPick }: { setName: string; sticker: PackSticker; disabled: boolean; onPick: () => void }) {
	const [ref, near] = useNearViewport();
	const video = sticker.media.kind === "video";
	const { state } = useMediaFile({ chatId: 0, seq: 0, fileId: sticker.media.fileId, stickerSet: setName, kind: video ? "video" : "photo" }, near);
	return (
		<button ref={ref} type="button" data-id={`sticker-${setName}-${sticker.position}`} aria-label={sticker.emoji} title={sticker.emoji} disabled={disabled} onClick={onPick}>
			{state.status !== "ok" ? (
				<span aria-hidden="true">{sticker.emoji}</span>
			) : video ? (
				<video src={state.url} muted loop autoPlay playsInline aria-hidden="true" />
			) : (
				<img src={state.url} alt="" decoding="async" />
			)}
		</button>
	);
}

export function StickerPicker({ chatId, topicId, replyToSeq, onSent, onClose }: StickerPickerProps) {
	const copy = useScreensCopy().composer;
	const { remote, toasts } = useServices();
	const [packs, setPacks] = useState<Packs>({ status: "loading" });
	// The packs last read and their version: asking again with it costs no packs when nothing changed.
	const last = useRef<{ readonly version: string; readonly packs: readonly StickerPack[] } | null>(null);
	const [tab, setTab] = useState("");
	const [sending, setSending] = useState(false);
	const [attempt, setAttempt] = useState(0);
	// The random id of a sticker whose send failed: sending it again cannot post it twice.
	const retryIds = useRef(new Map<string, number>());
	const box = useRef<HTMLDivElement>(null);

	const list = packs.status === "ok" ? packs.packs : [];
	const current = list.find((p) => p.setName === tab) ?? list[0];
	const shown = current?.setName ?? tab;
	const pending = current !== undefined && current.pending > 0;

	// Read on opening, on a tab change (so the shown pack's pictures are copied), and again while some are coming.
	useEffect(() => {
		let active = true;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const read = () => {
			remote.stickerPacks(shown, last.current?.version ?? "").then(
				(answer) => {
					if (!active) return;
					const kept = answer.unchanged && last.current !== null ? last.current : { version: answer.version, packs: answer.packs };
					last.current = kept;
					setPacks({ status: "ok", packs: kept.packs });
					if (pending) timer = setTimeout(read, PENDING_POLL_MS);
				},
				() => {
					if (active && last.current === null) setPacks({ status: "failed" });
				},
			);
		};
		read();
		return () => {
			active = false;
			if (timer !== undefined) clearTimeout(timer);
		};
	}, [remote, attempt, shown, pending]);
	const retry = () => {
		last.current = null;
		setPacks({ status: "loading" });
		setAttempt((n) => n + 1);
	};

	// Escape, or a press outside the panel and its button, closes it.
	useEffect(() => {
		const onPointer = (event: PointerEvent) => {
			const anchor = box.current?.parentElement;
			if (anchor !== null && anchor !== undefined && event.target instanceof Node && !anchor.contains(event.target)) onClose();
		};
		const onKey = (event: KeyboardEvent) => {
			if (event.key !== "Escape") return;
			event.stopPropagation();
			onClose();
		};
		document.addEventListener("pointerdown", onPointer);
		document.addEventListener("keydown", onKey);
		return () => {
			document.removeEventListener("pointerdown", onPointer);
			document.removeEventListener("keydown", onKey);
		};
	}, [onClose]);

	const send = (pack: StickerPack, sticker: PackSticker) => {
		const key = `${chatId}:${pack.setName}:${sticker.position}:${replyToSeq}`;
		const randomId = retryIds.current.get(key) ?? cryptoRandomId();
		retryIds.current.set(key, randomId);
		setSending(true);
		remote
			.sendSticker(chatId, topicId, { setName: pack.setName, position: sticker.position, documentId: sticker.documentId }, replyToSeq, randomId)
			.then(() => {
				retryIds.current.delete(key);
				onSent();
				onClose();
			})
			.catch(() => {
				setSending(false);
				toasts.show(copy.stickerSendFailed);
			});
	};

	return (
		<div ref={box} className="sticker-pop" role="dialog" aria-label={copy.sticker} data-id="sticker-picker">
			{packs.status === "loading" && <p className="sticker-note">{copy.stickerLoading}</p>}
			{packs.status === "failed" && (
				<p className="sticker-note">
					{copy.stickerLoadFailed}{" "}
					<button type="button" className="btn" onClick={retry}>
						{copy.stickerRetry}
					</button>
				</p>
			)}
			{packs.status === "ok" && current === undefined && <p className="sticker-note">{copy.stickerEmpty}</p>}
			{current !== undefined && (
				<>
					{list.length > 1 && (
						<div className="sticker-tabs" role="tablist" aria-label={copy.stickerPacks}>
							{list.map((p) => (
								<button
									key={p.setName}
									type="button"
									role="tab"
									data-id={`sticker-pack-${p.setName}`}
									aria-selected={p.setName === current.setName}
									onClick={() => setTab(p.setName)}
								>
									{p.title}
								</button>
							))}
						</div>
					)}
					<div className="sticker-grid" role="group" aria-label={current.title}>
						{current.stickers.map((s) => (
							<StickerCell key={s.position} setName={current.setName} sticker={s} disabled={sending} onPick={() => send(current, s)} />
						))}
					</div>
					{current.pending > 0 && <p className="sticker-note">{copy.stickerLoading}</p>}
				</>
			)}
		</div>
	);
}
