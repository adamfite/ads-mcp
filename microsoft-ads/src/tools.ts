import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { MsAdsClient, type Service } from "./msads";

const ALL_CAMPAIGN_TYPES = "Search, Shopping, DynamicSearchAds, Audience, PerformanceMax";
const ALL_AD_TYPES = ["ResponsiveSearch", "ExpandedText", "Text", "Product", "ResponsiveAd", "DynamicSearch", "Image"];

const confirmField = z
  .boolean()
  .default(false)
  .describe("Leave false to get a preview of the change. Set true only after the user has approved the preview.");

function text(data: unknown) {
  return { content: [{ type: "text" as const, text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }] };
}

function fail(err: unknown) {
  return { isError: true, content: [{ type: "text" as const, text: err instanceof Error ? err.message : String(err) }] };
}

function preview(action: string, details: unknown) {
  return text({
    preview: true,
    action,
    details,
    next_step: "Nothing has changed yet. Show this to the user; if they approve, call the same tool again with confirm: true.",
  });
}

function result(action: string, response: any) {
  const nested = (response?.NestedPartialErrors ?? []).flatMap((n: any) => n?.BatchErrors ?? (n ? [n] : []));
  const errors = [...(response?.PartialErrors ?? []), ...nested].filter(Boolean);
  return text({
    done: errors.length === 0,
    action,
    errors: errors.map((e: any) => ({ index: e.Index, code: e.ErrorCode, message: e.Message, details: e.Details })),
    response,
  });
}

const money = (v: any) => (v === null || v === undefined ? v : Number(v));

function slimCampaign(c: any) {
  return {
    id: c.Id,
    name: c.Name,
    status: c.Status,
    type: c.CampaignType,
    budgetType: c.BudgetType,
    dailyBudget: money(c.DailyBudget),
    sharedBudgetId: c.BudgetId ?? null,
    bidStrategy: c.BiddingScheme?.Type,
    targetRoas: c.BiddingScheme?.TargetRoas ?? null,
    targetCpa: c.BiddingScheme?.TargetCpa ?? null,
    maxCpc: c.BiddingScheme?.MaxCpc?.Amount ?? null,
  };
}

const REPORTS: Record<string, { type: string; columns: string[] }> = {
  account: {
    type: "AccountPerformanceReportRequest",
    columns: ["AccountName", "AccountId", "Impressions", "Clicks", "Ctr", "AverageCpc", "Spend", "Conversions", "Revenue", "ReturnOnAdSpend", "CostPerConversion"],
  },
  campaign: {
    type: "CampaignPerformanceReportRequest",
    columns: ["CampaignName", "CampaignId", "CampaignStatus", "CampaignType", "Impressions", "Clicks", "Ctr", "AverageCpc", "Spend", "Conversions", "Revenue", "ReturnOnAdSpend", "ImpressionSharePercent", "ImpressionLostToBudgetPercent"],
  },
  ad_group: {
    type: "AdGroupPerformanceReportRequest",
    columns: ["CampaignName", "AdGroupName", "AdGroupId", "Status", "Impressions", "Clicks", "Ctr", "AverageCpc", "Spend", "Conversions", "Revenue", "ReturnOnAdSpend"],
  },
  keyword: {
    type: "KeywordPerformanceReportRequest",
    columns: ["CampaignName", "AdGroupName", "Keyword", "KeywordId", "BidMatchType", "KeywordStatus", "CurrentMaxCpc", "QualityScore", "Impressions", "Clicks", "Ctr", "AverageCpc", "Spend", "Conversions", "Revenue", "ReturnOnAdSpend"],
  },
  search_query: {
    type: "SearchQueryPerformanceReportRequest",
    columns: ["CampaignName", "AdGroupName", "SearchQuery", "Keyword", "DeliveredMatchType", "Impressions", "Clicks", "Spend", "Conversions", "Revenue", "ReturnOnAdSpend"],
  },
  product: {
    type: "ProductDimensionPerformanceReportRequest",
    columns: ["CampaignName", "MerchantProductId", "Title", "Brand", "Price", "Impressions", "Clicks", "Ctr", "Spend", "Conversions", "Revenue", "ReturnOnAdSpend"],
  },
  asset_group: {
    type: "AssetGroupPerformanceReportRequest",
    columns: ["CampaignName", "AssetGroupName", "AssetGroupId", "AssetGroupStatus", "Impressions", "Clicks", "Spend", "Conversions", "Revenue", "ReturnOnAdSpend"],
  },
};

