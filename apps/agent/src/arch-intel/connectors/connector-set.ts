/** One connector of each open-network kind, sharing the guarded HTTP and the machine's credentials. */
import type { ArchHttp } from "../arch-fetch.ts";
import type { ArchSourceKind } from "../arch-remote.ts";
import type { CredentialSource } from "./arch-credentials.ts";
import { BlueskyConnector } from "./bluesky.ts";
import type { Connector } from "./connector.ts";
import { GitHubReleasesConnector } from "./github-releases.ts";
import { HnConnector } from "./hn.ts";
import { RedditConnector } from "./reddit.ts";
import { RssConnector } from "./rss.ts";

export type ConnectorSet = ReadonlyMap<ArchSourceKind, Connector>;

export function createConnectors(http: ArchHttp, credentials: CredentialSource, now: () => number = Date.now): ConnectorSet {
	const list: Connector[] = [
		new RssConnector(http, now),
		new HnConnector(http, now),
		new GitHubReleasesConnector(http, now),
		new BlueskyConnector(http, credentials, now),
		new RedditConnector(http, now),
	];
	return new Map(list.map((c) => [c.kind, c]));
}
