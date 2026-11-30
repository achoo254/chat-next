// The composer's one panel for emoji and stickers, as Telegram's: a tab for
// each, under the button at the end of the row. Without stickers (the chat
// takes no media, a message is being edited) it is the emoji alone. It opens
// on the tab used last. Esc or a press outside closes it and the caller
// returns focus to the button that opened it. Loaded when first opened; the
// stickers load with their tab.
import { Suspense, lazy, useEffect, useId, useRef, useState } from "react";
import { useScreensCopy } from "../copy/use-screens-copy.ts";
import { EmojiPicker } from "./emoji-picker.tsx";
import type { StickerTarget } from "./sticker-picker.tsx";
import "../../styles/expression-picker.css";

const StickerPicker = lazy(() => import("./sticker-picker.tsx").then((m) => ({ default: m.StickerPicker })));

type Tab = "emoji" | "stickers";
const TABS: readonly Tab[] = ["emoji", "stickers"];

/** The tab the panel opens on: the one used last on this page. */
let lastTab: Tab = "emoji";

function rememberTab(tab: Tab): void {
	lastTab = tab;
}

interface ExpressionPickerProps {
	onEmoji: (emoji: string) => void;
	/** Where a picked sticker goes; null when this chat takes none now. */
	stickers: StickerTarget | null;
	onClose: () => void;
}

export default function ExpressionPicker({ onEmoji, stickers, onClose }: ExpressionPickerProps) {
	const copy = useScreensCopy();
	const id = useId();
	const box = useRef<HTMLDivElement>(null);
	const closeRef = useRef(onClose);
	const [picked, setPicked] = useState<Tab>(lastTab);
	const tab = stickers === null ? "emoji" : picked;

	useEffect(() => {
		closeRef.current = onClose;
	}, [onClose]);

	// Escape, or a press outside the panel and its button, closes it.
	useEffect(() => {
		const onPointer = (event: PointerEvent) => {
			const anchor = box.current?.parentElement;
			if (anchor != null && event.target instanceof Node && !anchor.contains(event.target)) closeRef.current();
		};
		const onKey = (event: KeyboardEvent) => {
			if (event.key !== "Escape") return;
			event.preventDefault();
			event.stopPropagation();
			closeRef.current();
		};
		document.addEventListener("pointerdown", onPointer);
		document.addEventListener("keydown", onKey, true);
		return () => {
			document.removeEventListener("pointerdown", onPointer);
			document.removeEventListener("keydown", onKey, true);
		};
	}, []);

	const show = (next: Tab) => {
		rememberTab(next);
		setPicked(next);
	};
	const names: Record<Tab, string> = { emoji: copy.composer.emoji, stickers: copy.composer.sticker };

	return (
		<div ref={box} className="expression-pop" role="dialog" aria-label={stickers === null ? copy.composer.emoji : copy.composer.emojiAndStickers}>
			{stickers !== null && (
				<div className="expression-tabs" role="tablist" aria-label={copy.composer.emojiAndStickers}>
					{TABS.map((name) => (
						<button
							key={name}
							type="button"
							role="tab"
							id={`${id}-${name}`}
							aria-controls={`${id}-panel`}
							aria-selected={tab === name}
							data-id={`expression-tab-${name}`}
							onClick={() => show(name)}
						>
							{names[name]}
						</button>
					))}
				</div>
			)}
			<div id={`${id}-panel`} className="expression-panel" {...(stickers === null ? {} : { role: "tabpanel", "aria-labelledby": `${id}-${tab}` })}>
				{stickers !== null && tab === "stickers" ? (
					<Suspense fallback={null}>
						<StickerPicker {...stickers} onClose={onClose} />
					</Suspense>
				) : (
					<EmojiPicker mode="insert" onPick={onEmoji} onClose={onClose} />
				)}
			</div>
		</div>
	);
}
