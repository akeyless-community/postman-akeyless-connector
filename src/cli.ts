#!/usr/bin/env node
/**
 * Verifies the Akeyless-side Postman connector setup using the same OIDC
 * loopback ports the Postman desktop app uses. Never prints secret values.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { execFile } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  authenticateWithJwt,
  buildAuthorizeRequest,
  discoverOpenId,
  exchangeAuthorizationCode,
  jwtForAkeylessAuth,
} from "./auth.js";
import { resolveLinkedSecret } from "./secrets.js";
import {
  DEFAULT_API_URL,
  DEFAULT_OIDC_SCOPE,
  POSTMAN_REDIRECT_URIS,
  type ConnectorConfig,
} from "./types.js";
import { assertHttpsUrl, normalizeApiUrl } from "./urls.js";

const CALLBACK_TIMEOUT_MS = 5 * 60 * 1000;

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      "api-url": { type: "string" },
      "issuer-url": { type: "string" },
      "client-id": { type: "string" },
      "jwt-access-id": { type: "string" },
      scope: { type: "string" },
      "item-path": { type: "string" },
      "secret-key": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });

  if (values.help) {
    printHelp();
    return;
  }

  const config: ConnectorConfig = {
    apiUrl: normalizeApiUrl(
      values["api-url"] ?? process.env.AKEYLESS_API_URL ?? DEFAULT_API_URL,
    ),
    issuerUrl: required(
      values["issuer-url"] ?? process.env.AKEYLESS_OIDC_ISSUER_URL,
      "--issuer-url",
    ),
    clientId: required(
      values["client-id"] ?? process.env.AKEYLESS_OIDC_CLIENT_ID,
      "--client-id",
    ),
    jwtAccessId: required(
      values["jwt-access-id"] ?? process.env.AKEYLESS_JWT_ACCESS_ID,
      "--jwt-access-id",
    ),
    scope: values.scope ?? process.env.AKEYLESS_OIDC_SCOPE ?? DEFAULT_OIDC_SCOPE,
    redirectUri: POSTMAN_REDIRECT_URIS[0],
  };

  const itemPath =
    values["item-path"] ?? process.env.AKEYLESS_ITEM_PATH ?? "";
  const secretKey =
    values["secret-key"] ?? process.env.AKEYLESS_SECRET_KEY ?? "";

  process.stderr.write(
    "Discovering OIDC configuration and opening the Akeyless login browser...\n",
  );

  const discovery = await discoverOpenId(config.issuerUrl);
  const authorize = buildAuthorizeRequest(config, discovery);
  const code = await waitForAuthorizationCode(authorize.url, authorize.redirectUri, authorize.state);

  const tokens = await exchangeAuthorizationCode(discovery, {
    clientId: config.clientId,
    code,
    redirectUri: authorize.redirectUri,
    codeVerifier: authorize.pkce.codeVerifier,
  });

  const akeylessToken = await authenticateWithJwt(
    config.apiUrl,
    config.jwtAccessId,
    jwtForAkeylessAuth(tokens),
  );

  process.stderr.write("Authenticated with Akeyless.\n");

  if (!itemPath) {
    process.stderr.write(
      "OIDC and JWT authentication succeeded. Pass --item-path to also resolve a secret.\n",
    );
    return;
  }

  const resolved = await resolveLinkedSecret(config.apiUrl, akeylessToken, {
    itemPath,
    secretKey: secretKey || undefined,
  });

  // Never print the secret value.
  console.log(
    JSON.stringify({
      ok: true,
      itemPath: resolved.itemPath,
      itemType: resolved.itemType,
      secretKey: resolved.secretKey ?? null,
      valueLength: resolved.valueLength,
    }),
  );
}

function required(value: string | undefined, flag: string): string {
  if (!value || !value.trim()) {
    throw new Error(`Missing required ${flag}`);
  }
  return value.trim();
}

function printHelp(): void {
  console.log(`akeyless-postman-verify

Verifies the Akeyless Postman connector using the same OIDC loopback ports
as the Postman desktop app. Secret values are never printed.

Options:
  --api-url          Akeyless API URL (default: https://api.akeyless.io)
  --issuer-url       OIDC issuer URL from the setup script
  --client-id        Public OIDC App client ID
  --jwt-access-id    OAuth2/JWT authentication method Access ID
  --scope            OIDC scopes (default: openid email)
  --item-path        Optional item path to resolve after login
  --secret-key       Optional JSON key to extract
  -h, --help         Show this help
`);
}

function waitForAuthorizationCode(
  authorizeUrl: string,
  redirectUri: string,
  expectedState: string,
): Promise<string> {
  const redirect = new URL(redirectUri);
  const port = Number(redirect.port);
  const pathname = redirect.pathname || "/";

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      server.close();
      fn();
    };

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      res.setHeader("Cache-Control", "no-store");
      try {
        const requestUrl = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
        if (requestUrl.pathname !== pathname && requestUrl.pathname !== pathname.replace(/\/$/, "")) {
          res.statusCode = 404;
          res.end("Not found");
          return;
        }
        const error = requestUrl.searchParams.get("error");
        if (error) {
          const safeError = sanitizeErrorLabel(error);
          failPage(res, safeError);
          finish(() => reject(new Error(`OIDC error: ${safeError}`)));
          return;
        }
        const state = requestUrl.searchParams.get("state");
        const code = requestUrl.searchParams.get("code");
        if (!code || !stateMatches(state, expectedState)) {
          failPage(res, "invalid_state");
          finish(() =>
            reject(new Error("OIDC callback missing code or state did not match")),
          );
          return;
        }
        res.statusCode = 200;
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end(
          "<html><body><p>Akeyless authentication complete. You can close this tab and return to the terminal.</p></body></html>",
        );
        finish(() => resolve(code));
      } catch (err) {
        finish(() => reject(err));
      }
    });

    const timer = setTimeout(() => {
      finish(() => reject(new Error("OIDC callback timed out")));
    }, CALLBACK_TIMEOUT_MS);
    timer.unref();

    server.on("error", (err) => finish(() => reject(err)));
    server.listen(port, "127.0.0.1", () => {
      try {
        openBrowser(authorizeUrl);
      } catch (err) {
        finish(() => reject(err));
      }
    });
  });
}

function stateMatches(actual: string | null, expected: string): boolean {
  if (!actual) {
    return false;
  }
  const actualBuf = Buffer.from(actual, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return timingSafeEqual(actualBuf, expectedBuf);
}

function sanitizeErrorLabel(raw: string): string {
  return raw.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64) || "unknown_error";
}

function failPage(res: ServerResponse, message: string): void {
  res.statusCode = 400;
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.end(`Authentication failed: ${message}`);
}

export interface BrowserLaunchCommand {
  command: string;
  args: string[];
  url: string;
}

export function buildBrowserLaunchCommand(
  url: string,
  platform: NodeJS.Platform = process.platform,
): BrowserLaunchCommand {
  const safeUrl = assertHttpsUrl(url, "authorization URL", {
    allowQuery: true,
  }).toString();

  if (platform === "darwin") {
    return { command: "open", args: [safeUrl], url: safeUrl };
  }
  if (platform === "win32") {
    return {
      command: "rundll32.exe",
      args: ["url.dll,FileProtocolHandler", safeUrl],
      url: safeUrl,
    };
  }
  return { command: "xdg-open", args: [safeUrl], url: safeUrl };
}

function openBrowser(url: string): void {
  const launch = buildBrowserLaunchCommand(url);
  execFile(launch.command, launch.args, (err) => {
    if (err) {
      process.stderr.write(`If the browser did not open, visit:\n${launch.url}\n`);
    }
  });
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entry);
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  main().catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${message}\n`);
    process.exit(1);
  });
}
