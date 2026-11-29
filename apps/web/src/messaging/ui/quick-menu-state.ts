// The state and keys of the composer's quick command list (quick-command-bar.tsx draws it, loaded with the
// first "/" typed): here, in the composer's own chunk, so the text box keeps its keys before the list loads.
import { useState } from "react";
import type { OpenToken } from "../../components/plain-text-box.tsx";
import { quickMatches } from "./quick-commands.ts";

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
