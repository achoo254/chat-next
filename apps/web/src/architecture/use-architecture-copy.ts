import { lazyCopy } from "../i18n/i18n.tsx";
import { viArchitecture } from "./copy-vi.ts";

/**
 * Copy of «Kiến trúc» in the current UI language. Vietnamese ships with the
 * screen; other languages load the first time they are needed (the screen
 * suspends meanwhile).
 */
export const useArchitectureCopy = lazyCopy(viArchitecture, {
	en: () => import("./copy-en.ts").then((module) => module.enArchitecture),
	"zh-CN": () => import("./copy-zh-CN.ts").then((module) => module.zhCNArchitecture),
});
