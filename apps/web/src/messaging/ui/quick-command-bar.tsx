// What the composer shows for its quick commands (quick-commands.ts): the
// list of commands while "/…" is typed in a chat without bots (/ai among
// them), and the chip of the last write, «Đã ghi …» with «Xem» and, when
// the write can be taken back, «Hoàn tác». The bot layer keeps its own
// command menu in chats with bots.
import { useState } from "react";
import type { OpenToken } from "../../components/plain-text-box.tsx";
import { AiMark } from "../../machines/ai-mark.tsx";
import type { ScreensCopy } from "../copy/vi-screens.ts";
import { quickMatches, type QuickChip } from "./quick-commands.ts";

export const QUICK_MENU_ID = (chatId: number) => `quick-cmds-${chatId}`;
/** An option's id, for the text box's aria-activedescendant. */
export const QUICK_OPTION_ID = (chatId: number, name: string) => `${QUICK_MENU_ID(chatId)}-${name}`;

export interface QuickMenuState {
	readonly matches: readonly string[];
	readonly index: number;
	fill(name: string): void;
	onKey(event: KeyboardEvent): boolean;
}

/** The list's state and keys: the "/" token filters, ↑ ↓ select, Tab or Enter put "/name " in the box. */
export function useQuickMenu(token: OpenToken | null): QuickMenuState {
	const [selected, setSelected] = useState(0);
	const matches = token === null ? [] : quickMatches(token.query);
	const index = Math.min(selected, Math.max(0, matches.length - 1));
	// In place of the token as typed, so undo takes it back; without a token the list is empty.
	const fill = (name: string) => token?.replace(`/${name} `);
	const onKey = (event: KeyboardEvent): boolean => {
		if (matches.length === 0) return false;
		const picked = matches[index];
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			setSelected((index + (event.key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length);
		} else if ((event.key === "Tab" || (event.key === "Enter" && !event.shiftKey)) && picked !== undefined) {
			fill(picked);
		} else {
			return false;
		}
		event.preventDefault();
		return true;
	};
	return { matches, index, fill, onKey };
}

export function QuickMenu({ chatId, menu, copy }: { chatId: number; menu: QuickMenuState; copy: ScreensCopy["quick"] }) {
	if (menu.matches.length === 0) return null;
	return (
		<div className="quick-menu" data-id="composer-quick-menu">
			<div className="menu-head">
				<AiMark name="commands" small />
				{copy.menu}
			</div>
			<ul role="listbox" id={QUICK_MENU_ID(chatId)} aria-label={copy.menu}>
				{menu.matches.map((name, position) => (
					// eslint-disable-next-line jsx-a11y/click-events-have-key-events -- options never take focus: the composer's text box handles the arrow keys, Tab and Enter for this listbox (onKey)
					<li
						key={name}
						id={QUICK_OPTION_ID(chatId, name)}
						role="option"
						data-id={`composer-quick-menu-${name}`}
						aria-selected={position === menu.index}
						onMouseDown={(event) => event.preventDefault()}
						onClick={() => menu.fill(name)}
					>
						<span>
							<span className="cmd">/{name}</span>
							<span className="desc">{copy.describe[name] ?? ""}</span>
						</span>
					</li>
				))}
			</ul>
		</div>
	);
}

export function QuickResultChip({ chip, copy, onClose }: { chip: QuickChip; copy: ScreensCopy["quick"]; onClose: () => void }) {
	const [state, setState] = useState<"idle" | "busy" | "undone" | "failed">("idle");
	const undo = chip.undo;
	const takeBack = () => {
		if (undo === null || state !== "idle") return;
		setState("busy");
		undo().then(
			(done) => setState(done ? "undone" : "failed"),
			() => setState("failed"),
		);
	};
	return (
		// Announced through the composer's one live region (its text there), not as a region of its own.
		<div className="quick-chip" role="group" aria-label={copy.label} data-id="composer-quick-chip">
			<span className="quick-chip-text" aria-live="polite">{state === "undone" ? copy.undone : state === "failed" ? copy.undoFailed : chip.text}</span>
			{state !== "undone" && chip.link !== "" && (
				<a href={chip.link} target="_blank" rel="noopener noreferrer" data-id="composer-quick-chip-view">
					{copy.view}
				</a>
			)}
			{state !== "undone" && chip.undoLink !== "" && (
				<a href={chip.undoLink} target="_blank" rel="noopener noreferrer" data-id="composer-quick-chip-undo">
					{copy.undo}
				</a>
			)}
			{(state === "idle" || state === "busy") && undo !== null && chip.undoLink === "" && (
				<button type="button" className="quick-chip-undo" disabled={state === "busy"} onClick={takeBack} data-id="composer-quick-chip-undo">
					{copy.undo}
				</button>
			)}
			<button type="button" className="icon-btn quick-chip-close" aria-label={copy.close} onClick={onClose}>
				×
			</button>
		</div>
	);
}
