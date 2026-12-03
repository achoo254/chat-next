// «Thêm nguồn» opened from anywhere: the metric boards screens, a group's
// info panel («Dùng chat này làm nguồn dữ liệu») or a message menu («Dạy
// mẫu từ tin này»). They ask here; the host (mounted once by the messaging
// root) opens the dialog, whose code loads only then. Loaded just after the
// first screen, never with it, so it holds no more than the requests.
import { lazy, Suspense, useSyncExternalStore } from "react";

/** Where the dialog starts. */
export interface AddSourceStart {
	/** The board to add to (0: the user picks, the last used first). */
	readonly boardId: number;
	/** A chat picked already (step 2 shows it chosen). */
	readonly chatId: number;
	/** A message to teach a template from (step 3 with it as the sample). */
	readonly seq: number;
	/** An existing source to teach (again): step 3 for it. */
	readonly sourceId: number;
}

let current: AddSourceStart | null = null;
const listeners = new Set<() => void>();
const changed = new Set<() => void>();

function emit(): void {
	for (const listener of listeners) listener();
}

/** Opens «Thêm nguồn». */
export function requestAddSource(start: Partial<AddSourceStart>): void {
	current = { boardId: start.boardId ?? 0, chatId: start.chatId ?? 0, seq: start.seq ?? 0, sourceId: start.sourceId ?? 0 };
	emit();
}

function closeAddSource(): void {
	current = null;
	emit();
}

/** Called after the dialog added or changed sources, templates or metrics (the screens reload). */
export function onMetricsChanged(listener: () => void): () => void {
	changed.add(listener);
	return () => changed.delete(listener);
}

function notifyChanged(): void {
	for (const listener of changed) listener();
}

const AddSourceModal = lazy(() => import("./add-source-modal.tsx"));

export function MetricsHost() {
	const start = useSyncExternalStore(
		(listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		() => current,
	);
	if (start === null) return null;
	return (
		<Suspense fallback={null}>
			<AddSourceModal start={start} onClose={closeAddSource} onChanged={notifyChanged} />
		</Suspense>
	);
}
