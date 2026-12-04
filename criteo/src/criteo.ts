// Client for the Criteo Marketing Solutions API (retargeting).
// One app (client credentials) covers every advertiser that has approved it
// through Criteo's consent link.
export const API_VERSION = "2026-07";
const BASE = "https://api.criteo.com";

export interface CriteoEnv {
  CRITEO_CLIENT_ID: string;
  CRITEO_CLIENT_SECRET: string;
}

let cachedToken: { token: string; expiresAt: number; clientId: string } | undefined;

export class CriteoClient {
  constructor(private env: CriteoEnv) {}

  private async token(): Promise<string> {
    if (cachedToken && cachedToken.clientId === this.env.CRITEO_CLIENT_ID && Date.now() < cachedToken.expiresAt) {
      return cachedToken.token;
    }
    const res = await fetch(`${BASE}/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: this.env.CRITEO_CLIENT_ID,
        client_secret: this.env.CRITEO_CLIENT_SECRET,
      }),
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok || !json.access_token) {
      throw new Error(`Criteo auth failed (${res.status}): ${json.error_description ?? json.error ?? "check CRITEO_CLIENT_ID / CRITEO_CLIENT_SECRET"}`);
    }
    cachedToken = {
      token: json.access_token,
      expiresAt: Date.now() + (Number(json.expires_in ?? 900) - 60) * 1000,
      clientId: this.env.CRITEO_CLIENT_ID,
    };
    return cachedToken.token;
  }

  /** path is relative to the version, e.g. "/marketing-solutions/ad-sets/search". */
  async call<T = any>(method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", path: string, body?: unknown): Promise<T> {
    const url = `${BASE}/${API_VERSION}${path.startsWith("/") ? path : `/${path}`}`;
    const res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${await this.token()}`,
        Accept: "application/json",
        ...(body !== undefined && { "Content-Type": "application/json" }),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json: any;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text };
    }
    if (!res.ok) {
      throw new Error(`Criteo API ${res.status} on ${method} ${path}: ${summarizeErrors(json)}`);
    }
    return json as T;
  }

  async advertisers(): Promise<{ id: string; name: string }[]> {
    const res = await this.call("GET", "/advertisers/me");
    return (res?.data ?? []).map((a: any) => ({ id: String(a.id), name: a.attributes?.advertiserName ?? a.attributes?.name ?? "" }));
  }

  async searchAdSets(filters: { adSetIds?: string[]; advertiserIds?: string[]; campaignIds?: string[] }) {
    const res = await this.call("POST", "/marketing-solutions/ad-sets/search", { filters });
    return (res?.data ?? []) as any[];
  }

  async searchCampaigns(filters: { advertiserIds?: string[]; campaignIds?: string[] }) {
    const res = await this.call("POST", "/marketing-solutions/campaigns/search", { filters });
    return (res?.data ?? []) as any[];
  }
}

export function summarizeErrors(json: any): string {
  const errs = json?.errors ?? json?.Errors ?? [];
  if (Array.isArray(errs) && errs.length) {
    return errs.map((e: any) => [e.code, e.title, e.detail].filter(Boolean).join(": ")).join("; ");
  }
  if (json?.message) return json.message;
  return JSON.stringify(json).slice(0, 600);
}
