import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { buildServer, governorsFrom } from "../src/tools";
import { GoogleAdsClient } from "../src/gads";

const calls: { method: string; url: string; headers: Record<string, string>; body: any }[] = [];
const MCC = "1112223333";
const PP = "9990001111";
const LP = "9990002222";
const DIRECT = "4445556666";

(globalThis as any).fetch = async (input: any, init: any = {}) => {
  const url = String(input);
  const headers = Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k, String(v)]));
  const body = init.body ? JSON.parse(init.body) : undefined;
  calls.push({ method: init.method ?? "GET", url, headers, body });
  const j = (o: any, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json" } });
  const q: string = body?.query ?? "";

  if (url.endsWith("customers:listAccessibleCustomers")) return j({ resourceNames: [`customers/${DIRECT}`, `customers/${MCC}`] });
  if (url.endsWith("googleAdsFields:search")) return j({ results: [{ name: "campaign.name", selectable: true, dataType: "STRING" }] });

  if (q.includes("FROM customer_client")) {
    if (url.includes(`customers/${MCC}/`)) {
      return j({
        results: [
          { customerClient: { id: MCC, descriptiveName: "Benton Lane Manager Account", manager: true, level: "0", status: "ENABLED" } },
          { customerClient: { id: PP, descriptiveName: "Painted Paper", manager: false, level: "1", status: "ENABLED", currencyCode: "USD", timeZone: "America/Chicago" } },
          { customerClient: { id: LP, descriptiveName: "Lemon Park", manager: false, level: "1", status: "CANCELED", currencyCode: "USD" } },
          { customerClient: { id: DIRECT, descriptiveName: "Hillcroft", manager: false, level: "1", status: "ENABLED", currencyCode: "USD" } },
        ],
      });
    }
    return j({ results: [{ customerClient: { id: DIRECT, descriptiveName: "Hillcroft", manager: false, level: "0", status: "ENABLED", currencyCode: "USD" } }] });
  }

  if (url.includes("googleAds:search") && q.startsWith("SELECT campaign.id, campaign.name, campaign.status, campaign.advertising_channel_type, campaign.bidding_strategy_type, campaign.bidding_strategy,")) {
    return j({
      results: [
        { campaign: { id: "77", name: "PP | PMax | Core", status: "ENABLED", advertisingChannelType: "PERFORMANCE_MAX", biddingStrategyType: "MAXIMIZE_CONVERSION_VALUE", maximizeConversionValue: { targetRoas: 4 } }, campaignBudget: { amountMicros: "200000000", name: "PP core" } },
        { campaign: { id: "78", name: "PP | Brand", status: "ENABLED", advertisingChannelType: "SEARCH", biddingStrategyType: "TARGET_SPEND" }, campaignBudget: { amountMicros: "50000000", explicitlyShared: true, name: "Shared brand" } },
      ],
    });
  }
  if (url.includes("googleAds:search") && q.includes("campaign_budget.resource_name")) {
    return j({
      results: [
        { campaign: { id: "77", name: "PP | PMax | Core", status: "ENABLED", biddingStrategyType: "MAXIMIZE_CONVERSION_VALUE", maximizeConversionValue: { targetRoas: 4 } }, campaignBudget: { resourceName: `customers/${PP}/campaignBudgets/555`, amountMicros: "200000000" } },
        { campaign: { id: "78", name: "PP | Brand", status: "ENABLED", biddingStrategyType: "TARGET_SPEND" }, campaignBudget: { resourceName: `customers/${PP}/campaignBudgets/556`, amountMicros: "50000000", explicitlyShared: true } },
      ],
    });
  }
  if (url.includes("googleAds:search") && q.includes("FROM campaign WHERE segments.date")) {
    return j({
      results: [
        { campaign: { id: "77", name: "PP | PMax | Core", status: "ENABLED" }, metrics: { impressions: "1000", clicks: "50", costMicros: "123450000", conversions: 5, conversionsValue: 600.5 } },
        { campaign: { id: "79", name: "PP | Search", status: "ENABLED" }, metrics: { impressions: "10", clicks: "1", costMicros: "2000000", conversions: 0, conversionsValue: 0 } },
      ],
    });
  }
  if (url.endsWith("googleAds:mutate")) {
    if (body.mutateOperations?.some((o: any) => o.adGroupCriterionOperation?.create?.keyword?.text === "bad kw!!")) {
      return j(
        {
          error: {
            code: 400,
            message: "Request contains an invalid argument.",
            status: "INVALID_ARGUMENT",
            details: [
              {
                "@type": "type.googleapis.com/google.ads.googleads.v26.errors.GoogleAdsFailure",
                errors: [{ errorCode: { criterionError: "INVALID_KEYWORD_TEXT" }, message: "The keyword text is invalid.", location: { fieldPathElements: [{ fieldName: "mutate_operations", index: 0 }] } }],
                requestId: "req-123",
              },
            ],
          },
        },
        400,
      );
    }
    return j(body.validateOnly ? {} : { mutateOperationResponses: body.mutateOperations.map(() => ({ ok: true })) });
  }
  return j({ error: { message: "unmocked " + url + " " + q.slice(0, 80) } }, 400);
};

