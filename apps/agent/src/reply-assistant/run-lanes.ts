// Asks that take a while, one at a time per lane (an analysis per chat, one
// role guess per machine). An ask with the same parameters as the one running
// or waiting joins it, as its result is what that device asked for. One with
// other parameters waits for the lane, at most one per lane; past that it is
// refused, and the caller says the machine is busy. Every device that joined
// hears the states of its own run, the last one included: a device that can
// no longer be told never keeps the others from hearing.

/** Tells every device of a run its state. */
export type Emit<S> = (state: S) => void;

interface Run<S> {
	params: string;
	listeners: Set<Emit<S>>;
	/** The newest state, told to a device that joins late. */
	last: S;
	start: (emit: Emit<S>) => Promise<void>;
}

interface Lane<S> {
	running: Run<S>;
	waiting?: Run<S>;
}

export class RunLanes<S> {
	private readonly lanes = new Map<string, Lane<S>>();

	/**
	 * Runs `start` in `lane`, or joins or waits as above, telling `report`
	 * `first` (or the joined run's newest state) at once. `start` must end
	 * with a final state; one that throws still frees the lane. False when the lane is full:
	 * nothing was reported.
	 */
	ask(lane: string, params: string, report: Emit<S>, first: S, start: (emit: Emit<S>) => Promise<void>): boolean {
		const run: Run<S> = { params, listeners: new Set([report]), last: first, start };
		const live = this.lanes.get(lane);
		if (!live) {
			const opened: Lane<S> = { running: run };
			this.lanes.set(lane, opened);
			tell(report, first);
			void this.work(lane, opened);
			return true;
		}
		const same = [live.running, live.waiting].find((r) => r?.params === params);
		if (same) {
			same.listeners.add(report);
			tell(report, same.last);
			return true;
		}
		if (live.waiting) return false;
		live.waiting = run;
		tell(report, first);
		return true;
	}

	private async work(name: string, lane: Lane<S>): Promise<void> {
		for (;;) {
			const run = lane.running;
			await run.start((state) => {
				run.last = state;
				for (const listener of run.listeners) tell(listener, state);
			}).catch(() => undefined);
			if (!lane.waiting) break;
			lane.running = lane.waiting;
			delete lane.waiting;
		}
		this.lanes.delete(name);
	}
}

function tell<S>(listener: Emit<S>, state: S): void {
	try {
		listener(state);
	} catch {
		// That device is gone; the others still hear.
	}
}
