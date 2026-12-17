import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { GoogleAdsClient, type Account, cleanId, flatten, tidy, toMicros, round } from "./gads";

export interface Governors {
  writesEnabled: boolean;
  maxDailyBudget: number; // account currency
  maxChangePct: number; // max % a budget can rise, or a tROAS can fall, in one change (0 = no limit)
}

export function governorsFrom(env: { WRITES_ENABLED?: string; MAX_DAILY_BUDGET?: string; MAX_CHANGE_PCT?: string }): Governors {
  return {
    writesEnabled: (env.WRITES_ENABLED ?? "true").toLowerCase() !== "false",
    maxDailyBudget: Number(env.MAX_DAILY_BUDGET || 5000),
    maxChangePct: Number(env.MAX_CHANGE_PCT || 0),
  };
}

const confirmField = z
  .boolean()
  .default(false)
  .describe("Leave false first: nothing changes; you get a before/after preview (dry-run by Google) and a one-line confirmation to ask the user. Set true only after they say yes.");

const accountField = z.string().describe("Account ID (123-456-7890 or 1234567890) or exact account name from list_accounts");

function text(data: unknown) {
  return { content: [{ type: "text" as const, text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }] };
}

function fail(err: unknown) {
  return { isError: true, content: [{ type: "text" as const, text: err instanceof Error ? err.message : String(err) }] };
}

const DATE_RANGES = [
  "TODAY",
  "YESTERDAY",
  "LAST_7_DAYS",
  "LAST_14_DAYS",
  "LAST_30_DAYS",
  "THIS_MONTH",
  "LAST_MONTH",
  "THIS_WEEK_MON_TODAY",
  "LAST_WEEK_MON_SUN",
  "LAST_BUSINESS_WEEK",
] as const;

const METRICS = "metrics.impressions, metrics.clicks, metrics.cost_micros, metrics.conversions, metrics.conversions_value";

const REPORTS: Record<string, { select: string; from: string; where?: string }> = {
  account: { select: `customer.id, customer.descriptive_name, ${METRICS}`, from: "customer" },
  campaign: {
    select: `campaign.id, campaign.name, campaign.status, campaign.advertising_channel_type, campaign.bidding_strategy_type, ${METRICS}, metrics.search_impression_share, metrics.search_budget_lost_impression_share`,
    from: "campaign",
    where: "campaign.status != 'REMOVED'",
  },
  ad_group: {
    select: `campaign.name, ad_group.id, ad_group.name, ad_group.status, ad_group.cpc_bid_micros, ${METRICS}`,
    from: "ad_group",
    where: "ad_group.status != 'REMOVED'",
  },
  keyword: {
    select: `campaign.name, ad_group.id, ad_group.name, ad_group_criterion.criterion_id, ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type, ad_group_criterion.status, ad_group_criterion.quality_info.quality_score, ${METRICS}`,
    from: "keyword_view",
    where: "ad_group_criterion.status != 'REMOVED'",
  },
  search_term: {
    select: `campaign.name, ad_group.name, search_term_view.search_term, search_term_view.status, ${METRICS}`,
    from: "search_term_view",
  },
  product: {
    select: `campaign.name, segments.product_item_id, segments.product_title, segments.product_brand, segments.product_custom_attribute0, ${METRICS}`,
    from: "shopping_performance_view",
  },
  asset_group: {
    select: `campaign.name, asset_group.id, asset_group.name, asset_group.status, ${METRICS}`,
    from: "asset_group",
    where: "asset_group.status != 'REMOVED'",
  },
};

const ymd = (s: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new Error(`Dates must be YYYY-MM-DD, got "${s}"`);
  return s;
};

const idList = (ids: string[]) => {
  const clean = ids.map(cleanId).filter(Boolean);
  if (!clean.length) throw new Error("No valid numeric IDs given.");
  return clean.join(", ");
};

const rn = (acct: Account, kind: string, ...ids: (string | number)[]) => `customers/${acct.id}/${kind}/${ids.map(cleanId).join("~")}`;

