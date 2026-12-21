/// <reference types="vite/client" />

/** The brand icon: inline SVG markup, or the URL of the icon file (vite-brand.ts). */
declare module "virtual:brand-logo" {
	const source: import("./brand-logo-svg.ts").BrandLogoSource;
	export default source;
}

interface ImportMetaEnv {
	/** "true" builds the bundle for the Capacitor app (server-origin.ts). */
	readonly VITE_NATIVE?: string;
	/** Chat server the native app calls, e.g. https://chat.hoandat.com. */
	readonly VITE_API_ORIGIN?: string;
	/** Version of the native app, shown in the session list (ExchangeNativeCode). */
	readonly VITE_APP_VERSION?: string;
	/** STUN servers of the terminal's direct path, "host:port,host:port" ("" for none); unset: a public STUN server. */
	readonly VITE_TERMINAL_STUN?: string;
	/** When the bundle was built, Unix milliseconds as text (vite.config.ts sets it). */
	readonly VITE_BUILD_TIME?: string;
}
