import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { CriteoClient } from "./criteo";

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
  const errors = response?.errors ?? [];
  return text({ done: errors.length === 0, action, errors, warnings: response?.warnings ?? [], response });
}

function slimAdSet(a: any) {
  const x = a.attributes ?? {};
  return {
    id: a.id,
    name: x.name,
    advertiserId: x.advertiserId,
    campaignId: x.campaignId,
    activation: x.schedule?.activationStatus,
    delivery: x.schedule?.deliveryStatus,
    startDate: x.schedule?.startDate?.value ?? null,
    endDate: x.schedule?.endDate?.value ?? null,
    budget: x.budget
      ? {
          amount: x.budget.budgetAmount ?? null,
          renewal: x.budget.budgetRenewal,
          strategy: x.budget.budgetStrategy,
          pacing: x.budget.pacingBehavior,
        }
      : null,
    bidding: x.bidding ? { amount: x.bidding.bidAmount ?? null, costController: x.bidding.costController } : null,
    objective: x.objective,
    mediaType: x.mediaType,
  };
}

function slimCampaign(c: any) {
  const x = c.attributes ?? {};
  return {
    id: c.id,
    name: x.name,
    advertiserId: x.advertiserId,
    goal: x.goal,
    spendLimit: x.spendLimit
      ? {
          amount: x.spendLimit.spendLimitAmount?.value ?? null,
          renewal: x.spendLimit.spendLimitRenewal,
          type: x.spendLimit.spendLimitType,
        }
      : null,
    budgetAutomation: x.budgetAutomation?.enabled ?? null,
  };
}

const DEFAULT_METRICS = [
  "Displays",
  "Clicks",
  "AdvertiserCost",
  "SalesPc30dPv24h",
  "RevenueGeneratedPc30dPv24h",
  "RoasPc30dPv24h",
  "CostPerOrderPc30dPv24h",
];

