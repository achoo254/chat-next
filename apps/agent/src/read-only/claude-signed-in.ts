// Whether a Claude account is signed in on the machine, as the heartbeat
// reports it (HeartbeatRequest.work_credentials). The heartbeat asks every
// minute: it gets the last known answer at once, checked again at most every
// SIGNED_IN_TTL_MS in the background, as finding out runs claude twice.

/** The machine's claude binary and the account picked for it (its config folder; unset for claude's own sign-in). */
export interface ClaudeAccess {
	bin: string;
	accountDir?: string;
}

/** How long an answer is kept. */
export const SIGNED_IN_TTL_MS = 10 * 60_000;

export function claudeSignedIn(claude: () => Promise<ClaudeAccess | undefined>): () => Promise<boolean> {
	let known = false;
	let checkedAt = Number.NEGATIVE_INFINITY;
	let checking: Promise<void> | undefined;
	return () => {
		if (!checking && Date.now() - checkedAt >= SIGNED_IN_TTL_MS) {
			checking = claude()
				.then(
					(access) => {
						known = access !== undefined;
					},
					() => {
						known = false;
					},
				)
				.finally(() => {
					checkedAt = Date.now();
					checking = undefined;
				});
		}
		return Promise.resolve(known);
	};
}
