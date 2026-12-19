// Thin client for the Google Merchant API (the replacement for the Content API for
// Shopping, which Google shut down in Aug 2026). Every call uses the signed-in
// user's own OAuth token, so a user only reaches Merchant Center accounts their
// Google login already has access to.
//   Base: https://merchantapi.googleapis.com/{sub-api}/v1/...
//   e.g.  products/v1/accounts/123/products, reports/v1/accounts/123/reports:search

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const API_BASE = "https://merchantapi.googleapis.com";
export const CONTENT_SCOPE = "https://www.googleapis.com/auth/content";
export const GOOGLE_SCOPES = `openid email profile ${CONTENT_SCOPE}`;

export interface GTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number; // epoch ms
  idToken?: string;
  scope?: string;
}

export interface GEnv {
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
}

export class GAuthError extends Error {
  constructor(message: string, public readonly revoked: boolean) {
    super(message);
  }
}

async function tokenRequest(env: GEnv, params: Record<string, string>, redirectUri?: string): Promise<GTokens> {
  const body = new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, ...params });
  if (redirectUri) body.set("redirect_uri", redirectUri);
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok || !json.access_token) {
    throw new GAuthError(`Google sign-in failed: ${json.error ?? res.status} ${json.error_description ?? ""}`.trim(), json.error === "invalid_grant");
  }
  return {
    accessToken: json.access_token,
    // Google only returns a refresh token on the first exchange; keep the old one on refresh.
    refreshToken: json.refresh_token ?? params.refresh_token,
    expiresAt: Date.now() + (Number(json.expires_in ?? 3600) - 120) * 1000,
    idToken: json.id_token,
    scope: json.scope,
  };
}

export function exchangeCode(env: GEnv, code: string, redirectUri: string, codeVerifier: string) {
  return tokenRequest(env, { grant_type: "authorization_code", code, code_verifier: codeVerifier }, redirectUri);
}

export function refreshTokens(env: GEnv, refreshToken: string) {
  return tokenRequest(env, { grant_type: "refresh_token", refresh_token: refreshToken });
}

export function decodeIdToken(idToken?: string): Record<string, any> {
  if (!idToken) return {};
  try {
    const part = idToken.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(atob(part.padEnd(part.length + ((4 - (part.length % 4)) % 4), "=")));
  } catch {
    return {};
  }
}

export interface Account {
  id: string; // numeric Merchant Center ID
  name: string;
  testAccount: boolean;
  timeZone?: string;
  languageCode?: string;
  advancedAccount?: string; // parent advanced (MCA) account ID, when found through one
}

export const cleanId = (v: string | number) => String(v).replace(/[^0-9]/g, "");

