// Google Ads MCP server on Cloudflare Workers.
// Claude (or any MCP client) signs in here; this Worker hands the user to Google
// to sign in, keeps the Google tokens encrypted in the grant, and calls the
// Google Ads API on the user's behalf with the shared developer token. Users only
// reach accounts their own Google login already has access to.
import OAuthProvider, {
  AuthorizationError,
  CimdFetchError,
  OAuthError,
  authorizationErrorRedirect,
  type OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";
import { createMcpHandler, getMcpAuthContext } from "agents/mcp/server";
import { buildServer, governorsFrom } from "./tools";
import { ADWORDS_SCOPE, GOOGLE_SCOPES, GoogleAdsClient, GAuthError, decodeIdToken, exchangeCode, refreshTokens, type GTokens } from "./gads";

interface Env {
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  PUBLIC_URL: string; // e.g. https://google-ads-mcp.bentonlane.workers.dev
  ALLOWED_EMAILS?: string; // optional comma-separated allowlist (emails or @domain.com)
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  GOOGLE_ADS_DEVELOPER_TOKEN: string;
  GOOGLE_ADS_API_VERSION?: string;
  WRITES_ENABLED?: string;
  MAX_DAILY_BUDGET?: string;
  MAX_CHANGE_PCT?: string;
}

interface Props extends Record<string, unknown> {
  email: string;
  name: string;
  google: GTokens;
}

const AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";

// ---------- MCP endpoint ----------

// Access tokens refreshed inside this isolate, keyed by refresh token, so
// back-to-back tool calls don't each hit Google's token endpoint.
const tokenCache = new Map<string, GTokens>();

const mcpHandler = createMcpHandler(
  () => {
    const props = getMcpAuthContext()?.props as Props | undefined;
    if (!props?.google) throw new Error("Not signed in to Google. Reconnect the connector.");
    const env = currentEnv!;
    const cached = tokenCache.get(props.google.refreshToken);
    const tokens = cached && cached.expiresAt > props.google.expiresAt ? cached : props.google;
    const client = new GoogleAdsClient(env, tokens, (fresh) => tokenCache.set(props.google.refreshToken, fresh));
    return buildServer(client, governorsFrom(env));
  },
  { route: "/mcp" },
);

let currentEnv: Env | undefined;

const apiHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    currentEnv = env;
    return mcpHandler(request, env, ctx);
  },
};

// ---------- Sign-in pages ----------

