import { DEFAULT_API_URL, DEFAULT_AUTH_HOST, AkeylessConnectorError } from "./types.js";

export function trimSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

export function assertHttpsUrl(
  value: string,
  label: string,
  options?: { allowQuery?: boolean },
): URL {
  const raw = value.trim();
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new AkeylessConnectorError(
      "invalid_url",
      `${label} must be a valid HTTPS URL`,
    );
  }
  if (parsed.protocol !== "https:") {
    throw new AkeylessConnectorError(
      "invalid_url",
      `${label} must use the https:// scheme`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new AkeylessConnectorError(
      "invalid_url",
      `${label} must not contain embedded credentials`,
    );
  }
  if (parsed.hash) {
    throw new AkeylessConnectorError(
      "invalid_url",
      `${label} must not contain a URL fragment`,
    );
  }
  if (!options?.allowQuery && parsed.search) {
    throw new AkeylessConnectorError(
      "invalid_url",
      `${label} must not contain query parameters`,
    );
  }
  return parsed;
}

export function normalizeApiUrl(apiUrl: string | undefined): string {
  const raw = (apiUrl ?? DEFAULT_API_URL).trim();
  if (!raw) {
    return DEFAULT_API_URL;
  }
  assertHttpsUrl(raw, "apiUrl");
  return trimSlash(raw);
}

export function issuerUrlForAccount(
  accountId: string,
  authHost: string = DEFAULT_AUTH_HOST,
): string {
  const id = accountId.trim();
  if (!id) {
    throw new Error("accountId is required");
  }
  assertHttpsUrl(authHost, "authHost");
  return `${trimSlash(authHost)}/oidc/provider/${encodeURIComponent(id)}`;
}

export function wellKnownUrl(issuerUrl: string): string {
  assertHttpsUrl(issuerUrl, "issuerUrl");
  return `${trimSlash(issuerUrl)}/.well-known/openid-configuration`;
}

export function jwksUrl(issuerUrl: string): string {
  assertHttpsUrl(issuerUrl, "issuerUrl");
  return `${trimSlash(issuerUrl)}/.well-known/jwks.json`;
}

export function isAllowedRedirectUri(
  redirectUri: string,
  allowed: readonly string[],
): boolean {
  return allowed.includes(redirectUri);
}
