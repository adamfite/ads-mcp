import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { zipSync, strToU8 } from "fflate";
import { buildServer } from "../src/tools";
import { MsAdsClient } from "../src/msads";

const calls: { method: string; url: string; headers: Record<string, string>; body: any }[] = [];
let reportPolls = 0;
(globalThis as any).fetch = async (input: any, init: any = {}) => {
  const url = String(input);
  const headers = Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k, String(v)]));
  const body = init.body ? JSON.parse(init.body) : undefined;
  calls.push({ method: init.method ?? "GET", url, headers, body });
  const j = (o: any, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json" } });
  if (url.endsWith("/User/Query")) return j({ User: { Id: 777 }, CustomerRoles: [] });
  if (url.endsWith("/Accounts/Search")) return j({ Accounts: [{ Id: 1001, Name: "Urban Forge", Number: "F123", ParentCustomerId: 555, AccountLifeCycleStatus: "Active", CurrencyCode: "USD" }] });
  if (url.endsWith("/Campaigns/QueryByAccountId")) return j({ Campaigns: [{ Id: 9, Name: "UF Search", Status: "Active", CampaignType: "Search", BudgetType: "DailyBudgetStandard", DailyBudget: 50, BiddingScheme: { Type: "MaxConversions" } }] });
  if (url.endsWith("/Campaigns/QueryByIds")) return j({ Campaigns: [{ Id: 9, Name: "UF Search", Status: "Active", DailyBudget: 50 }] });
  if (url.endsWith("/Campaigns") && init.method === "PUT") return j({ PartialErrors: [] });
  if (url.endsWith("/GenerateReport/Submit")) return j({ ReportRequestId: "r1" });
  if (url.endsWith("/GenerateReport/Poll")) { reportPolls++; return j({ ReportRequestStatus: reportPolls < 2 ? { Status: "Pending" } : { Status: "Success", ReportDownloadUrl: "https://dl.example/r1.zip" } }); }
  if (url === "https://dl.example/r1.zip") {
    const csv = '﻿"CampaignName","CampaignId","Spend","Clicks"\r\n"UF Search","9","12.50","40"\r\n"UF, Brand","10","99.00","7"\r\n';
    return new Response(zipSync({ "r.csv": strToU8(csv) }));
  }
  if (url.endsWith("/EntityNegativeKeywords")) return j({ PartialErrors: [], NestedPartialErrors: [] });
  return j({ Message: "unmocked " + url }, 400);
};
// make polling fast
const realSetTimeout = globalThis.setTimeout;
(globalThis as any).setTimeout = (fn: any, ms?: number) => realSetTimeout(fn, ms !== undefined && ms <= 8000 ? 1 : ms);

const client = new MsAdsClient(
  { MS_CLIENT_ID: "c", MS_CLIENT_SECRET: "s", MS_DEVELOPER_TOKEN: "DEV" },
  { accessToken: "AT", refreshToken: "RT", expiresAt: Date.now() + 3600_000 },
);
const server = buildServer(client);
const [a, b] = InMemoryTransport.createLinkedPair();
await server.connect(a);
const mcp = new Client({ name: "t", version: "1" });
await mcp.connect(b);

const tools = await mcp.listTools();
console.log("TOOLS:", tools.tools.map((t: any) => t.name).join(", "));
const show = async (name: string, args: any) => {
  const r: any = await mcp.callTool({ name, arguments: args });
  console.log(`\n### ${name}${r.isError ? " (ERROR)" : ""}\n` + r.content[0].text.slice(0, 900));
};
await show("list_accounts", {});
await show("list_campaigns", { account_id: "F123" });
await show("update_campaigns", { account_id: "1001", changes: [{ campaign_id: "9", daily_budget: 75 }] });
const before = calls.length;
await show("update_campaigns", { account_id: "1001", changes: [{ campaign_id: "9", daily_budget: 75, status: "Paused" }], confirm: true });
const put = calls.slice(before).find((c) => c.method === "PUT")!;
console.log("\nPUT sent:", put.url, JSON.stringify(put.body), "headers:", put.headers.CustomerAccountId, put.headers.CustomerId, put.headers.DeveloperToken, put.headers.Authorization);
await show("run_report", { account_id: "1001", report: "campaign", date_range: "LastSevenDays" });
const sub = calls.find((c) => c.url.endsWith("/GenerateReport/Submit"))!;
console.log("\nReport body:", JSON.stringify(sub.body).slice(0, 500));
await show("add_negative_keywords", { account_id: "1001", entity_type: "Campaign", entity_id: "9", keywords: [{ text: "free", match_type: "Phrase" }], confirm: true });
await show("api_request", { service: "campaign", path: "/Budgets", method: "PUT", body: { Budgets: [] }, account_id: "1001" });
await show("list_campaigns", { account_id: "nope" });
process.exit(0);
