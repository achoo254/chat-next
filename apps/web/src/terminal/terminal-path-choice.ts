// Whether the terminal should leave its direct path for the relay: the
// direct path (WebRTC) is not always the short one. Between two machines on
// different networks it can take longer than going through the relay (each
// side is close to the relay's host, but far from the other). The link
// measures both while it is direct and drops the direct path when it is
// slower by more than a margin (docs/terminal-wire.md, "Chọn đường").

/** Round trips kept per path (the newest). */
export const PATH_SAMPLES = 5;
/** Neither path is judged on fewer samples than this. */
export const MIN_PATH_SAMPLES = 3;
/** The direct path stays unless its shortest round trip is longer than the relay's by more than this. */
export const SLOWER_MARGIN_MS = 20;

/**
 * The smallest round trip: the path itself. Larger ones waited in a queue somewhere (output ahead on the ordered
 * channel, a busy main thread), which says nothing about which path is shorter.
 */
function floor(samples: readonly number[]): number {
	return Math.min(...samples);
}

/** Adds a round trip to a path's samples, keeping the newest PATH_SAMPLES. */
export function addSample(samples: number[], ms: number): void {
	if (!(ms >= 0) || !Number.isFinite(ms)) return;
	samples.push(ms);
	if (samples.length > PATH_SAMPLES) samples.shift();
}

/** There are enough samples of both paths to judge them. */
export function judged(direct: readonly number[], relay: readonly number[]): boolean {
	return direct.length >= MIN_PATH_SAMPLES && relay.length >= MIN_PATH_SAMPLES;
}

/** True when both paths can be judged and the direct one is clearly slower. */
export function directSlower(direct: readonly number[], relay: readonly number[]): boolean {
	return judged(direct, relay) && floor(direct) > floor(relay) + SLOWER_MARGIN_MS;
}
