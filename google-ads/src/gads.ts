// Thin client for the Google Ads API REST interface.
//   Reads:   POST customers/{id}/googleAds:search   (GAQL)
//   Writes:  POST customers/{id}/{service}:mutate   (validateOnly for dry runs)
// Every call carries the shared developer token plus the signed-in user's own
// OAuth token, so a user only reaches accounts their Google login can reach.

const TOKEN_URL = "https://oauth2.googleapis.com/token";
export const ADWORDS_SCOPE = "https://www.googleapis.com/auth/adwords";
export const GOOGLE_SCOPES = `openid email profile ${ADWORDS_SCOPE}`;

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
  GOOGLE_ADS_DEVELOPER_TOKEN: string;
  GOOGLE_ADS_API_VERSION?: string;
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
  id: string; // 10 digits, no dashes
  name: string;
  status: string;
  currency: string;
  timeZone: string;
  manager: boolean;
  loginCustomerId: string; // the manager (or the account itself) to send in login-customer-id
  managerName?: string;
}

export const cleanId = (v: string | number) => String(v).replace(/[^0-9]/g, "");

export class GoogleAdsClient {
  private tokens: GTokens;
  private accountCache?: Promise<{ accounts: Account[]; skipped: { id: string; reason: string }[] }>;
  readonly version: string;

  constructor(
    private env: GEnv,
    tokens: GTokens,
    private onRefresh?: (tokens: GTokens) => void,
  ) {
    this.tokens = { ...tokens };
    this.version = env.GOOGLE_ADS_API_VERSION || "v26";
  }

  private async accessToken(): Promise<string> {
    if (Date.now() >= this.tokens.expiresAt) {
      this.tokens = await refreshTokens(this.env, this.tokens.refreshToken);
      this.onRefresh?.(this.tokens);
    }
    return this.tokens.accessToken;
  }

  /** Low-level call. path is relative to /vNN/, e.g. "customers/123/googleAds:search". */
  async call<T = any>(path: string, body: unknown, opts: { method?: "GET" | "POST"; loginCustomerId?: string } = {}): Promise<T> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${await this.accessToken()}`,
      "developer-token": this.env.GOOGLE_ADS_DEVELOPER_TOKEN,
      "Content-Type": "application/json",
      Accept: "application/json",
    };
    if (opts.loginCustomerId) headers["login-customer-id"] = cleanId(opts.loginCustomerId);
    const method = opts.method ?? "POST";
    const url = `https://googleads.googleapis.com/${this.version}/${path.replace(/^\//, "")}`;
    const res = await fetch(url, { method, headers, body: method === "GET" ? undefined : JSON.stringify(body ?? {}) });
    const text = await res.text();
    let json: any;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text.slice(0, 500) };
    }
    if (!res.ok) throw new GoogleAdsApiError(res.status, path, json);
    return json as T;
  }

  /** GAQL search with paging. Returns raw result rows (camelCase JSON). */
  async search(customerId: string, query: string, loginCustomerId: string, maxRows = 10_000): Promise<{ rows: any[]; truncated: boolean }> {
    const rows: any[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < 50; page++) {
      const res = await this.call(`customers/${cleanId(customerId)}/googleAds:search`, { query, ...(pageToken && { pageToken }) }, { loginCustomerId });
      rows.push(...(res.results ?? []));
      pageToken = res.nextPageToken;
      if (!pageToken || rows.length >= maxRows) break;
    }
    return { rows: rows.slice(0, maxRows), truncated: rows.length > maxRows || !!pageToken };
  }

  /**
   * Every account this login can reach, directly or through a manager account,
   * with the login-customer-id each one needs.
   */
  listAccounts() {
    this.accountCache ??= (async () => {
      const res = await this.call<{ resourceNames?: string[] }>("customers:listAccessibleCustomers", undefined, { method: "GET" });
      const direct = (res.resourceNames ?? []).map((r) => cleanId(r));
      const found = new Map<string, Account>();
      const skipped: { id: string; reason: string }[] = [];
      const query =
        "SELECT customer_client.id, customer_client.descriptive_name, customer_client.manager, customer_client.level, " +
        "customer_client.status, customer_client.currency_code, customer_client.time_zone FROM customer_client";
      const results = await mapLimit(direct, 5, async (rootId) => {
        try {
          return { rootId, rows: (await this.search(rootId, query, rootId)).rows };
        } catch (e) {
          skipped.push({ id: rootId, reason: e instanceof Error ? e.message.slice(0, 200) : String(e) });
          return { rootId, rows: [] as any[] };
        }
      });
      // Managers first so sub-accounts are filed under their top manager, not themselves.
      results.sort((a, b) => Number(isManager(b.rows, b.rootId)) - Number(isManager(a.rows, a.rootId)));
      for (const { rootId, rows } of results) {
        const root = rows.find((r) => cleanId(r.customerClient?.id) === rootId);
        for (const r of rows) {
          const c = r.customerClient ?? {};
          const id = cleanId(c.id);
          if (!id || found.has(id)) continue;
          found.set(id, {
            id,
            name: c.descriptiveName ?? "(no name)",
            status: c.status ?? "UNKNOWN",
            currency: c.currencyCode ?? "",
            timeZone: c.timeZone ?? "",
            manager: !!c.manager,
            loginCustomerId: rootId,
            managerName: id === rootId ? undefined : root?.customerClient?.descriptiveName,
          });
        }
      }
      return { accounts: [...found.values()], skipped };
    })();
    this.accountCache.catch(() => (this.accountCache = undefined));
    return this.accountCache;
  }

  async resolveAccount(idOrName: string): Promise<Account> {
    const { accounts } = await this.listAccounts();
    const id = cleanId(idOrName);
    const byId = id ? accounts.find((a) => a.id === id) : undefined;
    if (byId) return byId;
    const needle = idOrName.trim().toLowerCase();
    const byName = accounts.filter((a) => !a.manager && a.name.toLowerCase() === needle);
    if (byName.length === 1) return byName[0];
    throw new Error(`Account "${idOrName}" isn't one this Google login can reach. Run list_accounts to see the options.`);
  }

  async gaql(account: Account, query: string, maxRows?: number) {
    return this.search(account.id, query, account.loginCustomerId, maxRows);
  }

  /** service is the mutate resource, e.g. "campaigns", "campaignBudgets", "adGroupCriteria". */
  async mutate(account: Account, service: string, operations: unknown[], validateOnly: boolean) {
    return this.call(
      `customers/${account.id}/${service}:mutate`,
      { operations, validateOnly, partialFailure: false, responseContentType: "RESOURCE_NAME_ONLY" },
      { loginCustomerId: account.loginCustomerId },
    );
  }
}

