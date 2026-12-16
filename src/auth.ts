import { createPkcePair, randomState, type PkcePair } from "./pkce.js";
import {
  AkeylessConnectorError,
  DEFAULT_OIDC_SCOPE,
  POSTMAN_REDIRECT_URIS,
  type AuthResponse,
  type ConnectorConfig,
  type OpenIdConfiguration,
  type TokenResponse,
} from "./types.js";
import {
  assertHttpsUrl,
  isAllowedRedirectUri,
  trimSlash,
  wellKnownUrl,
} from "./urls.js";

export interface AuthorizeRequest {
  url: string;
  state: string;
  redirectUri: string;
  pkce: PkcePair;
}

export async function discoverOpenId(
  issuerUrl: string,
  fetcher: typeof fetch = fetch,
): Promise<OpenIdConfiguration> {
  const expectedIssuer = trimSlash(issuerUrl.trim());
  const url = wellKnownUrl(expectedIssuer);
  const res = await fetcher(url, { method: "GET" });
  if (!res.ok) {
    throw new AkeylessConnectorError(
      "oidc_discovery_failed",
      `OIDC discovery failed (${res.status})`,
      res.status,
    );
  }
  const discovery = (await res.json()) as OpenIdConfiguration;
  if (
    typeof discovery?.issuer !== "string" ||
    trimSlash(discovery.issuer) !== expectedIssuer
  ) {
    throw new AkeylessConnectorError(
      "oidc_discovery_failed",
      "OIDC discovery issuer does not match the configured issuer URL",
    );
  }
  if (typeof discovery.authorization_endpoint !== "string") {
    throw new AkeylessConnectorError(
      "oidc_discovery_failed",
      "OIDC discovery missing authorization_endpoint",
    );
  }
  assertHttpsUrl(discovery.authorization_endpoint, "authorization_endpoint");

  if (typeof discovery.token_endpoint !== "string") {
    throw new AkeylessConnectorError(
      "oidc_discovery_failed",
      "OIDC discovery missing token_endpoint",
    );
  }
  assertHttpsUrl(discovery.token_endpoint, "token_endpoint");

  if (
    !Array.isArray(discovery.code_challenge_methods_supported) ||
    !discovery.code_challenge_methods_supported.includes("S256")
  ) {
    throw new AkeylessConnectorError(
      "pkce_s256_unsupported",
      "Akeyless OIDC App must support PKCE S256",
    );
  }

  return discovery;
}

export function buildAuthorizeRequest(
  config: ConnectorConfig,
  discovery: OpenIdConfiguration,
  options?: { redirectUri?: string; state?: string; pkce?: PkcePair },
): AuthorizeRequest {
  const redirectUri =
    options?.redirectUri ??
    config.redirectUri ??
    POSTMAN_REDIRECT_URIS[0];

  if (!isAllowedRedirectUri(redirectUri, POSTMAN_REDIRECT_URIS)) {
    throw new AkeylessConnectorError(
      "invalid_redirect_uri",
      `Redirect URI must be one of: ${POSTMAN_REDIRECT_URIS.join(", ")}`,
    );
  }

  const authUrl = assertHttpsUrl(
    discovery.authorization_endpoint,
    "authorization_endpoint",
  );

  const pkce = options?.pkce ?? createPkcePair();
  const state = options?.state ?? randomState();
  const scope = (config.scope ?? DEFAULT_OIDC_SCOPE).trim();

  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", config.clientId);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("scope", scope);
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("code_challenge", pkce.codeChallenge);
  authUrl.searchParams.set("code_challenge_method", pkce.codeChallengeMethod);

  return {
    url: authUrl.toString(),
    state,
    redirectUri,
    pkce,
  };
}

export async function exchangeAuthorizationCode(
  discovery: OpenIdConfiguration,
  params: {
    clientId: string;
    code: string;
    redirectUri: string;
    codeVerifier: string;
  },
  fetcher: typeof fetch = fetch,
): Promise<TokenResponse> {
  const tokenUrl = assertHttpsUrl(discovery.token_endpoint, "token_endpoint");
  if (!isAllowedRedirectUri(params.redirectUri, POSTMAN_REDIRECT_URIS)) {
    throw new AkeylessConnectorError(
      "invalid_redirect_uri",
      `Redirect URI must be one of: ${POSTMAN_REDIRECT_URIS.join(", ")}`,
    );
  }

  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: params.clientId,
    code: params.code,
    redirect_uri: params.redirectUri,
    code_verifier: params.codeVerifier,
  });

  const res = await fetcher(tokenUrl.toString(), {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });

  if (!res.ok) {
    throw new AkeylessConnectorError(
      "token_exchange_failed",
      `Token exchange failed (${res.status})`,
      res.status,
    );
  }

  const tokens = (await res.json()) as TokenResponse;
  if (!tokens.access_token && !tokens.id_token) {
    throw new AkeylessConnectorError(
      "token_exchange_failed",
      "Token endpoint returned neither access_token nor id_token",
    );
  }
  return tokens;
}

/**
 * Prefer the ID token for /auth access-type=jwt so unique-identifier claims
 * (email, sub) are present. Fall back to the access token if no ID token.
 */
export function jwtForAkeylessAuth(tokens: TokenResponse): string {
  if (tokens.id_token && tokens.id_token.length > 0) {
    return tokens.id_token;
  }
  return tokens.access_token;
}

function redactErrorText(message: string): string {
  return message.replace(/\bt-[A-Za-z0-9_.-]+/g, "[REDACTED]").slice(0, 200);
}

export async function authenticateWithJwt(
  apiUrl: string,
  jwtAccessId: string,
  jwt: string,
  fetcher: typeof fetch = fetch,
): Promise<string> {
  assertHttpsUrl(apiUrl, "apiUrl");
  const res = await fetcher(`${trimSlash(apiUrl)}/auth`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      "access-id": jwtAccessId,
      "access-type": "jwt",
      jwt,
    }),
  });

  if (!res.ok) {
    throw new AkeylessConnectorError(
      "akeyless_auth_failed",
      `Akeyless JWT authentication failed (${res.status})`,
      res.status,
    );
  }

  const payload = (await res.json()) as AuthResponse & { error?: string };
  if (!payload.token) {
    const safeError =
      typeof payload.error === "string" && payload.error.trim().length > 0
        ? redactErrorText(payload.error.trim())
        : "Akeyless /auth did not return a token";
    throw new AkeylessConnectorError("akeyless_auth_failed", safeError);
  }
  return payload.token;
}
