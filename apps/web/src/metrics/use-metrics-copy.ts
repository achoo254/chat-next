import { lazyCopy } from "../i18n/i18n.tsx";
import { viMetrics } from "./copy-vi.ts";

/**
 * Copy of the metric boards screens in the current UI language. Vietnamese
 * ships with the screens; other languages load the first time they are
 * needed (the screen suspends meanwhile).
 */
export const useMetricsCopy = lazyCopy(viMetrics, {
	en: () => import("./copy-en.ts").then((module) => module.enMetrics),
	"zh-CN": () => import("./copy-zh-CN.ts").then((module) => module.zhCNMetrics),
});
