// A recorded HTTP for the connector tests: each request is answered by a test's
// route and kept, so a test sees what was asked (and that nothing was when it
// should not be). No test reaches the network.
import type { ArchHttp, GuardedRequest, GuardedResponse } from "../../src/arch-intel/arch-fetch.ts";

export interface FakeAnswer {
	status?: number;
	headers?: Record<string, string>;
	body?: string;
	contentType?: string;
}

export function fakeHttp(route: (req: GuardedRequest) => FakeAnswer | undefined): { http: ArchHttp; requests: GuardedRequest[] } {
	const requests: GuardedRequest[] = [];
	const http: ArchHttp = async (req) => {
		requests.push(req);
		const a = route(req) ?? { status: 404 };
		const res: GuardedResponse = {
			url: req.url,
			status: a.status ?? 200,
			contentType: a.contentType ?? "application/json",
			headers: Object.fromEntries(Object.entries(a.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])),
			body: a.body ?? "",
		};
		return res;
	};
	return { http, requests };
}

export const signal = new AbortController().signal;

export const RSS_FEED = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
<channel><title>Example Engineering</title><link>https://blog.example.com/</link>
<item><title>Connection pooling with pgx &amp; PgBouncer</title><link>https://blog.example.com/pooling?utm_source=rss</link>
<guid>https://blog.example.com/pooling</guid><pubDate>Tue, 01 Dec 2026 10:00:00 GMT</pubDate>
<description>&lt;p&gt;How we sized &lt;b&gt;pools&lt;/b&gt;.&lt;/p&gt;</description></item>
<item><title><![CDATA[Rate limiting at the edge]]></title><link>/rate-limiting</link><guid>rl-1</guid>
<pubDate>Wed, 02 Dec 2026 10:00:00 GMT</pubDate><content:encoded><![CDATA[<p>Token buckets per tenant.</p>]]></content:encoded></item>
</channel></rss>`;

export const ATOM_FEED = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom"><title>Example Atom</title>
<entry><id>tag:example.com,2026:1</id><title type="html">Design systems at scale</title>
<link rel="alternate" href="https://atom.example.com/design-systems"/><published>2026-12-03T08:00:00Z</published>
<summary>Tokens, components and governance.</summary></entry>
</feed>`;
