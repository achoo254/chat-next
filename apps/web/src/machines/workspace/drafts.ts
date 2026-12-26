// Texts being edited, by path. A draft outlives the drawer and the panel, so
// opening another file never loses what was typed; it goes once saved and
// left, or when the user drops it. While one holds unsaved changes the
// browser asks before the page goes.
import { Held, perWorkspace } from "./per-workspace.ts";

export interface Draft {
	/** The text as the editor holds it (line ends as "\n"). */
	readonly text: string;
	/** What the machine's file holds, as far as this device knows. */
	readonly saved: string;
	readonly revision: string;
	/** How the file ends its lines; the text gets it back when saved. */
	readonly eol: "\n" | "\r\n";
	/** The file mixes line ends: saving makes them one kind. */
	readonly mixed: boolean;
}

export const isDirty = (draft: Draft | undefined): boolean => draft !== undefined && draft.text !== draft.saved;

/** A file's text as a text box holds it, which knows "\n" only. */
export function draftOf(text: string, revision: string): Draft {
	const crlf = text.split("\r\n").length - 1;
	const plain = text.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
	const all = plain.split("\n").length - 1;
	return { text: plain, saved: plain, revision, eol: crlf > 0 && crlf * 2 >= all ? "\r\n" : "\n", mixed: text.includes("\r") && crlf !== all };
}

/** The text to write to the machine. */
export const fileText = (draft: Pick<Draft, "text" | "eol">): string => (draft.eol === "\n" ? draft.text : draft.text.replaceAll("\n", draft.eol));

const under = (path: string, top: string) => path === top || path.startsWith(`${top}/`);

const unsaved = new Set<Drafts>();
const beforeUnload = (event: BeforeUnloadEvent) => event.preventDefault();

export class Drafts {
	readonly all = new Held<ReadonlyMap<string, Draft>>(new Map());

	set(path: string, draft: Draft): void {
		this.put(new Map(this.all.get()).set(path, draft));
	}

	drop(path: string): void {
		if (!this.all.get().has(path)) return;
		const next = new Map(this.all.get());
		next.delete(path);
		this.put(next);
	}

	/** The editor was left: a draft without changes has nothing to keep. */
	leave(path: string): void {
		if (!isDirty(this.all.get().get(path))) this.drop(path);
	}

	/** `from` (a file, or a folder of drafts) has another path now; null: it is gone. */
	moved(from: string, to: string | null): void {
		if (![...this.all.get().keys()].some((path) => under(path, from))) return;
		const next = new Map<string, Draft>();
		for (const [path, draft] of this.all.get()) {
			if (!under(path, from)) next.set(path, draft);
			else if (to !== null) next.set(to + path.slice(from.length), draft);
		}
		this.put(next);
	}

	/** Something typed below `path` is not saved. */
	unsavedUnder(path: string): boolean {
		return [...this.all.get()].some(([p, draft]) => under(p, path) && isDirty(draft));
	}

	private put(next: ReadonlyMap<string, Draft>): void {
		this.all.set(next);
		if ([...next.values()].some(isDirty)) unsaved.add(this);
		else unsaved.delete(this);
		if (unsaved.size > 0) window.addEventListener("beforeunload", beforeUnload);
		else window.removeEventListener("beforeunload", beforeUnload);
	}
}

export const draftsOf = perWorkspace(() => new Drafts());
