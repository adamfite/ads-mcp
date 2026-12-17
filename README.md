# ads-mcp

Three remote MCP connectors for Claude, running on Cloudflare Workers (same pattern as `pinterest-mcp`):

| Connector | URL to add in Claude | Sign-in |
|---|---|---|
| Microsoft Ads (Bing) | `https://msads-mcp.bentonlane.workers.dev/mcp` | Each person signs in with their own Microsoft login and sees only the accounts that login can reach |
| Criteo (retargeting) | `https://criteo-mcp.bentonlane.workers.dev/mcp` | Name + team access key; covers every advertiser that approved the Criteo app |
| Google Ads | `https://google-ads-mcp.bentonlane.workers.dev/mcp` | Each person signs in with their own Google login and sees only the accounts that login can reach (directly or through a manager account) |

All three read **and** write. Every write tool returns a preview (before/after) first and only makes the change when called again with `confirm: true`. Google Ads previews are also dry-run by Google (`validateOnly`), so a change that would fail shows up before anyone approves it.

## Tools

**Microsoft Ads:** `list_accounts`, `list_campaigns`, `list_ad_groups`, `list_keywords`, `list_ads`, `list_negative_keywords`, `run_report` (account / campaign / ad group / keyword / search query / product / asset group, or any report type), `update_campaigns` (status, daily budget, name), `update_ad_groups` (status, CPC bid, name), `update_keywords` (status, bid), `add_keywords`, `add_negative_keywords`, `remove_negative_keywords`, `api_request` (any other Bing Ads API v13 REST call).

**Criteo:** `list_advertisers`, `list_campaigns`, `list_ad_sets`, `get_ad_set`, `run_report`, `update_ad_sets` (budget, bid, name, dates), `start_ad_sets`, `stop_ad_sets`, `update_campaign_spend_limits`, `api_request` (any other Marketing Solutions endpoint). API version `2026-07` (set in `criteo/src/criteo.ts`).

**Google Ads:** `list_accounts`, `list_campaigns`, `run_report` (account / campaign / ad group / keyword / search term / product / asset group), `search` (any GAQL query), `field_metadata`, `list_negative_keywords` (campaign, ad group or shared list), `update_campaigns` (status, daily budget, target ROAS, name), `update_ad_groups` (status, CPC bid, name), `update_keywords` (status, bid), `add_keywords`, `add_negative_keywords`, `remove_negative_keywords`, `mutate` (any other change: ads, assets, new campaigns). API version `v26`, set by `GOOGLE_ADS_API_VERSION` in `google-ads/wrangler.jsonc`; bump it before Google sunsets v26 (about Oct 2027).

Google Ads safety settings (in `google-ads/wrangler.jsonc`):
- Every change returns the full before/after preview (dry-run by Google) plus a one-line "Go ahead?" confirmation, and only happens after a yes.
- `MAX_DAILY_BUDGET` (default 5000): no campaign budget can be set above this.
- `MAX_CHANGE_PCT` (default 0 = off): optional cap on how much a budget can rise, or a target ROAS can fall, in one change.
- `WRITES_ENABLED` (default true): set to `"false"` to make the connector read-only.
- `mutate` sends budget and bid-target changes to `update_campaigns`, and creates new campaigns paused.

## One-time setup

### 1. Microsoft Ads credentials
1. **Developer token:** sign in at <https://developers.ads.microsoft.com> with a Super Admin login on the Benton Lane manager account → *Request token*. Copy it.
2. **App registration:** <https://portal.azure.com> → *Microsoft Entra ID* → *App registrations* → *New registration*.
   - Name: `Benton Lane Ads MCP` (Azure rejects names and URLs containing "Microsoft")
   - Supported account types: **Accounts in any organizational directory and personal Microsoft accounts**
   - Redirect URI: **Web** → `https://msads-mcp.bentonlane.workers.dev/callback`
   - After it's created, copy the **Application (client) ID**, then *Certificates & secrets* → *New client secret* → copy the secret **Value**.