const env = { GOOGLE_CLIENT_ID: "c", GOOGLE_CLIENT_SECRET: "s", GOOGLE_ADS_DEVELOPER_TOKEN: "DEV", GOOGLE_ADS_API_VERSION: "v26" };
const client = new GoogleAdsClient(env, { accessToken: "AT", refreshToken: "RT", expiresAt: Date.now() + 3600_000 });
const server = buildServer(client, governorsFrom({}));
const [a, b] = InMemoryTransport.createLinkedPair();
await server.connect(a);
const mcp = new Client({ name: "t", version: "1" });
await mcp.connect(b);

let failures = 0;
const check = (label: string, ok: boolean) => {
  console.log(`${ok ? "PASS" : "FAIL"} ${label}`);
  if (!ok) failures++;
};
const call = async (name: string, args: any) => {
  const r: any = await mcp.callTool({ name, arguments: args });
  return { error: !!r.isError, text: r.content[0].text as string, json: (() => { try { return JSON.parse(r.content[0].text); } catch { return undefined; } })() };
};

const tools = (await mcp.listTools()).tools.map((t: any) => t.name);
console.log("TOOLS:", tools.join(", "));
check("13 tools registered", tools.length === 13);

const acc = await call("list_accounts", {});
check("list_accounts hides cancelled + managers", acc.json?.accounts?.length === 2);
check("Hillcroft filed under the manager", acc.json?.accounts?.find((x: any) => x.name === "Hillcroft")?.via_manager === "Benton Lane Manager Account");
check("IDs formatted with dashes", acc.json?.accounts?.some((x: any) => x.id === "999-000-1111"));
const firstSearch = calls.find((c) => c.url.includes(`customers/${MCC}/googleAds:search`))!;
check("search sends developer-token + login-customer-id", firstSearch.headers["developer-token"] === "DEV" && firstSearch.headers["login-customer-id"] === MCC && firstSearch.headers.Authorization === "Bearer AT");
check("API version v26 in URL", firstSearch.url.startsWith("https://googleads.googleapis.com/v26/"));

const camps = await call("list_campaigns", { account_id: "Painted Paper" });
check("list_campaigns by name, budget from micros", camps.json?.[0]?.daily_budget === 200 && camps.json?.[0]?.target_roas === 4);
check("shared budget flagged", camps.json?.[1]?.shared_budget === "Shared brand");

const rep = await call("run_report", { account_id: "999-000-1111", report: "campaign", date_range: "LAST_7_DAYS" });
check("report converts cost + adds roas", rep.json?.rows?.[0]?.["metrics.cost"] === 123.45 && rep.json?.rows?.[0]?.roas === 4.86);
check("report totals", rep.json?.totals?.cost === 125.45);
const repQ = calls.filter((c) => c.body?.query?.includes("FROM campaign WHERE segments.date")).pop()!.body.query;
check("report GAQL shape", repQ.includes("segments.date DURING LAST_7_DAYS") && repQ.includes("ORDER BY metrics.cost_micros DESC LIMIT 200"));
const badDate = await call("run_report", { account_id: PP, report: "campaign", start_date: "2026-12-01' OR 1=1", end_date: "2026-12-10" });
check("bad date rejected", badDate.error);

// Governors
const raise = await call("update_campaigns", { account_id: PP, changes: [{ campaign_id: "77", daily_budget: 5000 }] });
check("big budget raise up to the ceiling allowed", raise.json?.preview === true && raise.json?.google_dry_run === "passed");
const ceiling = await call("update_campaigns", { account_id: PP, changes: [{ campaign_id: "77", daily_budget: 6000 }] });
check("ceiling blocked", ceiling.error && ceiling.text.includes("ceiling"));
const troasCut = await call("update_campaigns", { account_id: PP, changes: [{ campaign_id: "77", target_roas: 1.5 }] });
check("big tROAS cut allowed", troasCut.json?.preview === true);
const capped = buildServer(client, governorsFrom({ MAX_CHANGE_PCT: "25" }));
const [e1, e2] = InMemoryTransport.createLinkedPair();
await capped.connect(e1);
const mcp3 = new Client({ name: "t3", version: "1" });
await mcp3.connect(e2);
const cappedRes: any = await mcp3.callTool({ name: "update_campaigns", arguments: { account_id: PP, changes: [{ campaign_id: "77", daily_budget: 300 }] } });
check("optional % limit still works when set", cappedRes.isError && cappedRes.content[0].text.includes("250"));
const shared = await call("update_campaigns", { account_id: PP, changes: [{ campaign_id: "78", daily_budget: 55 }] });
check("shared budget refused", shared.error && shared.text.includes("shared budget"));