function isManager(rows: any[], rootId: string) {
  return !!rows.find((r) => cleanId(r.customerClient?.id) === rootId)?.customerClient?.manager;
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

export class GoogleAdsApiError extends Error {
  constructor(public status: number, path: string, json: any) {
    super(`Google Ads API ${status} on ${path}: ${summarizeError(json)}`);
  }
}

export function summarizeError(json: any): string {
  const err = json?.error ?? json;
  const failures = (err?.details ?? []).flatMap((d: any) => d?.errors ?? []);
  if (failures.length) {
    const parts = failures.slice(0, 8).map((f: any) => {
      const code = f.errorCode ? Object.entries(f.errorCode).map(([k, v]) => `${k}.${v}`).join(",") : "";
      const where = (f.location?.fieldPathElements ?? []).map((p: any) => p.fieldName + (p.index !== undefined ? `[${p.index}]` : "")).join(".");
      return `${code}: ${f.message}${where ? ` (at ${where})` : ""}`;
    });
    const requestId = (err?.details ?? []).find((d: any) => d?.requestId)?.requestId;
    return parts.join("; ") + (requestId ? ` (request ${requestId})` : "");
  }
  if (err?.message) return err.message;
  return JSON.stringify(json).slice(0, 600);
}

/** Flatten {campaign:{id,name}, metrics:{costMicros}} into {"campaign.id":..., "metrics.cost_micros":...}. */
export function flatten(row: any, prefix = "", out: Record<string, unknown> = {}) {
  for (const [k, v] of Object.entries(row ?? {})) {
    const key = prefix ? `${prefix}.${snake(k)}` : snake(k);
    if (v && typeof v === "object" && !Array.isArray(v)) flatten(v, key, out);
    else out[key] = v;
  }
  return out;
}

const snake = (s: string) => s.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

/** Turn *_micros fields into currency amounts and add cost-based ratios. */
export function tidy(flat: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(flat)) {
    if (k.endsWith("_micros") && v !== undefined && v !== null && !Array.isArray(v)) out[k.replace(/_micros$/, "")] = round(Number(v) / 1e6, 2);
    else if (k.startsWith("metrics.") && typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v)) out[k] = Number(v);
    else out[k] = v;
  }
  const cost = Number(out["metrics.cost"] ?? NaN);
  const value = Number(out["metrics.conversions_value"] ?? NaN);
  const conv = Number(out["metrics.conversions"] ?? NaN);
  if (!Number.isNaN(cost) && !Number.isNaN(value)) out["roas"] = cost > 0 ? round(value / cost, 2) : null;
  if (!Number.isNaN(cost) && !Number.isNaN(conv)) out["cpa"] = conv > 0 ? round(cost / conv, 2) : null;
  return out;
}

export const round = (n: number, d: number) => Math.round(n * 10 ** d) / 10 ** d;
export const toMicros = (amount: number) => String(Math.round(amount * 1e6));
