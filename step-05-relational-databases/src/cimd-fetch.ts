import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

// ---------------------------------------------------------------------------
// Client ID Metadata Document fetcher for Cloudflare Workers.
//
// The CIMD plugin needs a transport that fetches a client's metadata
// document (and discovery-owned resources such as its jwks_uri). The
// plugin's contract asks the transport to resolve the hostname exactly
// once, reject special-use addresses, pin the approved address, and refuse
// redirects. A Worker has no raw DNS or socket API, so resolve-once and
// pinning cannot be implemented here: the platform's fetch does TLS
// validation against the hostname, the plugin validates the document
// itself, and this fetcher enforces the parts it can — HTTPS only, and no
// redirects. That is the honest limit of the Workers runtime; see NOTES.md.
//
// Redirects: 301, 302, 303, 307 and 308 are refused (the fetch is never
// followed to another URL, so a metadata document cannot be swapped for
// one hosted elsewhere). 304 Not Modified is let through: the plugin
// revalidates a cached document with If-None-Match, and a 304 means the
// cached document is still good.
// ---------------------------------------------------------------------------

const REFUSED_REDIRECTS = new Set([301, 302, 303, 307, 308]);

export const fetchClientMetadataResource: ClientMetadataResourceFetch = async (
	input,
	init,
) => {
	const url = new URL(typeof input === "string" ? input : input.toString());
	if (url.protocol !== "https:") {
		throw new Error(
			`Refusing to fetch a client metadata document over ${url.protocol}: only https: is allowed.`,
		);
	}
	const response = await fetch(input, { ...init, redirect: "manual" });
	if (REFUSED_REDIRECTS.has(response.status)) {
		throw new Error(
			`Refusing redirect (${response.status}) while fetching a client metadata document from ${url.hostname}: redirects are never followed.`,
		);
	}
	// 304 (and every other non-redirect status) passes through untouched:
	// the CIMD plugin decides what a 304 or an error status means.
	return response;
};