/** Unpadded base64url of "language~feedLabel~offerId" — safe for any offer ID (slashes, tildes...). */
export function productKey(offerId: string, contentLanguage = "en", feedLabel = "US") {
  const raw = `${contentLanguage}~${feedLabel}~${offerId}`;
  const bytes = new TextEncoder().encode(raw);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export class MerchantClient {
  private tokens: GTokens;
  private accountCache?: Promise<Account[]>;

  constructor(
    private env: GEnv,
    tokens: GTokens,
    private onRefresh?: (tokens: GTokens) => void,
    readonly userEmail = "",
  ) {
    this.tokens = { ...tokens };
  }

  private async accessToken(): Promise<string> {
    if (Date.now() >= this.tokens.expiresAt) {
      this.tokens = await refreshTokens(this.env, this.tokens.refreshToken);
      this.onRefresh?.(this.tokens);
    }
    return this.tokens.accessToken;
  }

  /** Low-level call. path is relative to the API host, e.g. "products/v1/accounts/123/products". */
  async call<T = any>(
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    opts: { query?: Record<string, string | number | undefined>; body?: unknown } = {},
  ): Promise<T> {
    const url = new URL(`${API_BASE}/${path.replace(/^\//, "")}`);
    for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
    const res = await fetch(url.toString(), {
      method,
      headers: {
        Authorization: `Bearer ${await this.accessToken()}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: method === "GET" || method === "DELETE" || opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
    const text = await res.text();
    let json: any;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text.slice(0, 500) };
    }
    if (!res.ok) throw new MerchantApiError(res.status, path, json);
    return json as T;
  }

  /** GET a list endpoint and follow nextPageToken. key is the array field, e.g. "products". */
  async listAll(path: string, key: string, query: Record<string, string | number | undefined> = {}, maxItems = 5000) {
    const items: any[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < 100; page++) {
      const res = await this.call("GET", path, { query: { ...query, pageToken } });
      items.push(...(res[key] ?? []));
      pageToken = res.nextPageToken;
      if (!pageToken || items.length >= maxItems) break;
    }
    return { items: items.slice(0, maxItems), truncated: items.length > maxItems || !!pageToken };
  }

  /** Merchant Center reporting query (MCQL), with paging. */
  async report(accountId: string, query: string, maxRows = 5000) {
    const rows: any[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < 50; page++) {
      const res = await this.call("POST", `reports/v1/accounts/${cleanId(accountId)}/reports:search`, {
        body: { query, pageSize: Math.min(maxRows, 5000), ...(pageToken && { pageToken }) },
      });
      rows.push(...(res.results ?? []));
      pageToken = res.nextPageToken;
      if (!pageToken || rows.length >= maxRows) break;
    }
    return { rows: rows.slice(0, maxRows), truncated: rows.length > maxRows || !!pageToken };
  }

  /** Every Merchant Center account this login can reach, including sub-accounts of advanced accounts. */
  listAccounts() {
    this.accountCache ??= (async () => {
      const { items } = await this.listAll("accounts/v1/accounts", "accounts", { pageSize: 500 }, 5000);
      const found = new Map<string, Account>();
      for (const a of items) {
        const id = cleanId(a.accountId ?? a.name);
        if (!id) continue;
        found.set(id, { id, name: a.accountName ?? "(no name)", testAccount: !!a.testAccount, timeZone: a.timeZone?.id, languageCode: a.languageCode });
      }
      // Sub-accounts of advanced accounts the login can reach (ListAccounts may not return them all).
      await Promise.all(
        [...found.values()].slice(0, 20).map(async (parent) => {
          try {
            const subs = await this.listAll(`accounts/v1/accounts/${parent.id}:listSubaccounts`, "accounts", { pageSize: 500 }, 2000);
            for (const s of subs.items) {
              const id = cleanId(s.accountId ?? s.name);
              if (!id) continue;
              const existing = found.get(id);
              if (existing) existing.advancedAccount ??= parent.id;
              else found.set(id, { id, name: s.accountName ?? "(no name)", testAccount: !!s.testAccount, timeZone: s.timeZone?.id, languageCode: s.languageCode, advancedAccount: parent.id });
            }
          } catch {
            // Not an advanced account, or no access to its sub-accounts.
          }
        }),
      );
      return [...found.values()];
    })();
    this.accountCache.catch(() => (this.accountCache = undefined));
    return this.accountCache;
  }

  async resolveAccount(idOrName: string): Promise<Account> {
    const id = cleanId(idOrName);
    if (id && /^\d+$/.test(idOrName.trim())) {
      // A numeric ID works even when listing fails (e.g. before register_api_access has run).
      const accounts = await this.listAccounts().catch(() => [] as Account[]);
      return accounts.find((a) => a.id === id) ?? { id, name: id, testAccount: false };
    }
    const accounts = await this.listAccounts();
    const needle = idOrName.trim().toLowerCase();
    const exact = accounts.filter((a) => a.name.toLowerCase() === needle);
    if (exact.length === 1) return exact[0];
    const partial = accounts.filter((a) => a.name.toLowerCase().includes(needle));
    if (partial.length === 1) return partial[0];
    if (partial.length > 1) throw new Error(`"${idOrName}" matches several accounts (${partial.map((a) => `${a.name} ${a.id}`).join(", ")}). Use the ID.`);
    throw new Error(`Account "${idOrName}" isn't one this Google login can reach. Run list_accounts to see the options.`);
  }
}

export class MerchantApiError extends Error {
  constructor(public status: number, path: string, json: any) {
    super(`Merchant API ${status} on ${path}: ${summarizeError(json)}${hint(status, json)}`);
  }
}

function hint(status: number, json: any) {
  const msg = String(json?.error?.message ?? "");
  if (status === 401 && /not registered/i.test(msg)) {
    return " — This Google Cloud project hasn't been registered with that Merchant Center account yet. An admin of the account can run the register_api_access tool once.";
  }
  if (status === 403 && /has not been used|disabled/i.test(msg)) {
    return " — Turn on the Merchant API in the Google Cloud project (APIs & Services → Library → Merchant API).";
  }
  return "";
}

export function summarizeError(json: any): string {
  const err = json?.error ?? json;
  const violations = (err?.details ?? []).flatMap((d: any) => d?.fieldViolations ?? []);
  const base = err?.message ?? JSON.stringify(json).slice(0, 600);
  if (violations.length) return `${base} (${violations.slice(0, 8).map((v: any) => `${v.field}: ${v.description}`).join("; ")})`;
  return base;
}

// ---------- value helpers ----------

export const round = (n: number, d: number) => Math.round(n * 10 ** d) / 10 ** d;

/** {amountMicros:"19990000", currencyCode:"USD"} -> "19.99 USD" */
export function price(p: any): string | undefined {
  if (!p || p.amountMicros === undefined) return undefined;
  return `${round(Number(p.amountMicros) / 1e6, 2)}${p.currencyCode ? ` ${p.currencyCode}` : ""}`;
}

export function toPrice(amount: number, currency: string) {
  return { amountMicros: String(Math.round(amount * 1e6)), currencyCode: currency };
}

/** google.type.Date {year,month,day} -> "YYYY-MM-DD" */
export function ymdOf(d: any): string | undefined {
  if (!d?.year) return undefined;
  return `${d.year}-${String(d.month).padStart(2, "0")}-${String(d.day).padStart(2, "0")}`;
}

/** Flatten nested report rows into {"field": value}, turning Price objects into "12.34 USD" and Dates into YYYY-MM-DD. */
export function flattenRow(row: any): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const walk = (v: any, key: string) => {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      if ("amountMicros" in v) return void (out[key] = price(v));
      if ("year" in v && "month" in v) return void (out[key] = ymdOf(v));
      for (const [k, child] of Object.entries(v)) walk(child, key ? `${key}.${snake(k)}` : snake(k));
      return;
    }
    out[key] = typeof v === "string" && /^-?\d+$/.test(v) && v.length < 16 ? Number(v) : v;
  };
  // A report row has one view key (productPerformanceView etc.); drop it from the column names.
  const views = Object.values(row ?? {});
  walk(views.length === 1 ? views[0] : row, "");
  return out;
}

const snake = (s: string) => s.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
