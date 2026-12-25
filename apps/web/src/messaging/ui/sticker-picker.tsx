// The stickers of the composer's panel (expression-picker.tsx): a grid of one
// pack's stickers over a strip of the packs, each by its first sticker (the
// built-in packs every user has, then the user's own from a synced app). A
// tap sends a sticker, answering the message being replied to. The server
// copies the pictures of the user's own pack when the panel shows it, so the
// panel asks again while some are still coming. Loaded when first shown.
import { cryptoRandomId } from "@achoo254/chat-platform";
import { useEffect, useRef, useState } from "react";
import { useScreensCopy } from "../copy/use-screens-copy.ts";
import { useServices } from "../data/services.tsx";
import type { PackSticker, StickerPack } from "../data/remote.ts";
import { useMediaFile, useNearViewport } from "../media/use-media.ts";
import type { ReplyTarget } from "./ui-context.tsx";
import "../../styles/sticker-picker.css";

type Packs = { readonly status: "loading" } | { readonly status: "failed" } | { readonly status: "ok"; readonly packs: readonly StickerPack[] };

/** How often the panel asks again while the shown pack has pictures coming. */
const PENDING_POLL_MS = 3000;

/** Where a picked sticker goes. */
export interface StickerTarget extends ReplyTarget {
	chatId: number;
	topicId: number;
	/** The sticker was sent. */
	onSent: () => void;
}

interface StickerPickerProps extends StickerTarget {
	onClose: () => void;
}

/** A sticker's picture (a still image, or a clip that loops in place) once `near` the viewport; its emoji until then. */
function StickerPicture({ setName, sticker, near }: { setName: string; sticker: PackSticker; near: boolean }) {
	const video = sticker.media.kind === "video";
	const { state } = useMediaFile({ chatId: 0, seq: 0, fileId: sticker.media.fileId, stickerSet: setName, kind: video ? "video" : "photo" }, near);
	if (state.status !== "ok") return <span aria-hidden="true">{sticker.emoji}</span>;
	return video ? (
		<video src={state.url} muted loop autoPlay playsInline aria-hidden="true" />
	) : (
		<img src={state.url} alt="" decoding="async" />
	);
}

/** A pack in the strip: its first sticker, or its first letter while no picture of it is copied. */
function PackTab({ pack, selected, onSelect }: { pack: StickerPack; selected: boolean; onSelect: () => void }) {
	const [ref, near] = useNearViewport();
	const cover = pack.stickers[0];
	return (
		<button
			ref={ref}
			type="button"
			role="tab"
			data-id={`sticker-pack-${pack.setName}`}
			aria-label={pack.title}
			title={pack.title}
			aria-selected={selected}
			onClick={onSelect}
		>
			{cover === undefined ? (
				<span aria-hidden="true">{[...pack.title][0]?.toUpperCase()}</span>
			) : (
				<StickerPicture setName={pack.setName} sticker={cover} near={near} />
			)}
		</button>
	);
}

/** One sticker of the grid. */
function StickerCell({ setName, sticker, disabled, onPick }: { setName: string; sticker: PackSticker; disabled: boolean; onPick: () => void }) {
	const [ref, near] = useNearViewport();
	return (
		<button ref={ref} type="button" data-id={`sticker-${setName}-${sticker.position}`} aria-label={sticker.emoji} title={sticker.emoji} disabled={disabled} onClick={onPick}>
			<StickerPicture setName={setName} sticker={sticker} near={near} />
		</button>
	);
}

export function StickerPicker({ chatId, topicId, replyToSeq, replyQuote, onSent, onClose }: StickerPickerProps) {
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

	const send = (pack: StickerPack, sticker: PackSticker) => {
		const key = `${chatId}:${pack.setName}:${sticker.position}:${replyToSeq}:${replyQuote?.offset ?? ""}:${replyQuote?.text ?? ""}`;
		const randomId = retryIds.current.get(key) ?? cryptoRandomId();
		retryIds.current.set(key, randomId);
		setSending(true);
		remote
			.sendSticker(chatId, topicId, { setName: pack.setName, position: sticker.position, documentId: sticker.documentId }, replyToSeq, randomId, replyQuote)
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
		<div className="sticker-panel" data-id="sticker-picker">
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
					<h4 className="sticker-title">{current.title}</h4>
					{/* Each pack starts at its top. */}
					<div key={current.setName} className="sticker-scroll">
						<div className="sticker-grid" role="group" aria-label={current.title}>
							{current.stickers.map((s) => (
								<StickerCell key={s.position} setName={current.setName} sticker={s} disabled={sending} onPick={() => send(current, s)} />
							))}
						</div>
						{current.pending > 0 && <p className="sticker-note">{copy.stickerLoading}</p>}
					</div>
					{list.length > 1 && (
						<div className="sticker-packs" role="tablist" aria-label={copy.stickerPacks}>
							{list.map((p) => (
								<PackTab key={p.setName} pack={p} selected={p.setName === current.setName} onSelect={() => setTab(p.setName)} />
							))}
						</div>
					)}
				</>
			)}
		</div>
	);
}
