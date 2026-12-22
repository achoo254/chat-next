// Where a contact profile the AI proposed can go from a session shown in the
// Chat app's AI panel: the profile's form. Null on the AI Agent screens and in
// a chat that is no private Telegram one, where the card only shows it.
import { createContext } from "react";

export interface ProfileDraft {
	readonly summary: string;
	readonly topics: readonly string[];
}

export const ReviewProfileContext = createContext<((draft: ProfileDraft) => void) | null>(null);