const escape = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(title: string, body: string, headers?: Headers, status = 200) {
  const h = headers ?? new Headers();
  h.set("Content-Type", "text/html; charset=utf-8");
  return new Response(
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(title)}</title>
<style>body{font-family:system-ui,-apple-system,Segoe UI,sans-serif;max-width:520px;margin:64px auto;padding:0 20px;color:#1a1a1a;line-height:1.5}
h1{font-size:22px}button{font:inherit;padding:10px 18px;border-radius:8px;border:1px solid #888;background:#fff;cursor:pointer;margin-right:8px}
button.primary{background:#1a73e8;color:#fff;border-color:#1a73e8}.warn{background:#fff4e5;padding:10px 12px;border-radius:8px}.muted{color:#666;font-size:14px}</style>
</head><body>${body}</body></html>`,
    { status, headers: h },
  );
}

async function handleAuthorize(request: Request, env: Env): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  if (request.method === "GET") {
    const authReq = await oauth.parseAuthRequest(request);
    const details = await oauth.describeConsent(authReq);
    const consent = await oauth.beginConsent(authReq);
    const name = escape(details.clientName);
    return page(
      "Connect Google Ads",
      `<h1>Connect ${name} to Google Ads?</h1>
<p>${details.clientDomain ? `Published by <strong>${escape(details.clientDomain)}</strong>.` : "This app registered itself; its name isn't verified."}
Access will be sent to <strong>${escape(details.redirectHost)}</strong>.</p>
${details.redirectIsLoopback ? `<p class="warn"><strong>This sends access to an app on your computer.</strong> Continue only if you just started connecting from it.</p>` : ""}
<p>Next you'll sign in with Google. ${name} will be able to read${env.WRITES_ENABLED === "false" ? "" : " and change"} the Google Ads accounts that login can reach. Changes are always previewed before they're made.</p>
<p class="muted">Google may say this app isn't verified. It's Benton Lane's own connector: choose Advanced, then continue. Leave the Google Ads box ticked.</p>
<form method="post"><input type="hidden" name="handle" value="${escape(consent.handle)}">
<button class="primary" name="decision" value="approve">Continue to Google</button><button name="decision" value="deny">Cancel</button></form>`,
      consent.headers,
    );
  }

  // POST: the user approved or declined.
  const form = await request.formData();
  const handle = String(form.get("handle") ?? "");
  if (form.get("decision") !== "approve") {
    const denied = await oauth.denyConsent(request, handle);
    return new Response(null, { status: 302, headers: denied.headers });
  }
  const approved = await oauth.approveConsent(request, handle);
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const { state, headers } = await oauth.beginUpstream(approved.request, {
    data: { verifier },
    headers: approved.headers,
  });
  const url = new URL(AUTHORIZE_URL);
  url.search = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    response_type: "code",
    redirect_uri: `${env.PUBLIC_URL}/callback`,
    scope: GOOGLE_SCOPES,
    state,
    code_challenge: await s256(verifier),
    code_challenge_method: "S256",
    access_type: "offline",
    // consent forces a refresh token every time; select_account lets people pick the right Google login.
    prompt: "consent select_account",
  }).toString();
  headers.set("Location", url.toString());
  return new Response(null, { status: 302, headers });
}

async function handleCallback(request: Request, env: Env): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const params = new URL(request.url).searchParams;
  const { request: original, data, headers } = await oauth.finishUpstream<{ verifier: string }>(request);
  if (params.get("error") || !params.get("code")) {
    headers.set("Location", authorizationErrorRedirect(original, "access_denied", params.get("error_description") ?? undefined));
    return new Response(null, { status: 302, headers });
  }
  const tokens = await exchangeCode(env, params.get("code")!, `${env.PUBLIC_URL}/callback`, data.verifier);
  const claims = decodeIdToken(tokens.idToken);
  const email = String(claims.email ?? "").toLowerCase();
  if (!isAllowed(email, env.ALLOWED_EMAILS)) {
    return page("Not allowed", `<h1>That Google login isn't allowed</h1><p>${escape(email || "Unknown account")} isn't on this connector's allowlist. Ask Adam to add it.</p>`, headers, 403);
  }
  if (!String(tokens.scope ?? "").split(" ").includes(ADWORDS_SCOPE)) {
    return page(
      "Google Ads access not granted",
      `<h1>Google Ads access wasn't granted</h1><p>On Google's permission screen, the box for managing your Google Ads campaigns has to stay ticked. Start the connection again from Claude and leave every box ticked.</p>`,
      headers,
      400,
    );
  }
  if (!tokens.refreshToken) throw new GAuthError("Google didn't return a refresh token. Start the connection again from Claude.", false);
  const userId = String(claims.sub ?? email);
  const { redirectTo } = await oauth.completeAuthorization({
    request: original,
    userId,
    metadata: { email },
    scope: original.scope,
    props: { email, name: String(claims.name ?? email), google: { ...tokens, idToken: undefined } } satisfies Props,
  });
  headers.set("Location", redirectTo);
  return new Response(null, { status: 302, headers });
}

function isAllowed(email: string, allowlist?: string) {
  if (!allowlist?.trim()) return true;
  const entries = allowlist.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  return entries.some((e) => (e.startsWith("@") ? email.endsWith(e) : email === e));
}

const defaultHandler = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/authorize") return await handleAuthorize(request, env);
      if (url.pathname === "/callback") return await handleCallback(request, env);
      if (url.pathname === "/") {
        return page("Google Ads MCP", `<h1>Google Ads MCP</h1><p>Add <code>${escape(env.PUBLIC_URL)}/mcp</code> as a custom connector in Claude.</p>`);
      }
      return new Response("Not found", { status: 404 });
    } catch (error) {
      if (error instanceof AuthorizationError && (error as any).redirectTo) {
        return Response.redirect((error as any).redirectTo, 302);
      }
      if (error instanceof AuthorizationError || error instanceof CimdFetchError) {
        const msg = error instanceof AuthorizationError ? error.description : "This app could not be verified.";
        return page("Sign-in problem", `<h1>Sign-in problem</h1><p>${escape(msg)}</p><p class="muted">Start the connection again from Claude.</p>`, undefined, 400);
      }
      if (error instanceof GAuthError) {
        return page("Google sign-in failed", `<h1>Google sign-in failed</h1><p>${escape(error.message)}</p>`, undefined, 400);
      }
      throw error;
    }
  },
};

// ---------- Provider ----------

let provider: OAuthProvider<Env> | undefined;

function getProvider(env: Env) {
  provider ??= new OAuthProvider<Env>({
    apiRoute: "/mcp",
    apiHandler: apiHandler as any,
    defaultHandler: defaultHandler as any,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/token",
    clientRegistrationEndpoint: "/register",
    // Shorter than Google's 60 min access token, so each MCP token refresh
    // also refreshes the Google token below.
    accessTokenTTL: 50 * 60,
    resourceMetadata: {
      resource: `${env.PUBLIC_URL}/mcp`,
      authorization_servers: [env.PUBLIC_URL],
      bearer_methods_supported: ["header"],
      resource_name: "Google Ads MCP",
    },
    tokenExchangeCallback: async ({ grantType, props, env: cbEnv }) => {
      if (grantType !== "refresh_token") return;
      const p = props as Props;
      try {
        const fresh = await refreshTokens(cbEnv as Env, p.google.refreshToken);
        const google = { ...fresh, idToken: undefined };
        return { newProps: { ...p, google }, accessTokenProps: { ...p, google } };
      } catch (e) {
        if (e instanceof GAuthError && e.revoked) {
          throw new OAuthError("invalid_grant", { description: "Google access was revoked. Reconnect the connector." });
        }
        throw new OAuthError("temporarily_unavailable", { description: "Google sign-in is unavailable", statusCode: 503 });
      }
    },
  });
  return provider;
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    currentEnv = env;
    return getProvider(env).fetch(request, env, ctx);
  },
};

// ---------- helpers ----------

function base64url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function s256(verifier: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}
