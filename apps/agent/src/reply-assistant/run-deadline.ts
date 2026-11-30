// The time one run of the reply assistant has, from its start: checking the
// credentials, reading the chat and both tries of the AI turn all share it,
// so a source that never answers cannot keep a device waiting.

/** The whole run's time. */
export const RUN_DEADLINE_MS = 150_000;

/** The run's time is spent. */
export class DeadlinePassed extends Error {}

export class RunDeadline {
	private readonly end: number;

	constructor(
		private readonly now: () => number = Date.now,
		ms = RUN_DEADLINE_MS,
	) {
		this.end = now() + ms;
	}

	/** Milliseconds left, 0 once it passed. */
	left(): number {
		return Math.max(0, this.end - this.now());
	}

	/** `work`, waited for until the deadline; it may go on after that, unheard. */
	async within<T>(work: Promise<T>): Promise<T> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const late = new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new DeadlinePassed("the run took too long")), this.left());
		});
		try {
			return await Promise.race([work, late]);
		} finally {
			clearTimeout(timer);
		}
	}
}