const before = calls.length;
const prev = await call("update_campaigns", { account_id: PP, changes: [{ campaign_id: "77", daily_budget: 240, target_roas: 3.5, status: "PAUSED" }] });
const dry = calls.slice(before).find((c) => c.url.endsWith("googleAds:mutate"))!;
check("preview dry-runs with validateOnly", prev.json?.preview === true && prev.json?.google_dry_run === "passed" && dry.body.validateOnly === true);
check("preview ops: campaign + budget", dry.body.mutateOperations.length === 2 && dry.body.mutateOperations[0].campaignOperation.updateMask === "status,maximizeConversionValue.targetRoas" && dry.body.mutateOperations[1].campaignBudgetOperation.update.amountMicros === "240000000");
check("preview before/after", prev.json?.changes?.[0]?.before?.daily_budget === 200 && prev.json?.changes?.[0]?.after?.target_roas === 3.5);
console.log("  confirm line:", prev.json?.confirm);
check("one-line confirm", prev.json?.confirm === "Update 1 campaign(s) in Painted Paper: PP | PMax | Core: status ENABLED → PAUSED, daily budget 200/day → 240/day, target roas 400% → 350%. Go ahead?");
const before2 = calls.length;
const done = await call("update_campaigns", { account_id: PP, changes: [{ campaign_id: "77", daily_budget: 240 }], confirm: true });
const real = calls.slice(before2).find((c) => c.url.endsWith("googleAds:mutate"))!;
check("confirm sends real mutate", done.json?.done === true && real.body.validateOnly === undefined);

const neg = await call("add_negative_keywords", { account_id: PP, level: "shared_list", entity_id: "321", keywords: [{ text: "free", match_type: "PHRASE" }] });
const negOp = calls.filter((c) => c.url.endsWith("googleAds:mutate")).pop()!.body.mutateOperations[0];
check("shared list negative op", neg.json?.confirm?.includes("-free [PHRASE]") && neg.json?.preview === true && negOp.sharedCriterionOperation.create.sharedSet === `customers/${PP}/sharedSets/321`);

const badKw = await call("add_keywords", { account_id: PP, ad_group_id: "1", keywords: [{ text: "bad kw!!", match_type: "EXACT" }] });
check("Google dry-run failure shown in preview", badKw.json?.google_dry_run?.failed?.includes("criterionError.INVALID_KEYWORD_TEXT") && badKw.json?.google_dry_run?.failed?.includes("req-123"));
check("no confirm line when dry run fails", badKw.json?.confirm === undefined);

const rawBudget = await call("mutate", { account_id: PP, summary: "x", operations: [{ campaignBudgetOperation: { update: {} } }] });
check("raw mutate refuses budgets", rawBudget.error);
const rawTroas = await call("mutate", { account_id: PP, summary: "x", operations: [{ campaignOperation: { update: { resourceName: "r" }, updateMask: "maximizeConversionValue.targetRoas" } }] });
check("raw mutate refuses tROAS", rawTroas.error);
const rawCreate = await call("mutate", { account_id: PP, summary: "New campaign", operations: [{ campaignOperation: { create: { name: "New", status: "ENABLED" } } }] });
check("raw create forced paused", rawCreate.json?.changes?.operations?.[0]?.campaignOperation?.create?.status === "PAUSED");

const meta = await call("field_metadata", { pattern: "campaign.%" });
check("field_metadata", !meta.error && calls.pop()!.body.query.includes("LIKE 'campaign.%'"));
const unknown = await call("list_campaigns", { account_id: "Nope Co" });
check("unknown account explained", unknown.error && unknown.text.includes("list_accounts"));

// Read-only mode
const ro = buildServer(client, governorsFrom({ WRITES_ENABLED: "false" }));
const [c2, d2] = InMemoryTransport.createLinkedPair();
await ro.connect(c2);
const mcp2 = new Client({ name: "t2", version: "1" });
await mcp2.connect(d2);
const roRes: any = await mcp2.callTool({ name: "update_campaigns", arguments: { account_id: PP, changes: [{ campaign_id: "77", status: "PAUSED" }] } });
check("read-only mode blocks writes", roRes.isError && roRes.content[0].text.includes("read-only"));

console.log(failures ? `\n${failures} FAILED` : "\nALL PASSED");
process.exit(failures ? 1 : 0);
