// The composer's sticker panel: one tab per pack (the built-in packs every
// user has, then the user's own from a synced app), a grid of the pack's
// stickers, and a tap sends one. Esc closes and the caller returns focus to
// the button that opened it. Loaded when first opened.
import { cryptoRandomId } from "@achoo254/chat-platform";
import { useEffect, useRef, useState } from "react";
import { useScreensCopy } from "../copy/use-screens-copy.ts";
import { useServices } from "../data/services.tsx";
import type { PackSticker, StickerPack } from "../data/remote.ts";
import { useMediaFile, useNearViewport } from "../media/use-media.ts";
import "../../styles/sticker-picker.css";

type Packs = { readonly status: "loading" } | { readonly status: "failed" } | { readonly status: "ok"; readonly packs: readonly StickerPack[] };

interface StickerPickerProps {
	chatId: number;
	topicId: number;
	onClose: () => void;
}

/** One sticker of the grid: its picture once near the viewport. */
function StickerCell({ setName, sticker, disabled, onPick }: { setName: string; sticker: PackSticker; disabled: boolean; onPick: () => void }) {
	const [ref, near] = useNearViewport();
	const { state } = useMediaFile({ chatId: 0, seq: 0, fileId: sticker.media.fileId, stickerSet: setName, kind: "photo" }, near);
	return (
		<button ref={ref} type="button" data-id={`sticker-${setName}-${sticker.position}`} aria-label={sticker.emoji} title={sticker.emoji} disabled={disabled} onClick={onPick}>
			{state.status === "ok" ? <img src={state.url} alt="" decoding="async" /> : <span aria-hidden="true">{sticker.emoji}</span>}
		</button>
	);
}

export function StickerPicker({ chatId, topicId, onClose }: StickerPickerProps) {
	const copy = useScreensCopy().composer;
	const { remote, toasts } = useServices();
	const [packs, setPacks] = useState<Packs>({ status: "loading" });
	const [tab, setTab] = useState("");
	const [sending, setSending] = useState(false);

	const [attempt, setAttempt] = useState(0);
	const box = useRef<HTMLDivElement>(null);

	useEffect(() => {
		let active = true;
		remote.stickerPacks().then(
			(list) => {
				if (active) setPacks({ status: "ok", packs: list });
			},
			() => {
				if (active) setPacks({ status: "failed" });
			},
		);
		return () => {
			active = false;
		};
	}, [remote, attempt]);
	const retry = () => {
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

	const send = (setName: string, position: number) => {
		setSending(true);
		remote
			.sendSticker(chatId, topicId, setName, position, cryptoRandomId())
			.then(onClose)
			.catch(() => {
				setSending(false);
				toasts.show(copy.stickerSendFailed);
			});
	};

	const list = packs.status === "ok" ? packs.packs : [];
	const current = list.find((p) => p.setName === tab) ?? list[0];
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
							<StickerCell key={s.position} setName={current.setName} sticker={s} disabled={sending} onPick={() => send(current.setName, s.position)} />
						))}
					</div>
				</>
			)}
		</div>
	);
}
