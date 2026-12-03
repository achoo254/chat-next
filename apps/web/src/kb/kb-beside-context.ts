// Opening a Knowledge document beside the conversation: the chat's AI panel
// provides this, and a document link inside it (a source chip of an answer,
// a document attached to the question) shows the document in the panel
// instead of leaving the chat. Outside the panel there is none, and links
// open Knowledge as before. Kept apart from the reader so the panel loads
// none of Knowledge until a document is opened.
import { createContext, useContext } from "react";

/** Shows document `id` beside the conversation; null where no panel takes it. */
export type OpenBeside = (id: string) => void;

export const KbBesideContext = createContext<OpenBeside | null>(null);

export function useOpenBeside(): OpenBeside | null {
	return useContext(KbBesideContext);
}
