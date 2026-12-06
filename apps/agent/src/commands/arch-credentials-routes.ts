// The control channel's side of `tunelo arch-credentials`: the running
// service sets, clears and reports the Architecture reader's credentials in
// the same store (same file, same seal) the command would use. The service
// runs in the user's session, so it can reach the user's key store when the
// command cannot (macOS over ssh: the login Keychain only opens in the GUI
// session). Answers carry fixed messages and set/not set, never a value.
import { z } from "zod";
import {
	ArchCredentialStore,
	CREDENTIAL_NAMES,
	CredentialError,
	type CredentialStatus,
} from "../arch-intel/connectors/arch-credentials.ts";
import { rememberSecret } from "../mcp/redact.ts";

/** The longest value the channel takes; the store's own checks are stricter. */
const VALUE_MAX = 1024;

/** `set`: the credential's name and its values, as the command read them. */
export const archCredentialSetInput = z.object({
	name: z.enum(CREDENTIAL_NAMES),
	values: z.object({ handle: z.string().max(VALUE_MAX), appPassword: z.string().max(VALUE_MAX) }),
});
export const archCredentialClearInput = z.object({ name: z.enum(CREDENTIAL_NAMES) });

const entryStatus = z.object({ set: z.boolean(), setAt: z.number() });
/** What `status` answers: whether each is set and since when. */
export const archCredentialStatusAnswer = z.object({ bluesky: entryStatus }) satisfies z.ZodType<CredentialStatus>;
export const archCredentialClearAnswer = z.object({ cleared: z.boolean() });

const BAD_REQUEST = "the request does not hold a credential name and its values; nothing was changed";
const NOT_SAVED = "the running tunelo could not save the credential; nothing was saved";
const NOT_CLEARED = "the running tunelo could not clear the credential; nothing was changed";
const NOT_READ = "the running tunelo could not read the credentials";

type ArchCredentialRoute = (target: { dir: string }, input: unknown) => unknown;

/** Hides the app password from every output of this process before anything else looks at the request. */
function rememberIncoming(input: unknown): void {
	if (typeof input !== "object" || input === null) return;
	const values = (input as { values?: unknown }).values;
	if (typeof values !== "object" || values === null) return;
	const password = (values as { appPassword?: unknown }).appPassword;
	if (typeof password !== "string") return;
	rememberSecret(password);
	rememberSecret(password.trim());
}

/** A refusal of the store keeps its fixed message; anything else becomes `fallback`, so no other text reaches the caller. */
async function fixedErrors<T>(fallback: string, run: () => T | Promise<T>): Promise<T> {
	try {
		return await run();
	} catch (err) {
		if (err instanceof CredentialError) throw err;
		throw new CredentialError(fallback);
	}
}

/** The control channel's routes of this command (control-socket.ts). */
export const ARCH_CREDENTIAL_ROUTES: Readonly<Record<string, ArchCredentialRoute>> = {
	"GET /arch-credentials": (t) => fixedErrors(NOT_READ, () => new ArchCredentialStore(t.dir).status()),
	"POST /arch-credentials/set": async (t, input) => {
		rememberIncoming(input);
		const parsed = archCredentialSetInput.safeParse(input);
		if (!parsed.success) throw new CredentialError(BAD_REQUEST);
		const { name, values } = parsed.data;
		await fixedErrors(NOT_SAVED, () => new ArchCredentialStore(t.dir).set(name, { identifier: values.handle, password: values.appPassword }));
		return { set: true };
	},
	"POST /arch-credentials/clear": (t, input) => {
		const parsed = archCredentialClearInput.safeParse(input);
		if (!parsed.success) throw new CredentialError(BAD_REQUEST);
		return fixedErrors(NOT_CLEARED, () => ({ cleared: new ArchCredentialStore(t.dir).clear(parsed.data.name) }));
	},
};
