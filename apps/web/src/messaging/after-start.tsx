// What a signed-in start loads over the machines' links on every screen:
// only this loader (messaging-root.tsx imports it lazily). Advisor's mascot,
// with its store, styles and pictures, and the screenshot shortcut load from
// here, in chunks of their own, so the startup bundle names one file instead
// of all of them.
import { lazy, Suspense } from "react";
import type { Route } from "../router.tsx";
import { canShareScreen } from "./media/screen-share.ts";

const AdvisorMascot = lazy(() => import("../advisor/advisor-mascot.tsx"));
const CaptureShortcut = lazy(() => import("../machines/capture-shortcut.tsx"));

export default function AfterStart({ route }: { route: Route }) {
	return (
		<>
			<Suspense fallback={null}>
				<AdvisorMascot route={route} />
			</Suspense>
			{canShareScreen() && (
				<Suspense fallback={null}>
					<CaptureShortcut />
				</Suspense>
			)}
		</>
	);
}
