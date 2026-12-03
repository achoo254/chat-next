const KEY = "ai:usage-machine";

/** The machine whose usage page this browser showed last; a per-viewer convenience, so storage failures read as none. */
export function lastUsageMachine(): string | undefined {
	try {
		return window.localStorage.getItem(KEY) ?? undefined;
	} catch {
		return undefined;
	}
}

export function rememberUsageMachine(ref: string): void {
	try {
		if (window.localStorage.getItem(KEY) !== ref) window.localStorage.setItem(KEY, ref);
	} catch {
		// Private mode: the link falls back to a connected machine.
	}
}
