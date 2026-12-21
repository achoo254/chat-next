// Browser view of brand.config.json, imported through Vite (the build-time
// loader in brand-files.ts reads it with node:fs and validates it).
import brandConfig from "../../../brand.config.json";

const { domain, issuer } = brandConfig.primaryTenant;
const sharedDomains: { readonly tunnel?: string } = brandConfig.sharedDomains;
const idp = new URL(issuer);
const webHost = brandConfig.hostTemplates.web.replace("{domain}", domain);

/** Names and hosts the screens show, from brand.config.json. */
export const brand = {
	appName: brandConfig.appName,
	description: brandConfig.description,
	/** Account domain; names the sign-in account in copy, e.g. "tài khoản <domain>". */
	domain,
	/** Host of the web app, e.g. chat.<domain>. */
	webHost,
	/** Where the Knowledge Base's links in AI answers point: this app's own web, its /kb pages. */
	kbOrigin: `https://${webHost}`,
	/** The previous Knowledge Base, kb.<domain> (frozen): its links in older sessions still open, a document's in Chat. */
	legacyKbOrigin: `https://kb.${domain}`,
	/** Hành Trình of the same account domain, hanhtrinh.<domain>: quick writes link its pages. */
	hanhtrinhOrigin: `https://hanhtrinh.${domain}`,
	/** Host of the IdP sign-in page, e.g. auth.<domain>. */
	idpHost: idp.host,
	/** IdP account page: sign-in methods, app grants, devices. */
	accountUrl: new URL("/account", idp).toString(),
	/** Where the account is signed in, listed and ended only at the IdP ("Nơi đang đăng nhập"; the app has no sessions page). */
	sessionsUrl: new URL("/account#account-sessions", idp).toString(),
	/** Where an account is deleted: the IdP account page's deletion card (the app has no deletion of its own). */
	deleteAccountUrl: new URL("/account#account-delete", idp).toString(),
	/** Domains a machine tunnel may be under: tunnel.<domain> and the brand's own tunnel domain, if any. */
	tunnelDomains: [`tunnel.${domain}`, ...(sharedDomains.tunnel === undefined ? [] : [sharedDomains.tunnel])],
	/** App URL scheme; links with it pass the allowlist (ADR 0004). */
	urlScheme: brandConfig.urlScheme,
} as const;