function ymd(date: string) {
  const [y, m, d] = date.split("-").map(Number);
  if (!y || !m || !d) throw new Error(`Dates must be YYYY-MM-DD, got "${date}"`);
  return { Year: y, Month: m, Day: d };
}

export function buildServer(client: MsAdsClient) {
  const server = new McpServer(
    { name: "microsoft-ads", version: "1.0.0" },
    {
      instructions:
        "Microsoft Advertising (Bing Ads) for Benton Lane brands and clients. Start with list_accounts to get account IDs. " +
        "Every tool that changes an account returns a preview first; only call it again with confirm: true after the user approves the preview.",
    },
  );

  server.registerTool(
    "list_accounts",
    {
      title: "List Microsoft Ads accounts",
      description: "Every Microsoft Ads account this login can reach, with ID, number, status, currency and the manager (customer) it sits under.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        return text(await client.listAccounts());
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "list_campaigns",
    {
      title: "List campaigns",
      description: "Campaigns in an account with status, type, daily budget and bid strategy.",
      inputSchema: z.object({
        account_id: z.string().describe("Account ID or account number from list_accounts"),
        campaign_types: z.string().default(ALL_CAMPAIGN_TYPES).describe("Comma-separated campaign types to include"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ account_id, campaign_types }) => {
      try {
        const acct = await client.resolveAccount(account_id);
        const res = await client.cm(acct.id, "/Campaigns/QueryByAccountId", { AccountId: acct.id, CampaignType: campaign_types });
        return text((res?.Campaigns ?? []).map(slimCampaign));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "list_ad_groups",
    {
      title: "List ad groups",
      description: "Ad groups in a campaign with status and default CPC bid.",
      inputSchema: z.object({ account_id: z.string(), campaign_id: z.string() }),
      annotations: { readOnlyHint: true },
    },
    async ({ account_id, campaign_id }) => {
      try {
        const res = await client.cm(account_id, "/AdGroups/QueryByCampaignId", { CampaignId: campaign_id });
        return text(
          (res?.AdGroups ?? []).map((g: any) => ({
            id: g.Id,
            name: g.Name,
            status: g.Status,
            cpcBid: g.CpcBid?.Amount ?? null,
            bidStrategy: g.BiddingScheme?.Type,
          })),
        );
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "list_keywords",
    {
      title: "List keywords",
      description: "Keywords in an ad group with match type, status and bid.",
      inputSchema: z.object({ account_id: z.string(), ad_group_id: z.string() }),
      annotations: { readOnlyHint: true },
    },
    async ({ account_id, ad_group_id }) => {
      try {
        const res = await client.cm(account_id, "/Keywords/QueryByAdGroupId", { AdGroupId: ad_group_id });
        return text(
          (res?.Keywords ?? []).map((k: any) => ({
            id: k.Id,
            text: k.Text,
            matchType: k.MatchType,
            status: k.Status,
            editorialStatus: k.EditorialStatus,
            bid: k.Bid?.Amount ?? null,
          })),
        );
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "list_ads",
    {
      title: "List ads",
      description: "Ads in an ad group (responsive search ads include their headlines and descriptions).",
      inputSchema: z.object({ account_id: z.string(), ad_group_id: z.string() }),
      annotations: { readOnlyHint: true },
    },
    async ({ account_id, ad_group_id }) => {
      try {
        const res = await client.cm(account_id, "/Ads/QueryByAdGroupId", { AdGroupId: ad_group_id, AdTypes: ALL_AD_TYPES });
        return text(
          (res?.Ads ?? []).map((a: any) => ({
            id: a.Id,
            type: a.Type,
            status: a.Status,
            editorialStatus: a.EditorialStatus,
            finalUrls: a.FinalUrls,
            headlines: a.Headlines?.map((h: any) => h.Asset?.Text),
            descriptions: a.Descriptions?.map((d: any) => d.Asset?.Text),
            path1: a.Path1,
            path2: a.Path2,
          })),
        );
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "list_negative_keywords",
    {
      title: "List negative keywords",
      description: "Negative keywords attached to campaigns or ad groups. For ad groups, pass campaign_id as well.",
      inputSchema: z.object({
        account_id: z.string(),
        entity_type: z.enum(["Campaign", "AdGroup"]),
        entity_ids: z.array(z.string()).min(1),
        campaign_id: z.string().optional().describe("Required when entity_type is AdGroup"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ account_id, entity_type, entity_ids, campaign_id }) => {
      try {
        const res = await client.cm(account_id, "/NegativeKeywords/QueryByEntityIds", {
          EntityIds: entity_ids,
          EntityType: entity_type,
          ParentEntityId: entity_type === "AdGroup" ? campaign_id : null,
        });
        return text(
          (res?.EntityNegativeKeywords ?? []).map((e: any) => ({
            entityId: e.EntityId,
            entityType: e.EntityType,
            negatives: (e.NegativeKeywords ?? []).map((n: any) => ({ id: n.Id, text: n.Text, matchType: n.MatchType })),
          })),
        );
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "run_report",
    {
      title: "Run a performance report",
      description:
        "Pull performance data. Pick a preset report (account, campaign, ad_group, keyword, search_query, product, asset_group) " +
        "or pass report_type with any Microsoft report request type (e.g. GeographicPerformanceReportRequest) and its columns. " +
        "Use a preset date_range or start_date/end_date. Results are capped at max_rows, sorted by Spend when present.",
      inputSchema: z.object({
        account_id: z.string(),
        report: z.enum(["account", "campaign", "ad_group", "keyword", "search_query", "product", "asset_group"]).optional(),
        report_type: z.string().optional().describe("Raw Microsoft report request type, overrides report"),
        columns: z.array(z.string()).optional().describe("Override the default columns (Microsoft column names)"),
        date_range: z
          .enum(["Today", "Yesterday", "LastSevenDays", "ThisWeek", "LastWeek", "LastFourWeeks", "ThisMonth", "LastMonth", "LastThreeMonths", "LastSixMonths", "ThisYear", "LastYear"])
          .optional(),
        start_date: z.string().optional().describe("YYYY-MM-DD"),
        end_date: z.string().optional().describe("YYYY-MM-DD"),
        aggregation: z.enum(["Summary", "Daily", "Weekly", "Monthly", "Hourly", "DayOfWeek"]).default("Summary"),
        campaign_ids: z.array(z.string()).optional().describe("Limit to these campaigns"),
        max_rows: z.number().int().min(1).max(5000).default(200),
      }),
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      try {
        const acct = await client.resolveAccount(args.account_id);
        const preset = REPORTS[args.report ?? "campaign"];
        const type = args.report_type ?? preset.type;
        let columns = args.columns ?? (args.report_type ? undefined : preset.columns);
        if (!columns) throw new Error("Pass columns when using a custom report_type.");
        if (args.aggregation !== "Summary" && !columns.includes("TimePeriod")) columns = ["TimePeriod", ...columns];
        if (!args.date_range && !(args.start_date && args.end_date)) throw new Error("Pass date_range, or both start_date and end_date.");
        const time: Record<string, unknown> = { ReportTimeZone: "CentralTimeUSCanada" };
        if (args.start_date && args.end_date) {
          time.CustomDateRangeStart = ymd(args.start_date);
          time.CustomDateRangeEnd = ymd(args.end_date);
        } else time.PredefinedTime = args.date_range;
        const scope: Record<string, unknown> = { AccountIds: [acct.id] };
        if (args.campaign_ids?.length) {
          scope.Campaigns = args.campaign_ids.map((id) => ({ AccountId: acct.id, CampaignId: id }));
        }
        const request = {
          Type: type,
          ReportName: `MCP ${type}`,
          Format: "Csv",
          FormatVersion: "2.0",
          ExcludeReportHeader: true,
          ExcludeReportFooter: true,
          ExcludeColumnHeaders: false,
          ReturnOnlyCompleteData: false,
          Aggregation: args.aggregation,
          Columns: columns,
          Scope: scope,
          Time: time,
        };
        const { rows, note } = (await client.runReport(acct.id, request)) as { rows: Record<string, string>[]; note?: string };
        const sorted = rows[0] && "Spend" in rows[0] ? [...rows].sort((a, b) => Number(b.Spend) - Number(a.Spend)) : rows;
        return text({
          account: acct.name,
          report: type,
          total_rows: rows.length,
          returned_rows: Math.min(rows.length, args.max_rows),
          note,
          rows: sorted.slice(0, args.max_rows),
        });
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ---------- Write tools (preview first, then confirm) ----------

  server.registerTool(
    "update_campaigns",
    {
      title: "Update campaigns",
      description:
        "Pause/enable campaigns, change daily budgets, or rename. Campaigns on a shared budget need the budget changed instead (use api_request on /Budgets). Previews first.",
      inputSchema: z.object({
        account_id: z.string(),
        changes: z
          .array(
            z.object({
              campaign_id: z.string(),
              status: z.enum(["Active", "Paused"]).optional(),
              daily_budget: z.number().positive().optional(),
              name: z.string().optional(),
            }),
          )
          .min(1)
          .max(100),
        confirm: confirmField,
      }),
      annotations: { destructiveHint: false, idempotentHint: true },
    },
    async ({ account_id, changes, confirm }) => {
      try {
        const acct = await client.resolveAccount(account_id);
        const current = await client.cm(acct.id, "/Campaigns/QueryByIds", {
          AccountId: acct.id,
          CampaignIds: changes.map((c) => c.campaign_id),
          CampaignType: ALL_CAMPAIGN_TYPES,
        });
        const byId = new Map<string, any>((current?.Campaigns ?? []).filter(Boolean).map((c: any) => [String(c.Id), c]));
        const plan = changes.map((ch) => {
          const c = byId.get(ch.campaign_id);
          if (!c) throw new Error(`Campaign ${ch.campaign_id} wasn't found in ${acct.name}.`);
          if (ch.daily_budget !== undefined && c.BudgetId) {
            throw new Error(`Campaign "${c.Name}" uses shared budget ${c.BudgetId}; change that budget instead.`);
          }
          return {
            campaign_id: ch.campaign_id,
            name: c.Name,
            before: { status: c.Status, dailyBudget: money(c.DailyBudget), name: c.Name },
            after: {
              status: ch.status ?? c.Status,
              dailyBudget: ch.daily_budget ?? money(c.DailyBudget),
              name: ch.name ?? c.Name,
            },
          };
        });
        if (!confirm) return preview(`Update ${plan.length} campaign(s) in ${acct.name}`, plan);
        const res = await client.cm(
          acct.id,
          "/Campaigns",
          {
            AccountId: acct.id,
            Campaigns: changes.map((ch) => ({
              Id: ch.campaign_id,
              ...(ch.status && { Status: ch.status }),
              ...(ch.daily_budget !== undefined && { DailyBudget: ch.daily_budget }),
              ...(ch.name && { Name: ch.name }),
            })),
          },
          "PUT",
        );
        return result(`Updated ${plan.length} campaign(s) in ${acct.name}`, res);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "update_ad_groups",
    {
      title: "Update ad groups",
      description: "Pause/enable ad groups, change default CPC bids, or rename. All ad groups must be in the same campaign. Previews first.",
      inputSchema: z.object({
        account_id: z.string(),
        campaign_id: z.string(),
        changes: z
          .array(
            z.object({
              ad_group_id: z.string(),
              status: z.enum(["Active", "Paused"]).optional(),
              cpc_bid: z.number().positive().optional(),
              name: z.string().optional(),
            }),
          )
          .min(1)
          .max(100),
        confirm: confirmField,
      }),
      annotations: { destructiveHint: false, idempotentHint: true },
    },
    async ({ account_id, campaign_id, changes, confirm }) => {
      try {
        const current = await client.cm(account_id, "/AdGroups/QueryByIds", {
          CampaignId: campaign_id,
          AdGroupIds: changes.map((c) => c.ad_group_id),
        });
        const byId = new Map<string, any>((current?.AdGroups ?? []).filter(Boolean).map((g: any) => [String(g.Id), g]));
        const plan = changes.map((ch) => {
          const g = byId.get(ch.ad_group_id);
          if (!g) throw new Error(`Ad group ${ch.ad_group_id} wasn't found in campaign ${campaign_id}.`);
          return {
            ad_group_id: ch.ad_group_id,
            name: g.Name,
            before: { status: g.Status, cpcBid: g.CpcBid?.Amount ?? null, name: g.Name },
            after: { status: ch.status ?? g.Status, cpcBid: ch.cpc_bid ?? g.CpcBid?.Amount ?? null, name: ch.name ?? g.Name },
          };
        });
        if (!confirm) return preview(`Update ${plan.length} ad group(s)`, plan);
        const res = await client.cm(
          account_id,
          "/AdGroups",
          {
            CampaignId: campaign_id,
            AdGroups: changes.map((ch) => ({
              Id: ch.ad_group_id,
              ...(ch.status && { Status: ch.status }),
              ...(ch.cpc_bid !== undefined && { CpcBid: { Amount: ch.cpc_bid } }),
              ...(ch.name && { Name: ch.name }),
            })),
          },
          "PUT",
        );
        return result(`Updated ${plan.length} ad group(s)`, res);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "update_keywords",
    {
      title: "Update keywords",
      description: "Pause/enable keywords or change their bids. All keywords must be in the same ad group. Previews first.",
      inputSchema: z.object({
        account_id: z.string(),
        ad_group_id: z.string(),
        changes: z
          .array(
            z.object({
              keyword_id: z.string(),
              status: z.enum(["Active", "Paused"]).optional(),
              bid: z.number().positive().optional(),
            }),
          )
          .min(1)
          .max(1000),
        confirm: confirmField,
      }),
      annotations: { destructiveHint: false, idempotentHint: true },
    },
    async ({ account_id, ad_group_id, changes, confirm }) => {
      try {
        const current = await client.cm(account_id, "/Keywords/QueryByIds", {
          AdGroupId: ad_group_id,
          KeywordIds: changes.map((c) => c.keyword_id),
        });
        const byId = new Map<string, any>((current?.Keywords ?? []).filter(Boolean).map((k: any) => [String(k.Id), k]));
        const plan = changes.map((ch) => {
          const k = byId.get(ch.keyword_id);
          if (!k) throw new Error(`Keyword ${ch.keyword_id} wasn't found in ad group ${ad_group_id}.`);
          return {
            keyword_id: ch.keyword_id,
            keyword: `${k.Text} [${k.MatchType}]`,
            before: { status: k.Status, bid: k.Bid?.Amount ?? null },
            after: { status: ch.status ?? k.Status, bid: ch.bid ?? k.Bid?.Amount ?? null },
          };
        });
        if (!confirm) return preview(`Update ${plan.length} keyword(s)`, plan);
        const res = await client.cm(
          account_id,
          "/Keywords",
          {
            AdGroupId: ad_group_id,
            Keywords: changes.map((ch) => ({
              Id: ch.keyword_id,
              ...(ch.status && { Status: ch.status }),
              ...(ch.bid !== undefined && { Bid: { Amount: ch.bid } }),
            })),
          },
          "PUT",
        );
        return result(`Updated ${plan.length} keyword(s)`, res);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "add_keywords",
    {
      title: "Add keywords",
      description: "Add keywords to an ad group. Leave bid empty to use the ad group's default bid. Previews first.",
      inputSchema: z.object({
        account_id: z.string(),
        ad_group_id: z.string(),
        keywords: z
          .array(
            z.object({
              text: z.string().min(1),
              match_type: z.enum(["Exact", "Phrase", "Broad"]),
              bid: z.number().positive().optional(),
              status: z.enum(["Active", "Paused"]).default("Active"),
            }),
          )
          .min(1)
          .max(1000),
        confirm: confirmField,
      }),
    },
    async ({ account_id, ad_group_id, keywords, confirm }) => {
      try {
        if (!confirm) return preview(`Add ${keywords.length} keyword(s) to ad group ${ad_group_id}`, keywords);
        const res = await client.cm(account_id, "/Keywords", {
          AdGroupId: ad_group_id,
          Keywords: keywords.map((k) => ({
            Text: k.text,
            MatchType: k.match_type,
            Status: k.status,
            ...(k.bid !== undefined && { Bid: { Amount: k.bid } }),
          })),
        });
        return result(`Added keywords to ad group ${ad_group_id}`, res);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "add_negative_keywords",
    {
      title: "Add negative keywords",
      description: "Add negative keywords to a campaign or ad group. Previews first.",
      inputSchema: z.object({
        account_id: z.string(),
        entity_type: z.enum(["Campaign", "AdGroup"]),
        entity_id: z.string(),
        keywords: z
          .array(z.object({ text: z.string().min(1), match_type: z.enum(["Exact", "Phrase"]) }))
          .min(1)
          .max(1000),
        confirm: confirmField,
      }),
    },
    async ({ account_id, entity_type, entity_id, keywords, confirm }) => {
      try {
        if (!confirm) return preview(`Add ${keywords.length} negative(s) to ${entity_type} ${entity_id}`, keywords);
        const res = await client.cm(account_id, "/EntityNegativeKeywords", {
          EntityNegativeKeywords: [
            {
              EntityId: entity_id,
              EntityType: entity_type,
              NegativeKeywords: keywords.map((k) => ({ Text: k.text, MatchType: k.match_type })),
            },
          ],
        });
        return result(`Added negatives to ${entity_type} ${entity_id}`, res);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "remove_negative_keywords",
    {
      title: "Remove negative keywords",
      description: "Remove negative keywords (by ID from list_negative_keywords) from a campaign or ad group. Previews first.",
      inputSchema: z.object({
        account_id: z.string(),
        entity_type: z.enum(["Campaign", "AdGroup"]),
        entity_id: z.string(),
        negative_keyword_ids: z.array(z.string()).min(1),
        confirm: confirmField,
      }),
      annotations: { destructiveHint: true },
    },
    async ({ account_id, entity_type, entity_id, negative_keyword_ids, confirm }) => {
      try {
        if (!confirm) return preview(`Remove ${negative_keyword_ids.length} negative(s) from ${entity_type} ${entity_id}`, negative_keyword_ids);
        const res = await client.cm(
          account_id,
          "/EntityNegativeKeywords",
          {
            EntityNegativeKeywords: [
              { EntityId: entity_id, EntityType: entity_type, NegativeKeywords: negative_keyword_ids.map((id) => ({ Id: id })) },
            ],
          },
          "DELETE",
        );
        return result(`Removed negatives from ${entity_type} ${entity_id}`, res);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "api_request",
    {
      title: "Raw Microsoft Ads API call",
      description:
        "Call any Bing Ads API v13 REST operation not covered by the other tools (e.g. /Budgets, /Campaigns POST to create, /Ads, ad extensions, audiences). " +
        "service picks the host: campaign (CampaignManagement), customer (CustomerManagement) or reporting. path is relative, e.g. '/Budgets/QueryByIds'. " +
        "Verbs: Query/Get/Search = POST to a .../Query... path, Add = POST, Update = PUT, Delete = DELETE. " +
        "Anything that isn't a read previews first and needs confirm: true.",
      inputSchema: z.object({
        service: z.enum(["campaign", "customer", "reporting"]),
        path: z.string().startsWith("/"),
        method: z.enum(["POST", "PUT", "DELETE"]).default("POST"),
        body: z.record(z.string(), z.unknown()).default({}),
        account_id: z.string().optional().describe("Sets the CustomerAccountId/CustomerId headers"),
        confirm: confirmField,
      }),
    },
    async ({ service, path, method, body, account_id, confirm }) => {
      try {
        const isRead = method === "POST" && /\/(Query|Search|GenerateReport\/(Poll|Submit))|\/QueryBy|\/Get/i.test(path);
        if (!isRead && !confirm) return preview(`${method} ${service}${path}`, { account_id, body });
        const acct = account_id ? await client.resolveAccount(account_id) : undefined;
        const res = await client.call(service as Service, path, body, {
          method,
          accountId: acct?.id,
          customerId: acct?.customerId,
        });
        return isRead ? text(res) : result(`${method} ${path}`, res);
      } catch (e) {
        return fail(e);
      }
    },
  );

  return server;
}