export function buildServer(client: CriteoClient) {
  const server = new McpServer(
    { name: "criteo", version: "1.0.0" },
    {
      instructions:
        "Criteo retargeting (Marketing Solutions) for Urban Forge and Benton Lane brands. Start with list_advertisers. " +
        "Ad sets carry the budgets and bids. Every tool that changes an account returns a preview first; " +
        "only call it again with confirm: true after the user approves the preview.",
    },
  );

  server.registerTool(
    "list_advertisers",
    {
      title: "List Criteo advertisers",
      description: "Advertisers that have approved this app. If a brand is missing, it still needs to accept the app's consent link in Criteo.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        return text(await client.advertisers());
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "list_campaigns",
    {
      title: "List campaigns",
      description: "Campaigns with their spend limits. Filter by advertiser and/or campaign IDs (empty = everything).",
      inputSchema: z.object({
        advertiser_ids: z.array(z.string()).optional(),
        campaign_ids: z.array(z.string()).optional(),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ advertiser_ids, campaign_ids }) => {
      try {
        const rows = await client.searchCampaigns({ advertiserIds: advertiser_ids, campaignIds: campaign_ids });
        return text(rows.map(slimCampaign));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "list_ad_sets",
    {
      title: "List ad sets",
      description: "Ad sets with on/off status, delivery status, budget and bid. Filter by advertiser, campaign or ad set IDs.",
      inputSchema: z.object({
        advertiser_ids: z.array(z.string()).optional(),
        campaign_ids: z.array(z.string()).optional(),
        ad_set_ids: z.array(z.string()).optional(),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ advertiser_ids, campaign_ids, ad_set_ids }) => {
      try {
        const rows = await client.searchAdSets({ advertiserIds: advertiser_ids, campaignIds: campaign_ids, adSetIds: ad_set_ids });
        return text(rows.map(slimAdSet));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "get_ad_set",
    {
      title: "Get one ad set (full detail)",
      description: "Full ad set detail including targeting, frequency capping, attribution and scheduled budgets.",
      inputSchema: z.object({ ad_set_id: z.string() }),
      annotations: { readOnlyHint: true },
    },
    async ({ ad_set_id }) => {
      try {
        return text(await client.call("GET", `/marketing-solutions/ad-sets/${encodeURIComponent(ad_set_id)}`));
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
        "Criteo statistics for one or more advertisers. Defaults to ad set level with spend, sales, revenue, ROAS and CPO " +
        "(post-click 30 day / post-view 24 hour attribution). Pass dimensions/metrics to change it, e.g. dimensions [\"Day\"] for a daily trend.",
      inputSchema: z.object({
        advertiser_ids: z.array(z.string()).min(1),
        start_date: z.string().describe("YYYY-MM-DD"),
        end_date: z.string().describe("YYYY-MM-DD"),
        dimensions: z.array(z.string()).default(["Advertiser", "Campaign", "AdsetId", "Adset"]),
        metrics: z.array(z.string()).default(DEFAULT_METRICS),
        currency: z.string().default("USD"),
        timezone: z.string().default("America/Chicago"),
        ad_set_ids: z.array(z.string()).optional(),
        max_rows: z.number().int().min(1).max(5000).default(200),
      }),
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      try {
        const res = await client.call("POST", "/statistics/report", {
          advertiserIds: args.advertiser_ids.join(","),
          startDate: `${args.start_date}T00:00:00.000`,
          endDate: `${args.end_date}T23:59:59.999`,
          dimensions: args.dimensions,
          metrics: args.metrics,
          currency: args.currency,
          timezone: args.timezone,
          format: "json",
          ...(args.ad_set_ids?.length && { adSetIds: args.ad_set_ids }),
        });
        const rows: any[] = res?.Rows ?? res?.rows ?? res?.data ?? [];
        if (!Array.isArray(rows)) return text(res);
        const sorted = rows[0] && "AdvertiserCost" in rows[0] ? [...rows].sort((a, b) => Number(b.AdvertiserCost) - Number(a.AdvertiserCost)) : rows;
        return text({
          total_rows: rows.length,
          returned_rows: Math.min(rows.length, args.max_rows),
          totals: res?.Total ?? res?.total ?? null,
          rows: sorted.slice(0, args.max_rows),
        });
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ---------- Write tools (preview first, then confirm) ----------

  server.registerTool(
    "update_ad_sets",
    {
      title: "Update ad sets",
      description:
        "Change ad set budgets, bids, names or start/end dates. budget_amount is in the ad set's currency and follows its current renewal (daily, monthly...). " +
        "To turn ad sets on or off use start_ad_sets / stop_ad_sets. Previews first.",
      inputSchema: z.object({
        changes: z
          .array(
            z.object({
              ad_set_id: z.string(),
              name: z.string().optional(),
              budget_amount: z.number().positive().optional(),
              budget_renewal: z.enum(["daily", "monthly", "lifetime", "weekly"]).optional(),
              bid_amount: z.number().positive().optional(),
              start_date: z.string().optional().describe("ISO date-time"),
              end_date: z.string().nullable().optional().describe("ISO date-time, or null to remove the end date"),
            }),
          )
          .min(1)
          .max(50),
        confirm: confirmField,
      }),
      annotations: { destructiveHint: false, idempotentHint: true },
    },
    async ({ changes, confirm }) => {
      try {
        const current = await client.searchAdSets({ adSetIds: changes.map((c) => c.ad_set_id) });
        const byId = new Map(current.map((a) => [String(a.id), slimAdSet(a)]));
        const plan = changes.map((ch) => {
          const a = byId.get(ch.ad_set_id);
          if (!a) throw new Error(`Ad set ${ch.ad_set_id} wasn't found (or its advertiser hasn't approved this app).`);
          return {
            ad_set_id: ch.ad_set_id,
            name: a.name,
            before: { name: a.name, budget: a.budget?.amount, renewal: a.budget?.renewal, bid: a.bidding?.amount, start: a.startDate, end: a.endDate },
            after: {
              name: ch.name ?? a.name,
              budget: ch.budget_amount ?? a.budget?.amount,
              renewal: ch.budget_renewal ?? a.budget?.renewal,
              bid: ch.bid_amount ?? a.bidding?.amount,
              start: ch.start_date ?? a.startDate,
              end: ch.end_date === undefined ? a.endDate : ch.end_date,
            },
          };
        });
        if (!confirm) return preview(`Update ${plan.length} ad set(s)`, plan);
        const data = changes.map((ch) => {
          const attributes: Record<string, unknown> = {};
          if (ch.name) attributes.name = ch.name;
          if (ch.budget_amount !== undefined || ch.budget_renewal) {
            attributes.budget = {
              ...(ch.budget_amount !== undefined && { budgetAmount: { value: ch.budget_amount } }),
              ...(ch.budget_renewal && { budgetRenewal: ch.budget_renewal }),
            };
          }
          if (ch.bid_amount !== undefined) attributes.bidding = { bidAmount: { value: ch.bid_amount } };
          if (ch.start_date !== undefined || ch.end_date !== undefined) {
            attributes.scheduling = {
              ...(ch.start_date !== undefined && { startDate: { value: ch.start_date } }),
              ...(ch.end_date !== undefined && { endDate: { value: ch.end_date } }),
            };
          }
          return { id: ch.ad_set_id, type: "PatchAdSetV26Q1", attributes };
        });
        const res = await client.call("PATCH", "/marketing-solutions/ad-sets", { data });
        return result(`Updated ${plan.length} ad set(s)`, res);
      } catch (e) {
        return fail(e);
      }
    },
  );

  for (const [name, verb] of [
    ["start_ad_sets", "start"],
    ["stop_ad_sets", "stop"],
  ] as const) {
    server.registerTool(
      name,
      {
        title: verb === "start" ? "Turn ad sets on" : "Turn ad sets off",
        description: `${verb === "start" ? "Start (turn on)" : "Stop (turn off)"} ad sets by ID. Previews first.`,
        inputSchema: z.object({ ad_set_ids: z.array(z.string()).min(1).max(50), confirm: confirmField }),
        annotations: { destructiveHint: false, idempotentHint: true },
      },
      async ({ ad_set_ids, confirm }) => {
        try {
          if (!confirm) {
            const current = await client.searchAdSets({ adSetIds: ad_set_ids });
            const found = current.map(slimAdSet).map((a) => ({ id: a.id, name: a.name, now: a.activation, delivery: a.delivery, after: verb === "start" ? "on" : "off" }));
            const missing = ad_set_ids.filter((id) => !found.some((f) => String(f.id) === id));
            return preview(`${verb === "start" ? "Start" : "Stop"} ${ad_set_ids.length} ad set(s)`, { ad_sets: found, not_found: missing });
          }
          const res = await client.call("POST", `/marketing-solutions/ad-sets/${verb}`, {
            data: ad_set_ids.map((id) => ({ id, type: "AdSetId" })),
          });
          return result(`${verb === "start" ? "Started" : "Stopped"} ${ad_set_ids.length} ad set(s)`, res);
        } catch (e) {
          return fail(e);
        }
      },
    );
  }

  server.registerTool(
    "update_campaign_spend_limits",
    {
      title: "Update campaign spend limits",
      description: "Set or remove campaign-level spend caps (capped with an amount and renewal, or uncapped). Previews first.",
      inputSchema: z.object({
        changes: z
          .array(
            z.object({
              campaign_id: z.string(),
              type: z.enum(["capped", "uncapped"]),
              amount: z.number().positive().optional().describe("Required when type is capped"),
              renewal: z.enum(["daily", "monthly", "lifetime"]).optional(),
            }),
          )
          .min(1)
          .max(50),
        confirm: confirmField,
      }),
      annotations: { destructiveHint: false, idempotentHint: true },
    },
    async ({ changes, confirm }) => {
      try {
        for (const ch of changes) {
          if (ch.type === "capped" && ch.amount === undefined) throw new Error(`Campaign ${ch.campaign_id}: a capped spend limit needs an amount.`);
        }
        const current = await client.searchCampaigns({ campaignIds: changes.map((c) => c.campaign_id) });
        const byId = new Map(current.map((c) => [String(c.id), slimCampaign(c)]));
        const plan = changes.map((ch) => {
          const c = byId.get(ch.campaign_id);
          if (!c) throw new Error(`Campaign ${ch.campaign_id} wasn't found.`);
          return {
            campaign_id: ch.campaign_id,
            name: c.name,
            before: c.spendLimit,
            after: { type: ch.type, amount: ch.type === "capped" ? ch.amount : null, renewal: ch.renewal ?? c.spendLimit?.renewal },
          };
        });
        if (!confirm) return preview(`Update spend limits on ${plan.length} campaign(s)`, plan);
        const res = await client.call("PATCH", "/marketing-solutions/campaigns", {
          data: changes.map((ch) => ({
            id: ch.campaign_id,
            type: "Campaign",
            attributes: {
              spendLimit: {
                spendLimitType: ch.type,
                ...(ch.type === "capped" && { spendLimitAmount: { value: ch.amount } }),
                ...(ch.renewal && { spendLimitRenewal: ch.renewal }),
              },
            },
          })),
        });
        return result(`Updated spend limits on ${plan.length} campaign(s)`, res);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "api_request",
    {
      title: "Raw Criteo API call",
      description:
        `Call any Criteo Marketing Solutions endpoint not covered by the other tools (audiences, product sets, category bids, display multipliers, creatives, creating ad sets...). ` +
        `path is relative to the API version, e.g. "/marketing-solutions/ad-sets/123/category-bids". ` +
        "GETs and searches run straight away; anything else previews first and needs confirm: true.",
      inputSchema: z.object({
        method: z.enum(["GET", "POST", "PATCH", "PUT", "DELETE"]).default("GET"),
        path: z.string().startsWith("/"),
        body: z.unknown().optional(),
        confirm: confirmField,
      }),
    },
    async ({ method, path, body, confirm }) => {
      try {
        const isRead = method === "GET" || (method === "POST" && /\/(search|report)(\/|$)|\/statistics\//.test(path));
        if (!isRead && !confirm) return preview(`${method} ${path}`, { body });
        const res = await client.call(method, path, method === "GET" ? undefined : (body ?? {}));
        return isRead ? text(res) : result(`${method} ${path}`, res);
      } catch (e) {
        return fail(e);
      }
    },
  );

  return server;
}
