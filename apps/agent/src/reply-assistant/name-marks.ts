// The name marks of one run: {{u:<user id>:<key>}} stands for a person in a
// text only the owner reads, and the server shows the name they have now.
// Only a mark with the run's own key is one; anything else that begins like
// a mark is text. The key is no secret, but never goes into a log, a tool or
// the stored result. Same rules as the server (internal/namemarks), which
// checks the result again: checked here too, the AI gets its second try and
// the size is measured on what is stored. Only here is a mark the AI wrote
// wrong told from text, by the key left in it.

/** What a mark of the owner becomes: the owner reads the text. */
const OWNER = "bạn";
/** What a mark of anyone the run was not given becomes. */
const UNKNOWN = "người chưa rõ";
/** The longest name: each mark counts as that many characters. */
export const NAME_MAX = 64;

/** A mark, its id and key apart; or just the opening of something that is none. */
const MARK = /\{\{u:(\d{1,20}):([0-9a-f]{16})\}\}|\{\{u:/g;

export function isMarksKey(key: string): boolean {
	return /^[0-9a-f]{16}$/.test(key);
}

export class NameMarks {
	constructor(
		readonly key: string,
		private readonly owner: number,
		private readonly people: ReadonlySet<number>,
	) {}

	mark(userId: number): string {
		return `{{u:${userId}:${this.key}}}`;
	}

	/** A text only the owner reads: its marks of people the run was given, and nothing else that reads as a mark. */
	kept(text: string): string {
		return this.replace(text, (id, mark) => (id === this.owner ? OWNER : this.people.has(id) ? mark : UNKNOWN), (other) => other.replace("{{u:", "{ {u:"));
	}

	/** A text that holds no mark, without those of this run. */
	plain(text: string): string {
		return this.replace(text, () => UNKNOWN, (other) => other);
	}

	/** Whether a text holds a mark of this run. */
	in(text: string): boolean {
		return this.plain(text) !== text;
	}

	/** Whether a text holds the key at all, in a mark or not: such a text is never sent. */
	holdsKey(text: string): boolean {
		return text.toLowerCase().includes(this.key);
	}

	/** Whether a text holds the key outside a mark: in one the AI wrote wrong. */
	hasBroken(text: string): boolean {
		return this.holdsKey(this.replace(text, () => "", (other) => other));
	}

	/** A text with each mark the AI wrote wrong replaced whole; the marks stay. */
	mended(text: string): string {
		// What comes before the key is bounded: the answer may be one long word.
		const broken = new RegExp(`\\{{1,8}[^{}\\n]{0,40}${this.key}[^\\s{}]*(?:\\s*\\}+)?|[^\\s{}]{0,64}${this.key}[^\\s{}]*`, "gi");
		// Every other piece is a mark.
		const pieces = text.split(new RegExp(`(\\{\\{u:\\d{1,20}:${this.key}\\}\\})`));
		return pieces.map((piece, i) => (i % 2 === 1 ? piece : piece.replace(broken, UNKNOWN))).join("");
	}

	/** The characters of a text, each mark counted as the longest name. */
	length(text: string): number {
		const marks = text.match(MARK)?.filter((found) => found.includes(`:${this.key}}}`)) ?? [];
		return marks.reduce((sum, mark) => sum + NAME_MAX - mark.length, [...text].length);
	}

	/** In one pass: `own` for each mark of this run (with id 0 when it is no user's), `other` for what only begins like one. */
	private replace(text: string, own: (id: number, mark: string) => string, other: (found: string) => string): string {
		return text.replace(MARK, (found: string, digits?: string, key?: string) => {
			if (digits === undefined || key !== this.key) return other(found);
			const id = Number(digits);
			return own(digits.startsWith("0") || !Number.isSafeInteger(id) ? 0 : id, found);
		});
	}
}
