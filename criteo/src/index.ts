// Criteo MCP server on Cloudflare Workers.
// Criteo access uses one app's client credentials (stored as Worker secrets),
// so connecting is gated by a team access key instead of a third-party login.
import OAuthProvider, { AuthorizationError, CimdFetchError, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler, getMcpAuthContext } from "agents/mcp/server";
import { CriteoClient } from "./criteo";
import { buildServer } from "./tools";

interface Env {
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  PUBLIC_URL: string; // e.g. https://criteo-mcp.bentonlane.workers.dev
  CRITEO_CLIENT_ID: string;
  CRITEO_CLIENT_SECRET: string;
  CONNECTOR_ACCESS_KEY: string; // shared with the people allowed to connect
}

let currentEnv: Env | undefined;

const mcpHandler = createMcpHandler(
  () => {
    const props = getMcpAuthContext()?.props as { user?: string } | undefined;
    if (!props?.user) throw new Error("Not authorized. Reconnect the connector.");
    return buildServer(new CriteoClient(currentEnv!));
  },
  { route: "/mcp" },
);

const apiHandler = {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    currentEnv = env;
    return mcpHandler(request, env, ctx);
  },
};

const escape = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(title: string, body: string, headers?: Headers, status = 200) {
  const h = headers ?? new Headers();
  h.set("Content-Type", "text/html; charset=utf-8");
  return new Response(
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(title)}</title>
<style>body{font-family:system-ui,-apple-system,Segoe UI,sans-serif;max-width:520px;margin:64px auto;padding:0 20px;color:#1a1a1a;line-height:1.5}
h1{font-size:22px}label{display:block;margin:14px 0 4px;font-weight:600}input[type=text],input[type=password]{width:100%;box-sizing:border-box;padding:10px;border:1px solid #aaa;border-radius:8px;font:inherit}
button{font:inherit;padding:10px 18px;border-radius:8px;border:1px solid #888;background:#fff;cursor:pointer;margin:18px 8px 0 0}
button.primary{background:#f60;color:#fff;border-color:#f60}.warn{background:#fff4e5;padding:10px 12px;border-radius:8px}.err{color:#b00020}.muted{color:#666;font-size:14px}</style>
</head><body>${body}</body></html>`,
    { status, headers: h },
  );
}

async function consentForm(oauth: OAuthHelpers, request: Request, error?: string) {
  const authReq = await oauth.parseAuthRequest(request);
  const details = await oauth.describeConsent(authReq);
  const consent = await oauth.beginConsent(authReq);
  const name = escape(details.clientName);
  return page(
    "Connect Criteo",
    `<h1>Connect ${name} to Criteo?</h1>
<p>${details.clientDomain ? `Published by <strong>${escape(details.clientDomain)}</strong>.` : "This app registered itself; its name isn't verified."}
Access will be sent to <strong>${escape(details.redirectHost)}</strong>.</p>
${details.redirectIsLoopback ? `<p class="warn"><strong>This sends access to an app on your computer.</strong> Continue only if you just started connecting from it.</p>` : ""}
<p>${name} will be able to read and change Criteo retargeting campaigns for every advertiser that has approved this app. Changes are always previewed first.</p>
${error ? `<p class="err">${escape(error)}</p>` : ""}
<form method="post"><input type="hidden" name="handle" value="${escape(consent.handle)}">
<label for="user">Your name</label><input type="text" id="user" name="user" required autocomplete="name">
<label for="key">Team access key</label><input type="password" id="key" name="key" required autocomplete="current-password">
<button class="primary" name="decision" value="approve">Connect</button><button name="decision" value="deny" formnovalidate>Cancel</button></form>`,
    consent.headers,
  );
}

async function keysMatch(a: string, b: string) {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([crypto.subtle.digest("SHA-256", enc.encode(a)), crypto.subtle.digest("SHA-256", enc.encode(b))]);
  return (crypto.subtle as any).timingSafeEqual
    ? (crypto.subtle as any).timingSafeEqual(x, y)
    : new Uint8Array(x).every((v, i) => v === new Uint8Array(y)[i]);
}

async function handleAuthorize(request: Request, env: Env): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  if (request.method === "GET") return consentForm(oauth, request);

  const form = await request.formData();
  const handle = String(form.get("handle") ?? "");
  if (form.get("decision") !== "approve") {
    const denied = await oauth.denyConsent(request, handle);
    return new Response(null, { status: 302, headers: denied.headers });
  }
  const user = String(form.get("user") ?? "").trim().slice(0, 80);
  const key = String(form.get("key") ?? "");
  // approveConsent consumes the handle, so check the key first. A wrong key sends
  // the user back to Claude to start again rather than leaving a usable handle.
  if (!env.CONNECTOR_ACCESS_KEY || !user || !(await keysMatch(key, env.CONNECTOR_ACCESS_KEY))) {
    const denied = await oauth.denyConsent(request, handle, { description: "Wrong team access key" });
    return page(
      "Wrong access key",
      `<h1>That access key didn't match</h1><p>Start the connection again from Claude and re-enter the team access key.</p>
<p class="muted"><a href="${escape(denied.redirectTo)}">Return to Claude</a></p>`,
      undefined,
      403,
    );
  }
  const approved = await oauth.approveConsent(request, handle);
  const { redirectTo } = await oauth.completeAuthorization({
    request: approved.request,
    userId: user.toLowerCase().replace(/\s+/g, "-"),
    metadata: { user },
    scope: approved.request.scope,
    props: { user },
  });
  approved.headers.set("Location", redirectTo);
  return new Response(null, { status: 302, headers: approved.headers });
}

const defaultHandler = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/authorize") return await handleAuthorize(request, env);
      if (url.pathname === "/") {
        return page("Criteo MCP", `<h1>Criteo MCP</h1><p>Add <code>${escape(env.PUBLIC_URL)}/mcp</code> as a custom connector in Claude.</p>`);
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
      throw error;
    }
  },
};

let provider: OAuthProvider<Env> | undefined;

function getProvider(env: Env) {
  provider ??= new OAuthProvider<Env>({
    apiRoute: "/mcp",
    apiHandler: apiHandler as any,
    defaultHandler: defaultHandler as any,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/token",
    clientRegistrationEndpoint: "/register",
    resourceMetadata: {
      resource: `${env.PUBLIC_URL}/mcp`,
      authorization_servers: [env.PUBLIC_URL],
      bearer_methods_supported: ["header"],
      resource_name: "Criteo MCP",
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
