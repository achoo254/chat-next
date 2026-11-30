// Which files the work fact tools never show, even when a project tracks
// them: the one rule for local clones and GitLab, by name. It is the
// workspace's own rule (workspace/paths.ts: dotenv files, .npmrc, .netrc,
// .pypirc, keys and certificate stores, ssh keys, git internals, at any
// depth) plus files and folders named credentials or secrets. Templates such
// as .env.example stay readable, as in the workspace: a project commits them
// to name its variables, not to hold values, and redact() still runs on what
// is read. Source code such as secrets.ts stays readable too.
import { isSecretPath, secretKey } from "../../workspace/paths.ts";

export const SECRET_FILE = "that is a secret file by its name: it is never read";

const CREDENTIAL_NAME = /^\.?(credentials?|secrets?)$/;
const CREDENTIAL_DATA_FILE = /(^|[._-])(credentials?|secrets?)\.(json|ya?ml|toml|ini|xml|properties|conf|cfg|txt)$/;

/** Some part of a path inside a project ("/" or "\" between parts) names a secret file or folder. */
export function isSecretProjectPath(path: string): boolean {
	const slashed = path.replaceAll("\\", "/");
	return (
		isSecretPath(slashed) ||
		slashed.split("/").some((part) => {
			const name = secretKey(part);
			return CREDENTIAL_NAME.test(name) || CREDENTIAL_DATA_FILE.test(name);
		})
	);
}
