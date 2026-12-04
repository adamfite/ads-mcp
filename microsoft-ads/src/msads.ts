// Thin client for the Microsoft Advertising (Bing Ads) API v13 REST endpoints.
// Verbs and paths follow Microsoft's own REST SDK (msads 13.0.31):
//   Query/Get = POST, Add = POST, Update = PUT, Delete = DELETE.
import { unzipSync, strFromU8 } from "fflate";

export const HOSTS = {
  campaign: "https://campaign.api.bingads.microsoft.com/CampaignManagement/v13",
  customer: "https://clientcenter.api.bingads.microsoft.com/CustomerManagement/v13",
  reporting: "https://reporting.api.bingads.microsoft.com/Reporting/v13",
} as const;
export type Service = keyof typeof HOSTS;

const TOKEN_URL = "https://login.microsoftonline.com/common/oauth2/v2.0/token";
export const MS_SCOPES = "https://ads.microsoft.com/msads.manage offline_access openid profile email";

export interface MsTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number; // epoch ms
  idToken?: string;
}

export interface MsEnv {
  MS_CLIENT_ID: string;
  MS_CLIENT_SECRET: string;
  MS_DEVELOPER_TOKEN: string;
}

export class MsAuthError extends Error {
  constructor(message: string, public readonly revoked: boolean) {
    super(message);
  }
}

async function tokenRequest(env: MsEnv, params: Record<string, string>, redirectUri?: string): Promise<MsTokens> {
  const body = new URLSearchParams({
    client_id: env.MS_CLIENT_ID,
    client_secret: env.MS_CLIENT_SECRET,
    scope: MS_SCOPES,
    ...params,
  });
  if (redirectUri) body.set("redirect_uri", redirectUri);
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok || !json.access_token) {
    const revoked = json.error === "invalid_grant";
    throw new MsAuthError(`Microsoft sign-in failed: ${json.error ?? res.status} ${json.error_description ?? ""}`.trim(), revoked);
  }
  return {
    accessToken: json.access_token,
    refreshToken: json.refresh_token ?? params.refresh_token,
    expiresAt: Date.now() + (Number(json.expires_in ?? 3600) - 120) * 1000,
    idToken: json.id_token,
  };
}

export function exchangeCode(env: MsEnv, code: string, redirectUri: string, codeVerifier: string) {
  return tokenRequest(env, { grant_type: "authorization_code", code, code_verifier: codeVerifier }, redirectUri);
}