export function buildServer(client: GoogleAdsClient, gov: Governors) {
  const server = new McpServer(
    { name: "google-ads", version: "1.0.0" },
    {
      instructions:
        "Google Ads for Benton Lane brands and clients. Start with list_accounts. Use run_report for standard readouts and search for any GAQL query " +
        "(field_metadata shows which fields exist). Money is in the account's currency, already converted from micros; roas = conversion value / cost. " +
        "Before any change, call the tool without confirm: it returns a before/after preview that Google has dry-run plus a one-line confirm question. Show the preview, ask the confirm line, and call again with confirm: true once the user says yes. " +
        `Daily budgets can't be set above ${gov.maxDailyBudget}` +
        (gov.maxChangePct > 0 ? `, and a budget can't rise (or a target ROAS fall) more than ${gov.maxChangePct}% in one change` : "") +
        ". If that blocks a change, tell the user rather than working around it." +
        (gov.writesEnabled ? "" : " Write tools are switched off on this connector (read-only)."),
    },
  );

  const requireWrites = () => {
    if (!gov.writesEnabled) throw new Error("Changes are switched off on this connector (WRITES_ENABLED=false). It is read-only.");
  };

  /**
   * Without confirm: Google dry-runs the change (validateOnly) and the tool returns the
   * full before/after preview plus a one-line confirmation question. With confirm: the real call.
   */
  async function previewOrRun(acct: Account, action: string, plan: unknown, lines: string[], operations: any[], confirm: boolean) {
    requireWrites();
    const where = `${acct.name} (${acct.id})`;
    if (!confirm) {
      let validation: unknown = "passed";
      try {
        await client.call(
          `customers/${acct.id}/googleAds:mutate`,
          { mutateOperations: operations, validateOnly: true },
          { loginCustomerId: acct.loginCustomerId },
        );
      } catch (e) {
        validation = { failed: e instanceof Error ? e.message : String(e) };
      }
      const ok = validation === "passed";
      return text({
        preview: true,
        action: `${action} in ${where}`,
        google_dry_run: validation,
        changes: plan,
        ...(ok && { confirm: `${action} in ${acct.name}: ${lines.join("; ")}. Go ahead?` }),
        next_step: ok
          ? "Nothing has changed yet. Show the user the preview, then ask the confirm line word for word. When they say yes, call the same tool again with confirm: true."
          : "Google rejected the dry run, so this would fail. Fix the problem before asking the user to confirm.",
      });
    }
    const res = await client.call(
      `customers/${acct.id}/googleAds:mutate`,
      { mutateOperations: operations, responseContentType: "RESOURCE_NAME_ONLY" },
      { loginCustomerId: acct.loginCustomerId },
    );
    return text({ done: true, action: `${action} in ${where}`, changes: lines, results: res?.mutateOperationResponses ?? res });
  }

  const reads = { readOnlyHint: true } as const;

  // ---------- Reads ----------

  server.registerTool(
    "list_accounts",
    {
      title: "List Google Ads accounts",
      description: "Every Google Ads account this login can reach (directly or through a manager account), with ID, status, currency and the manager it sits under.",
      inputSchema: z.object({
        include_inactive: z.boolean().default(false).describe("Include cancelled, suspended and closed accounts"),
        include_managers: z.boolean().default(false).describe("Include manager (MCC) accounts themselves"),
      }),
      annotations: reads,
    },
    async ({ include_inactive, include_managers }) => {
      try {
        const { accounts, skipped } = await client.listAccounts();
        const list = accounts
          .filter((a) => include_managers || !a.manager)
          .filter((a) => include_inactive || a.status === "ENABLED")
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((a) => ({ id: a.id.replace(/(\d{3})(\d{3})(\d{4})/, "$1-$2-$3"), name: a.name, status: a.status, currency: a.currency, time_zone: a.timeZone, manager: a.manager || undefined, via_manager: a.managerName }));
        return text({ accounts: list, ...(skipped.length && { skipped }) });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "list_campaigns",
    {
      title: "List campaigns",
      description: "Campaigns in an account with status, type, daily budget (and whether it's shared), bid strategy and tROAS/tCPA targets. Removed campaigns are left out.",
      inputSchema: z.object({ account_id: accountField, enabled_only: z.boolean().default(false) }),
      annotations: reads,
    },
    async ({ account_id, enabled_only }) => {
      try {
        const acct = await client.resolveAccount(account_id);
        const q =
          "SELECT campaign.id, campaign.name, campaign.status, campaign.advertising_channel_type, campaign.bidding_strategy_type, campaign.bidding_strategy, " +
          "campaign.maximize_conversion_value.target_roas, campaign.target_roas.target_roas, campaign.maximize_conversions.target_cpa_micros, campaign.target_cpa.target_cpa_micros, " +
          "campaign_budget.amount_micros, campaign_budget.explicitly_shared, campaign_budget.name FROM campaign " +
          `WHERE campaign.status ${enabled_only ? "= 'ENABLED'" : "!= 'REMOVED'"} ORDER BY campaign.name`;
        const { rows } = await client.gaql(acct, q);
        return text(rows.map(slimCampaign));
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
        "Performance by account, campaign, ad_group, keyword, search_term, product (Shopping/PMax products) or asset_group (PMax). " +
        "Use date_range, or start_date and end_date. Sorted by cost, highest first. Cost and value are in account currency; roas and cpa are added.",
      inputSchema: z.object({
        account_id: accountField,
        report: z.enum(["account", "campaign", "ad_group", "keyword", "search_term", "product", "asset_group"]).default("campaign"),
        date_range: z.enum(DATE_RANGES).optional(),
        start_date: z.string().optional().describe("YYYY-MM-DD"),
        end_date: z.string().optional().describe("YYYY-MM-DD"),
        daily: z.boolean().default(false).describe("One row per day (adds segments.date)"),
        campaign_ids: z.array(z.string()).optional().describe("Limit to these campaigns"),
        max_rows: z.number().int().min(1).max(5000).default(200),
      }),
      annotations: reads,
    },
    async (args) => {
      try {
        const acct = await client.resolveAccount(args.account_id);
        const preset = REPORTS[args.report];
        let during: string;
        if (args.start_date && args.end_date) during = `segments.date BETWEEN '${ymd(args.start_date)}' AND '${ymd(args.end_date)}'`;
        else if (args.date_range) during = `segments.date DURING ${args.date_range}`;
        else throw new Error("Pass date_range, or both start_date and end_date.");
        const where = [during, preset.where];
        if (args.campaign_ids?.length) where.push(`campaign.id IN (${idList(args.campaign_ids)})`);
        const select = args.daily ? `segments.date, ${preset.select}` : preset.select;
        const order = args.daily ? "segments.date DESC, metrics.cost_micros DESC" : "metrics.cost_micros DESC";
        const q = `SELECT ${select} FROM ${preset.from} WHERE ${where.filter(Boolean).join(" AND ")} ORDER BY ${order} LIMIT ${args.max_rows}`;
        const { rows } = await client.gaql(acct, q, args.max_rows);
        const out = rows.map((r) => tidy(flatten(r)));
        return text({ account: acct.name, currency: acct.currency, report: args.report, rows_returned: out.length, totals: totals(out), rows: out });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "search",
    {
      title: "GAQL query",
      description:
        "Run any Google Ads Query Language (GAQL) query against one account, e.g. " +
        "\"SELECT campaign.name, metrics.cost_micros FROM campaign WHERE segments.date DURING LAST_7_DAYS\". " +
        "Field names are snake_case. Use field_metadata to check fields. Results are flattened; *_micros fields are converted to currency unless raw is true.",
      inputSchema: z.object({
        account_id: accountField,
        query: z.string().min(10),
        max_rows: z.number().int().min(1).max(10000).default(500),
        raw: z.boolean().default(false).describe("Return Google's JSON rows untouched"),
      }),
      annotations: reads,
    },
    async ({ account_id, query, max_rows, raw }) => {
      try {
        const acct = await client.resolveAccount(account_id);
        const { rows, truncated } = await client.gaql(acct, query, max_rows);
        return text({ account: acct.name, currency: acct.currency, rows_returned: rows.length, truncated, rows: raw ? rows : rows.map((r) => tidy(flatten(r))) });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "field_metadata",
    {
      title: "Look up GAQL fields",
      description:
        "List Google Ads fields matching a pattern, with whether each is selectable/filterable, its type and enum values. " +
        "Pattern uses % as a wildcard, e.g. 'campaign.%', 'metrics.%impression%', or an exact name like 'segments.date'.",
      inputSchema: z.object({ pattern: z.string().regex(/^[a-z0-9_.%]+$/, "letters, digits, _, . and % only") }),
      annotations: reads,
    },
    async ({ pattern }) => {
      try {
        const op = pattern.includes("%") ? "LIKE" : "=";
        const res = await client.call("googleAdsFields:search", {
          query: `SELECT name, category, data_type, selectable, filterable, sortable, is_repeated, enum_values WHERE name ${op} '${pattern}'`,
        });
        return text((res.results ?? []).slice(0, 300));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "list_negative_keywords",
    {
      title: "List negative keywords",
      description: "Negative keywords on a campaign, an ad group, or a shared negative keyword list. Leave entity_id empty with level shared_list to see every list.",
      inputSchema: z.object({
        account_id: accountField,
        level: z.enum(["campaign", "ad_group", "shared_list"]),
        entity_id: z.string().optional().describe("Campaign ID, ad group ID or shared list ID"),
      }),
      annotations: reads,
    },
    async ({ account_id, level, entity_id }) => {
      try {
        const acct = await client.resolveAccount(account_id);
        let q: string;
        if (level === "campaign") {
          if (!entity_id) throw new Error("Pass entity_id (the campaign ID).");
          q = `SELECT campaign.name, campaign_criterion.criterion_id, campaign_criterion.keyword.text, campaign_criterion.keyword.match_type FROM campaign_criterion WHERE campaign.id = ${cleanId(entity_id)} AND campaign_criterion.negative = TRUE AND campaign_criterion.type = 'KEYWORD'`;
        } else if (level === "ad_group") {
          if (!entity_id) throw new Error("Pass entity_id (the ad group ID).");
          q = `SELECT ad_group.name, ad_group_criterion.criterion_id, ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type FROM ad_group_criterion WHERE ad_group.id = ${cleanId(entity_id)} AND ad_group_criterion.negative = TRUE AND ad_group_criterion.type = 'KEYWORD'`;
        } else if (!entity_id) {
          q = "SELECT shared_set.id, shared_set.name, shared_set.member_count, shared_set.reference_count FROM shared_set WHERE shared_set.type = 'NEGATIVE_KEYWORDS' AND shared_set.status = 'ENABLED'";
        } else {
          q = `SELECT shared_set.name, shared_criterion.criterion_id, shared_criterion.keyword.text, shared_criterion.keyword.match_type FROM shared_criterion WHERE shared_set.id = ${cleanId(entity_id)}`;
        }
        const { rows } = await client.gaql(acct, q, 10000);
        return text(rows.map((r) => tidy(flatten(r))));
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ---------- Writes (preview + one-line confirmation first, then confirm: true) ----------

  server.registerTool(
    "update_campaigns",
    {
      title: "Update campaigns",
      description:
        "Pause/enable campaigns, change daily budgets, change target ROAS, or rename. target_roas is a ratio: 4 means 400%. " +
        "Campaigns on a shared budget or a portfolio bid strategy are refused (change those in Google Ads). Previews first.",
      inputSchema: z.object({
        account_id: accountField,
        changes: z
          .array(
            z.object({
              campaign_id: z.string(),
              status: z.enum(["ENABLED", "PAUSED"]).optional(),
              daily_budget: z.number().positive().optional().describe("Account currency, e.g. 150 for $150/day"),
              target_roas: z.number().positive().optional().describe("Ratio, 4 = 400%"),
              name: z.string().min(1).optional(),
            }),
          )
          .min(1)
          .max(50),
        confirm: confirmField,
      }),
      annotations: { destructiveHint: false, idempotentHint: true },
    },
    async ({ account_id, changes, confirm }) => {
      try {
        requireWrites();
        const acct = await client.resolveAccount(account_id);
        const { rows } = await client.gaql(
          acct,
          "SELECT campaign.id, campaign.name, campaign.status, campaign.bidding_strategy_type, campaign.bidding_strategy, " +
            "campaign.maximize_conversion_value.target_roas, campaign.target_roas.target_roas, campaign_budget.resource_name, " +
            "campaign_budget.amount_micros, campaign_budget.explicitly_shared " +
            `FROM campaign WHERE campaign.id IN (${idList(changes.map((c) => c.campaign_id))})`,
        );
        const byId = new Map(rows.map((r) => [cleanId(r.campaign.id), r]));
        const plan: any[] = [];
        const ops: any[] = [];
        for (const ch of changes) {
          const r = byId.get(cleanId(ch.campaign_id));
          if (!r) throw new Error(`Campaign ${ch.campaign_id} wasn't found in ${acct.name}.`);
          const c = r.campaign;
          const budget = r.campaignBudget ?? {};
          const curBudget = budget.amountMicros !== undefined ? round(Number(budget.amountMicros) / 1e6, 2) : null;
          const troasField = c.biddingStrategyType === "MAXIMIZE_CONVERSION_VALUE" ? "maximizeConversionValue" : c.biddingStrategyType === "TARGET_ROAS" ? "targetRoas" : null;
          const curTroas = troasField === "maximizeConversionValue" ? c.maximizeConversionValue?.targetRoas ?? null : troasField === "targetRoas" ? c.targetRoas?.targetRoas ?? null : null;

          const campaignUpdate: Record<string, unknown> = { resourceName: rn(acct, "campaigns", c.id) };
          const mask: string[] = [];
          if (ch.status) {
            campaignUpdate.status = ch.status;
            mask.push("status");
          }
          if (ch.name) {
            campaignUpdate.name = ch.name;
            mask.push("name");
          }
          if (ch.target_roas !== undefined) {
            if (c.biddingStrategy) throw new Error(`"${c.name}" uses a portfolio bid strategy; change its target in Google Ads.`);
            if (!troasField) throw new Error(`"${c.name}" bids with ${c.biddingStrategyType}, which has no target ROAS.`);
            if (gov.maxChangePct > 0 && curTroas && ch.target_roas < curTroas * (1 - gov.maxChangePct / 100)) {
              throw new Error(
                `Blocked by governor: "${c.name}" target ROAS ${pct(curTroas)} → ${pct(ch.target_roas)} is a cut of more than ${gov.maxChangePct}% in one change. ` +
                  `The lowest allowed now is ${pct(curTroas * (1 - gov.maxChangePct / 100))}.`,
              );
            }
            campaignUpdate[troasField] = { targetRoas: ch.target_roas };
            mask.push(`${troasField}.targetRoas`);
          }
          if (mask.length) ops.push({ campaignOperation: { update: campaignUpdate, updateMask: mask.join(",") } });

          if (ch.daily_budget !== undefined) {
            if (budget.explicitlyShared) throw new Error(`"${c.name}" uses shared budget "${budget.resourceName}"; change that budget in Google Ads.`);
            if (ch.daily_budget > gov.maxDailyBudget) throw new Error(`Blocked by governor: ${ch.daily_budget}/day for "${c.name}" is over the ${gov.maxDailyBudget}/day ceiling.`);
            if (gov.maxChangePct > 0 && curBudget && ch.daily_budget > curBudget * (1 + gov.maxChangePct / 100)) {
              throw new Error(
                `Blocked by governor: "${c.name}" budget ${curBudget} → ${ch.daily_budget}/day is a raise of more than ${gov.maxChangePct}% in one change. ` +
                  `The most allowed now is ${round(curBudget * (1 + gov.maxChangePct / 100), 2)}/day.`,
              );
            }
            ops.push({ campaignBudgetOperation: { update: { resourceName: budget.resourceName, amountMicros: toMicros(ch.daily_budget) }, updateMask: "amountMicros" } });
          }
          plan.push({
            campaign_id: cleanId(c.id),
            name: c.name,
            before: { status: c.status, daily_budget: curBudget, target_roas: curTroas, name: c.name },
            after: {
              status: ch.status ?? c.status,
              daily_budget: ch.daily_budget ?? curBudget,
              target_roas: ch.target_roas ?? curTroas,
              name: ch.name ?? c.name,
            },
          });
        }
        if (!ops.length) throw new Error("No changes given.");
        return await previewOrRun(acct, `Update ${plan.length} campaign(s)`, plan, plan.map(changeLine), ops, confirm);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "update_ad_groups",
    {
      title: "Update ad groups",
      description: "Pause/enable ad groups, change default max CPC bids, or rename. Previews first.",
      inputSchema: z.object({
        account_id: accountField,
        changes: z
          .array(
            z.object({
              ad_group_id: z.string(),
              status: z.enum(["ENABLED", "PAUSED"]).optional(),
              cpc_bid: z.number().positive().optional(),
              name: z.string().min(1).optional(),
            }),
          )
          .min(1)
          .max(200),
        confirm: confirmField,
      }),
      annotations: { destructiveHint: false, idempotentHint: true },
    },
    async ({ account_id, changes, confirm }) => {
      try {
        requireWrites();
        const acct = await client.resolveAccount(account_id);
        const { rows } = await client.gaql(
          acct,
          `SELECT ad_group.id, ad_group.name, ad_group.status, ad_group.cpc_bid_micros, campaign.name FROM ad_group WHERE ad_group.id IN (${idList(changes.map((c) => c.ad_group_id))})`,
        );
        const byId = new Map(rows.map((r) => [cleanId(r.adGroup.id), r]));
        const plan: any[] = [];
        const ops: any[] = [];
        for (const ch of changes) {
          const r = byId.get(cleanId(ch.ad_group_id));
          if (!r) throw new Error(`Ad group ${ch.ad_group_id} wasn't found in ${acct.name}.`);
          const g = r.adGroup;
          const curBid = g.cpcBidMicros !== undefined ? round(Number(g.cpcBidMicros) / 1e6, 2) : null;
          const update: Record<string, unknown> = { resourceName: rn(acct, "adGroups", g.id) };
          const mask: string[] = [];
          if (ch.status) (update.status = ch.status), mask.push("status");
          if (ch.name) (update.name = ch.name), mask.push("name");
          if (ch.cpc_bid !== undefined) (update.cpcBidMicros = toMicros(ch.cpc_bid)), mask.push("cpcBidMicros");
          if (!mask.length) continue;
          ops.push({ adGroupOperation: { update, updateMask: mask.join(",") } });
          plan.push({
            ad_group_id: cleanId(g.id),
            campaign: r.campaign?.name,
            name: g.name,
            before: { status: g.status, cpc_bid: curBid, name: g.name },
            after: { status: ch.status ?? g.status, cpc_bid: ch.cpc_bid ?? curBid, name: ch.name ?? g.name },
          });
        }
        if (!ops.length) throw new Error("No changes given.");
        return await previewOrRun(acct, `Update ${plan.length} ad group(s)`, plan, plan.map(changeLine), ops, confirm);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "update_keywords",
    {
      title: "Update keywords",
      description: "Pause/enable keywords or change their max CPC bids. Keyword IDs are criterion IDs from run_report (keyword) or search. Previews first.",
      inputSchema: z.object({
        account_id: accountField,
        changes: z
          .array(
            z.object({
              ad_group_id: z.string(),
              keyword_id: z.string().describe("ad_group_criterion.criterion_id"),
              status: z.enum(["ENABLED", "PAUSED"]).optional(),
              cpc_bid: z.number().positive().optional(),
            }),
          )
          .min(1)
          .max(1000),
        confirm: confirmField,
      }),
      annotations: { destructiveHint: false, idempotentHint: true },
    },
    async ({ account_id, changes, confirm }) => {
      try {
        requireWrites();
        const acct = await client.resolveAccount(account_id);
        const names = changes.map((c) => `'${rn(acct, "adGroupCriteria", c.ad_group_id, c.keyword_id)}'`);
        const { rows } = await client.gaql(
          acct,
          `SELECT ad_group_criterion.resource_name, ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type, ad_group_criterion.status, ad_group_criterion.cpc_bid_micros FROM ad_group_criterion WHERE ad_group_criterion.resource_name IN (${names.join(", ")})`,
        );
        const byName = new Map(rows.map((r) => [r.adGroupCriterion.resourceName, r.adGroupCriterion]));
        const plan: any[] = [];
        const ops: any[] = [];
        for (const ch of changes) {
          const name = rn(acct, "adGroupCriteria", ch.ad_group_id, ch.keyword_id);
          const k = byName.get(name);
          if (!k) throw new Error(`Keyword ${ch.keyword_id} wasn't found in ad group ${ch.ad_group_id}.`);
          const curBid = k.cpcBidMicros !== undefined ? round(Number(k.cpcBidMicros) / 1e6, 2) : null;
          const update: Record<string, unknown> = { resourceName: name };
          const mask: string[] = [];
          if (ch.status) (update.status = ch.status), mask.push("status");
          if (ch.cpc_bid !== undefined) (update.cpcBidMicros = toMicros(ch.cpc_bid)), mask.push("cpcBidMicros");
          if (!mask.length) continue;
          ops.push({ adGroupCriterionOperation: { update, updateMask: mask.join(",") } });
          plan.push({
            name: `${k.keyword?.text} [${k.keyword?.matchType}]`,
            before: { status: k.status, cpc_bid: curBid },
            after: { status: ch.status ?? k.status, cpc_bid: ch.cpc_bid ?? curBid },
          });
        }
        if (!ops.length) throw new Error("No changes given.");
        return await previewOrRun(acct, `Update ${plan.length} keyword(s)`, plan, plan.map(changeLine), ops, confirm);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "add_keywords",
    {
      title: "Add keywords",
      description: "Add keywords to an ad group. Leave cpc_bid empty to use the ad group's default bid. Previews first.",
      inputSchema: z.object({
        account_id: accountField,
        ad_group_id: z.string(),
        keywords: z
          .array(
            z.object({
              text: z.string().min(1).max(80),
              match_type: z.enum(["EXACT", "PHRASE", "BROAD"]),
              cpc_bid: z.number().positive().optional(),
              status: z.enum(["ENABLED", "PAUSED"]).default("ENABLED"),
            }),
          )
          .min(1)
          .max(1000),
        confirm: confirmField,
      }),
    },
    async ({ account_id, ad_group_id, keywords, confirm }) => {
      try {
        requireWrites();
        const acct = await client.resolveAccount(account_id);
        const adGroup = rn(acct, "adGroups", ad_group_id);
        const ops = keywords.map((k) => ({
          adGroupCriterionOperation: {
            create: {
              adGroup,
              status: k.status,
              keyword: { text: k.text, matchType: k.match_type },
              ...(k.cpc_bid !== undefined && { cpcBidMicros: toMicros(k.cpc_bid) }),
            },
          },
        }));
        const lines = keywords.map((k) => `${k.text} [${k.match_type}]${k.cpc_bid !== undefined ? ` at ${k.cpc_bid}` : ""}${k.status === "PAUSED" ? " (paused)" : ""}`);
        return await previewOrRun(acct, `Add ${keywords.length} keyword(s) to ad group ${cleanId(ad_group_id)}`, keywords, lines, ops, confirm);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "add_negative_keywords",
    {
      title: "Add negative keywords",
      description: "Add negative keywords to a campaign, an ad group, or a shared negative keyword list. Previews first.",
      inputSchema: z.object({
        account_id: accountField,
        level: z.enum(["campaign", "ad_group", "shared_list"]),
        entity_id: z.string().describe("Campaign ID, ad group ID or shared list ID"),
        keywords: z
          .array(z.object({ text: z.string().min(1).max(80), match_type: z.enum(["EXACT", "PHRASE", "BROAD"]) }))
          .min(1)
          .max(1000),
        confirm: confirmField,
      }),
    },
    async ({ account_id, level, entity_id, keywords, confirm }) => {
      try {
        requireWrites();
        const acct = await client.resolveAccount(account_id);
        const ops = keywords.map((k) => {
          const keyword = { text: k.text, matchType: k.match_type };
          if (level === "campaign") return { campaignCriterionOperation: { create: { campaign: rn(acct, "campaigns", entity_id), negative: true, keyword } } };
          if (level === "ad_group") return { adGroupCriterionOperation: { create: { adGroup: rn(acct, "adGroups", entity_id), negative: true, keyword } } };
          return { sharedCriterionOperation: { create: { sharedSet: rn(acct, "sharedSets", entity_id), keyword } } };
        });
        return await previewOrRun(acct, `Add ${keywords.length} negative(s) to ${level} ${cleanId(entity_id)}`, keywords, keywords.map((k) => `-${k.text} [${k.match_type}]`), ops, confirm);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "remove_negative_keywords",
    {
      title: "Remove negative keywords",
      description: "Remove negative keywords (criterion IDs from list_negative_keywords) from a campaign, ad group or shared list. Previews first.",
      inputSchema: z.object({
        account_id: accountField,
        level: z.enum(["campaign", "ad_group", "shared_list"]),
        entity_id: z.string(),
        criterion_ids: z.array(z.string()).min(1).max(1000),
        confirm: confirmField,
      }),
      annotations: { destructiveHint: true },
    },
    async ({ account_id, level, entity_id, criterion_ids, confirm }) => {
      try {
        requireWrites();
        const acct = await client.resolveAccount(account_id);
        const kind = level === "campaign" ? "campaignCriteria" : level === "ad_group" ? "adGroupCriteria" : "sharedCriteria";
        const opName = level === "campaign" ? "campaignCriterionOperation" : level === "ad_group" ? "adGroupCriterionOperation" : "sharedCriterionOperation";
        const ops = criterion_ids.map((id) => ({ [opName]: { remove: rn(acct, kind, entity_id, id) } }));
        return await previewOrRun(acct, `Remove ${criterion_ids.length} negative(s) from ${level} ${cleanId(entity_id)}`, criterion_ids, criterion_ids.map((id) => `criterion ${cleanId(id)}`), ops, confirm);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "mutate",
    {
      title: "Raw Google Ads change",
      description:
        "Any change the other tools don't cover (ads, assets, sitelinks, audiences, labels, new campaigns...). Pass Google Ads API mutateOperations " +
        "exactly as GoogleAdsService.Mutate takes them (camelCase JSON), e.g. [{\"adGroupAdOperation\":{\"update\":{...},\"updateMask\":\"status\"}}]. " +
        "Budget and bid-target changes go through update_campaigns instead. New campaigns are always created paused. Previews first.",
      inputSchema: z.object({
        account_id: accountField,
        operations: z.array(z.record(z.string(), z.unknown())).min(1).max(1000),
        summary: z.string().describe("One line saying what this does, used in the preview and the confirm question"),
        confirm: confirmField,
      }),
    },
    async ({ account_id, operations, summary, confirm }) => {
      try {
        requireWrites();
        const acct = await client.resolveAccount(account_id);
        const notes: string[] = [];
        const ops = operations.map((op: any, i) => {
          if (op.campaignBudgetOperation) throw new Error(`Operation ${i}: budget changes go through update_campaigns, where the budget ceiling applies.`);
          if (op.biddingStrategyOperation?.update) throw new Error(`Operation ${i}: portfolio bid strategy changes aren't allowed here; make them in Google Ads.`);
          const camp = op.campaignOperation;
          if (camp?.update) {
            const mask = String(camp.updateMask ?? "");
            if (/budget|target_?roas|targetRoas|target_?cpa|targetCpa|maximize|bidding/i.test(mask)) {
              throw new Error(`Operation ${i}: budget and bid-target fields go through update_campaigns.`);
            }
          }
          if (camp?.create) {
            if (camp.create.status !== "PAUSED") notes.push(`Operation ${i}: new campaign set to PAUSED.`);
            return { ...op, campaignOperation: { ...camp, create: { ...camp.create, status: "PAUSED" } } };
          }
          return op;
        });
        return await previewOrRun(acct, summary, { operations: ops, notes }, notes.length ? notes : [`${ops.length} operation(s)`], ops, confirm);
      } catch (e) {
        return fail(e);
      }
    },
  );

  return server;
}

const pct = (r: number) => `${Math.round(r * 100)}%`;

const LABELS: Record<string, (v: any) => string> = {
  daily_budget: (v) => (v === null || v === undefined ? "none" : `${v}/day`),
  target_roas: (v) => (v === null || v === undefined ? "none" : pct(v)),
  cpc_bid: (v) => (v === null || v === undefined ? "default" : String(v)),
};

/** "PP | PMax: daily budget 200/day → 300/day, target roas 400% → 300%" */
function changeLine(p: { name?: string; before: Record<string, any>; after: Record<string, any> }) {
  const diffs = Object.keys(p.after)
    .filter((k) => p.after[k] !== p.before[k])
    .map((k) => {
      const f = LABELS[k] ?? ((v: any) => String(v));
      return `${k.replace(/_/g, " ")} ${f(p.before[k])} → ${f(p.after[k])}`;
    });
  return `${p.name}: ${diffs.join(", ") || "no change"}`;
}

function slimCampaign(r: any) {
  const c = r.campaign ?? {};
  const b = r.campaignBudget ?? {};
  const micros = (v: any) => (v === undefined || v === null ? null : round(Number(v) / 1e6, 2));
  return {
    id: cleanId(c.id),
    name: c.name,
    status: c.status,
    type: c.advertisingChannelType,
    daily_budget: micros(b.amountMicros),
    shared_budget: b.explicitlyShared ? b.name : undefined,
    bid_strategy: c.biddingStrategyType,
    portfolio_strategy: c.biddingStrategy || undefined,
    target_roas: c.maximizeConversionValue?.targetRoas ?? c.targetRoas?.targetRoas ?? null,
    target_cpa: micros(c.maximizeConversions?.targetCpaMicros ?? c.targetCpa?.targetCpaMicros),
  };
}

function totals(rows: Record<string, unknown>[]) {
  const sum = (k: string) => round(rows.reduce((s, r) => s + (Number(r[k]) || 0), 0), 2);
  if (!rows.length || !("metrics.cost" in rows[0])) return undefined;
  const cost = sum("metrics.cost");
  const value = sum("metrics.conversions_value");
  const conv = sum("metrics.conversions");
  return {
    note: "Totals of the rows returned (not the whole account if rows were capped).",
    impressions: sum("metrics.impressions"),
    clicks: sum("metrics.clicks"),
    cost,
    conversions: conv,
    conversions_value: value,
    roas: cost > 0 ? round(value / cost, 2) : null,
    cpa: conv > 0 ? round(cost / conv, 2) : null,
  };
}
