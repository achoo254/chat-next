// A mention of a person in a message (@username or a name mention, such as
// a tag synced from Zalo or Telegram). Tapping it opens the person's card
// (mention-menu.tsx, loaded on the first tap): message them privately or see
// their profile. Works like the e-mail address button (email-entity.tsx).
import { Suspense, lazy, useRef, useState, type ReactNode } from "react";
import type { MentionTarget } from "./mention-menu.tsx";

const MentionMenu = lazy(() => import("./mention-menu.tsx"));

/** Gap between the mention and the card below it. */
const GAP_PX = 4;

interface OpenCard {
	readonly x: number;
	readonly y: number;
	readonly host: HTMLElement;
}

export function MentionEntity({ target, shown, className, children }: { target: MentionTarget; shown: string; className: string; children: ReactNode }) {
	"use no memo";
	const [card, setCard] = useState<OpenCard | null>(null);
	const anchor = useRef<HTMLButtonElement>(null);
	// A press on the mention while its card is open closes the card (outside
	// pointerdown) before the click arrives; that click must not reopen it.
	const pressedWhileOpen = useRef(false);
	const isOpen = card !== null;

	const open = (button: HTMLButtonElement) => {
		const rect = button.getBoundingClientRect();
		setCard({ x: rect.left, y: rect.bottom + GAP_PX, host: button.closest("dialog") ?? document.body });
	};
	const close = (done: boolean) => {
		setCard(null);
		if (done) anchor.current?.focus();
	};

	return (
		<>
			<button
				ref={anchor}
				type="button"
				className={`${className} entity`}
				aria-haspopup="menu"
				aria-expanded={isOpen}
				onPointerDown={() => {
					pressedWhileOpen.current = isOpen;
				}}
				onClick={(event) => {
					if (pressedWhileOpen.current) pressedWhileOpen.current = false;
					else open(event.currentTarget);
				}}
			>
				{children}
			</button>
			{card !== null && (
				<Suspense fallback={null}>
					<MentionMenu target={target} shown={shown} x={card.x} y={card.y} host={card.host} onClose={close} />
				</Suspense>
			)}
		</>
	);
}