export function refreshTokens(env: MsEnv, refreshToken: string) {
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

export class MsAdsClient {
  private tokens: MsTokens;
  private accountCache?: Promise<Account[]>;

  constructor(
    private env: MsEnv,
    tokens: MsTokens,
    private onRefresh?: (tokens: MsTokens) => void,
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

  async call<T = any>(
    service: Service,
    path: string,
    body: unknown,
    opts: { method?: "POST" | "PUT" | "DELETE"; accountId?: string; customerId?: string } = {},
  ): Promise<T> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${await this.accessToken()}`,
      DeveloperToken: this.env.MS_DEVELOPER_TOKEN,
      "Content-Type": "application/json",
      Accept: "application/json",
    };
    if (opts.accountId) headers.CustomerAccountId = String(opts.accountId);
    if (opts.customerId) headers.CustomerId = String(opts.customerId);
    const url = `${HOSTS[service]}${path.startsWith("/") ? path : `/${path}`}`;
    const res = await fetch(url, { method: opts.method ?? "POST", headers, body: JSON.stringify(body ?? {}) });
    const text = await res.text();
    let json: any;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text };
    }
    if (!res.ok) {
      const tracking = res.headers.get("TrackingId");
      throw new Error(
        `Microsoft Ads API ${res.status} on ${opts.method ?? "POST"} ${path}: ${summarizeError(json)}${tracking ? ` (TrackingId ${tracking})` : ""}`,
      );
    }
    return json as T;
  }

  /** Every ad account the signed-in user can reach, with the manager (customer) ID each needs in headers. */
  listAccounts(): Promise<Account[]> {
    this.accountCache ??= (async () => {
      const me = await this.call("customer", "/User/Query", { UserId: null });
      const userId = me?.User?.Id;
      const accounts: Account[] = [];
      for (let page = 0; page < 10; page++) {
        const res = await this.call("customer", "/Accounts/Search", {
          Predicates: [{ Field: "UserId", Operator: "Equals", Value: String(userId) }],
          Ordering: null,
          PageInfo: { Index: page, Size: 1000 },
        });
        const batch: any[] = res?.Accounts ?? [];
        for (const a of batch) {
          accounts.push({
            id: String(a.Id),
            name: a.Name,
            number: a.Number,
            customerId: String(a.ParentCustomerId),
            status: a.AccountLifeCycleStatus,
            currency: a.CurrencyCode,
            timeZone: a.TimeZone,
          });
        }
        if (batch.length < 1000) break;
      }
      return accounts;
    })();
    this.accountCache.catch(() => (this.accountCache = undefined));
    return this.accountCache;
  }

  async customerIdFor(accountId: string): Promise<string> {
    const acct = (await this.listAccounts()).find((a) => a.id === String(accountId) || a.number === String(accountId));
    if (!acct) throw new Error(`Account ${accountId} isn't one this Microsoft login can reach. Run list_accounts to see the options.`);
    return acct.customerId;
  }

  async resolveAccount(accountIdOrNumber: string): Promise<Account> {
    const acct = (await this.listAccounts()).find(
      (a) => a.id === String(accountIdOrNumber) || a.number === String(accountIdOrNumber),
    );
    if (!acct) throw new Error(`Account ${accountIdOrNumber} isn't one this Microsoft login can reach. Run list_accounts to see the options.`);
    return acct;
  }

  /** Campaign Management call scoped to an account (sets both header IDs). */
  async cm<T = any>(accountId: string, path: string, body: unknown, method: "POST" | "PUT" | "DELETE" = "POST") {
    const acct = await this.resolveAccount(accountId);
    return this.call<T>("campaign", path, body, { method, accountId: acct.id, customerId: acct.customerId });
  }

  /** Submit a report, poll until ready, download the zipped CSV and parse it. */
  async runReport(accountId: string, reportRequest: Record<string, unknown>, maxWaitMs = 90_000) {
    const acct = await this.resolveAccount(accountId);
    const scope = { accountId: acct.id, customerId: acct.customerId };
    const submit = await this.call("reporting", "/GenerateReport/Submit", { ReportRequest: reportRequest }, scope);
    const id = submit?.ReportRequestId;
    if (!id) throw new Error(`Report was not accepted: ${JSON.stringify(submit).slice(0, 500)}`);
    const started = Date.now();
    let delay = 1500;
    while (Date.now() - started < maxWaitMs) {
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 1.5, 8000);
      const poll = await this.call("reporting", "/GenerateReport/Poll", { ReportRequestId: id }, scope);
      const status = poll?.ReportRequestStatus?.Status;
      if (status === "Success") {
        const url = poll.ReportRequestStatus.ReportDownloadUrl;
        if (!url) return { rows: [], note: "Report finished with no data for this range." };
        const file = new Uint8Array(await (await fetch(url)).arrayBuffer());
        return { rows: parseCsv(extractCsv(file)) };
      }
      if (status === "Error") throw new Error("Microsoft Ads reported an error building this report.");
    }
    throw new Error(`Report ${id} was still building after ${Math.round(maxWaitMs / 1000)}s. Try a shorter date range or fewer columns.`);
  }
}

export interface Account {
  id: string;
  name: string;
  number: string;
  customerId: string;
  status: string;
  currency: string;
  timeZone?: string;
}

function summarizeError(json: any): string {
  const errs = [
    ...(json?.OperationErrors ?? []),
    ...(json?.BatchErrors ?? []),
    ...(json?.PartialErrors ?? []),
    ...(json?.Errors ?? []),
  ];
  if (errs.length) return errs.map((e: any) => `${e.ErrorCode ?? e.Code}: ${e.Message}${e.Details ? ` (${e.Details})` : ""}`).join("; ");
  if (json?.Message) return json.Message;
  return JSON.stringify(json).slice(0, 600);
}

function extractCsv(file: Uint8Array): string {
  // Report downloads are a zip holding one CSV; fall back to plain text if not zipped.
  if (file[0] === 0x50 && file[1] === 0x4b) {
    const entries = unzipSync(file);
    const first = Object.values(entries)[0];
    return first ? strFromU8(first) : "";
  }
  return strFromU8(file);
}

/** Parse Microsoft's report CSV (FormatVersion 2.0, header/footer excluded). */
export function parseCsv(text: string): Record<string, string>[] {
  const clean = text.replace(/^﻿/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < clean.length; i++) {
    const c = clean[i];
    if (quoted) {
      if (c === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && clean[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      if (row.some((v) => v !== "")) rows.push(row);
      row = [];
    } else field += c;
  }
  if (field !== "" || row.length) {
    row.push(field);
    if (row.some((v) => v !== "")) rows.push(row);
  }
  const [header, ...data] = rows;
  if (!header) return [];
  return data.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ""])));
}