### 2. Criteo credentials
1. <https://developers.criteo.com> → *My apps* → create an app for **Marketing Solutions**.
2. Permissions: **Analytics: Read**, **Campaigns: Manage**, **Audiences: Manage** (and Catalog/Creatives if you want them through `api_request`).
3. Copy the **client ID** and **client secret**.
4. Generate the app's **consent link** and approve it for Urban Forge and each Benton Lane advertiser (whoever is admin on each Criteo account clicks it).

### 3. Google Ads credentials
Use the same Google Cloud project as google-ads-direct and the GA4 connector (`google-ads-mcp`, owned by adam@vanquishecommerce.com).
1. **Consent screen:** *Google Auth Platform* → *Data Access* → make sure `https://www.googleapis.com/auth/adwords` is listed (add it if not) → Save. Audience should already be **External** and **In production**.
2. **OAuth client:** *Clients* → *Create client* → **Web application**, name `Google Ads MCP`, Authorized redirect URI `https://google-ads-mcp.bentonlane.workers.dev/callback`. Copy the **Client ID** and **Client secret** (the secret is only shown once).
3. **Developer token:** the one google-ads-direct already uses (Google Ads → the manager account that owns it → *Admin* → *API Center*). It needs Explorer or Basic access, not Test.

### 4. Cloudflare
1. Cloudflare dashboard → *My Profile* → *API Tokens* → *Create token* → template **Edit Cloudflare Workers**. Include *Workers KV Storage: Edit*.
2. Note your **Account ID** (Workers & Pages overview, right side).
3. If your workers.dev subdomain isn't `bentonlane`, change `PUBLIC_URL` in both `wrangler.jsonc` files and the Azure redirect URI.

### 5. GitHub secrets
Repo → *Settings* → *Secrets and variables* → *Actions* → add:

| Secret | Value |
|---|---|
| `CLOUDFLARE_API_TOKEN` | from step 3 |
| `CLOUDFLARE_ACCOUNT_ID` | from step 3 |
| `MS_CLIENT_ID` | Azure Application (client) ID |
| `MS_CLIENT_SECRET` | Azure client secret value |
| `MS_DEVELOPER_TOKEN` | Microsoft Ads developer token |
| `CRITEO_CLIENT_ID` | Criteo app client ID |
| `CRITEO_CLIENT_SECRET` | Criteo app client secret |
| `CRITEO_CONNECTOR_ACCESS_KEY` | any long passphrase you make up; give it to Kimmy/Nadia so they can connect |
| `GOOGLE_ADS_CLIENT_ID` | Google OAuth client ID from step 3 |
| `GOOGLE_ADS_CLIENT_SECRET` | Google OAuth client secret from step 3 |
| `GOOGLE_ADS_DEVELOPER_TOKEN` | Google Ads developer token |

Then *Actions* → **Deploy MCP connectors** → *Run workflow*. Pushing to `main` redeploys all three (Google Ads is skipped until its secrets exist).

### 6. Add the connectors in Claude
Settings → Connectors → *Add custom connector* → paste each `/mcp` URL above → Connect.

## Optional
- **Who can connect to Google Ads:** `ALLOWED_EMAILS` in `google-ads/wrangler.jsonc` (default `@bentonlane.com,@vanquishecommerce.com,@vanquish.marketing`). Add a full email for anyone outside those domains.
- **Limit who can connect to Microsoft Ads:** set `ALLOWED_EMAILS` in `microsoft-ads/wrangler.jsonc` (e.g. `@bentonlane.com,adam@vanquishecommerce.com`).
- **Tests:** `cd google-ads && npm i && npm test` runs every tool against a mocked Google Ads API.
- **Local dev:** `cd microsoft-ads && npm i && npx wrangler dev` with a `.dev.vars` file holding the secrets and `PUBLIC_URL=http://localhost:8787`.
