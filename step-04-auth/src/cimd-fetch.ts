import { isPublicRoutableHost } from "@better-auth/core/utils/host";
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Create a Workers-safe Client ID Metadata Document fetcher for @better-auth/cimd.
 *
 * Security rules:
 * - Only HTTPS URLs targeting public-routable hosts are allowed.
 * - Redirects (301, 302, 303, 307, 308, or response.redirected) are refused.
 * - 304 Not Modified passes through so Better Auth's CIMD cache can revalidate
 *   cached documents via If-None-Match / If-Modified-Since.
 */
export function createCimdFetcher(
  fetchImpl: typeof fetch = fetch
): ClientMetadataResourceFetch {
  return async (input, init) => {
    const request = new Request(input, {
      ...init,
      redirect: "manual",
    });
    const url = new URL(request.url);

    if (url.protocol !== "https:") {
      throw new TypeError("CIMD fetcher requires an HTTPS URL.");
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      throw new TypeError("CIMD fetcher supports only GET and HEAD.");
    }

    if (!isPublicRoutableHost(url.hostname)) {
      throw new TypeError(
        `CIMD metadata hostname "${url.hostname}" is not public-routable.`
      );
    }

    const response = await fetchImpl(request, { redirect: "manual" });

    if (response.redirected || REDIRECT_STATUSES.has(response.status)) {
      throw new TypeError(
        `CIMD fetcher refused redirect response (${response.status}).`
      );
    }

    // 304 Not Modified must pass through unchanged for conditional revalidation.
    if (response.status === 304) {
      return response;
    }

    return response;
  };
}

export const fetchClientMetadataResource = createCimdFetcher();
