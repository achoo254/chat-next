// The Knowledge entry's line icon (a page with lines), on its own so the
// chat's startup bundle carries no other part of Knowledge.
import { iconSvg } from "../components/icon.tsx";

const KB_PATH = <path d="M5 4h9l5 5v11H5zM14 4v5h5M8 13h8M8 16h5" />;

/** Decorative; the surrounding control carries the accessible name. */
export function KbIcon({ small = false }: { small?: boolean }) {
	return iconSvg(KB_PATH, small);
}
