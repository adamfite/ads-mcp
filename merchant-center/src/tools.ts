import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { MerchantClient, MerchantApiError, type Account, cleanId, flattenRow, price, productKey, toPrice } from "./gmc";

export interface Governors {
  writesEnabled: boolean;
  maxItemsPerChange: number;
}

export function governorsFrom(env: { WRITES_ENABLED?: string; MAX_ITEMS_PER_CHANGE?: string }): Governors {
  return {
    writesEnabled: (env.WRITES_ENABLED ?? "true").toLowerCase() !== "false",
    maxItemsPerChange: Math.min(Number(env.MAX_ITEMS_PER_CHANGE || 50), 200),
  };
}

const confirmField = z
  .boolean()
  .default(false)
  .describe("Leave false first: nothing changes; you get a before/after preview and a one-line confirmation to ask the user. Set true only after they say yes.");

const accountField = z.string().describe("Merchant Center account ID, or the account name (or a unique part of it) from list_accounts");
const languageField = z.string().default("en").describe("Content language of the product (2 letters). Almost always en.");
const feedLabelField = z.string().default("US").describe("Feed label of the product, usually the country (US).");

const DATE_RANGES = ["TODAY", "YESTERDAY", "LAST_7_DAYS", "LAST_14_DAYS", "LAST_30_DAYS", "LAST_90_DAYS", "THIS_MONTH", "LAST_MONTH", "THIS_WEEK_MON_TODAY", "LAST_WEEK_MON_SUN"] as const;

function text(data: unknown) {
  return { content: [{ type: "text" as const, text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }] };
}

function fail(err: unknown) {
  return { isError: true, content: [{ type: "text" as const, text: err instanceof Error ? err.message : String(err) }] };
}

/** Quote a value for MCQL. */
const q = (v: string) => `'${v.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
const reEscape = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const ymd = (s: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new Error(`Dates must be YYYY-MM-DD, got "${s}"`);
  return s;
};
function dateWhere(field: string, a: { date_range?: string; start_date?: string; end_date?: string }) {
  if (a.start_date || a.end_date) {
    if (!a.start_date || !a.end_date) throw new Error("Give both start_date and end_date, or a date_range.");
    return `${field} BETWEEN ${q(ymd(a.start_date))} AND ${q(ymd(a.end_date))}`;
  }
  return `${field} DURING ${a.date_range ?? "LAST_30_DAYS"}`;
}

const dataSourceName = (acct: Account, id: string) => `accounts/${acct.id}/dataSources/${cleanId(id)}`;

/** Compact view of a processed product: what Google actually uses after all data sources merge. */
function slimProduct(p: any) {
  const a = p.productAttributes ?? {};
  const st = p.productStatus ?? {};
  return {
    offer_id: p.offerId,
    feed_label: p.feedLabel,
    language: p.contentLanguage,
    title: a.title,
    price: price(a.price),
    sale_price: price(a.salePrice),
    sale_price_effective: a.salePriceEffectiveDate ? `${a.salePriceEffectiveDate.startTime ?? "…"} → ${a.salePriceEffectiveDate.endTime ?? "…"}` : undefined,
    availability: a.availability,
    brand: a.brand,
    link: a.link,
    product_types: a.productTypes,
    google_product_category: a.googleProductCategory,
    custom_labels: pickDefined({ 0: a.customLabel0, 1: a.customLabel1, 2: a.customLabel2, 3: a.customLabel3, 4: a.customLabel4 }),
    excluded_destinations: a.excludedDestinations,
    item_group_id: a.itemGroupId,
    gtins: a.gtins,
    primary_data_source: p.dataSource,
    archived: p.archived || undefined,
    destinations: (st.destinationStatuses ?? []).map((d: any) => ({
      where: d.reportingContext,
      approved: d.approvedCountries,
      pending: d.pendingCountries,
      disapproved: d.disapprovedCountries,
    })),
    issues: (st.itemLevelIssues ?? []).map((i: any) => ({
      code: i.code,
      severity: i.severity,
      attribute: i.attribute,
      where: i.reportingContext,
      description: i.description,
      detail: i.detail,
      countries: i.applicableCountries,
      help: i.documentation,
    })),
    last_update: st.lastUpdateDate,
    expires: st.googleExpirationDate,
  };
}

function pickDefined<T extends Record<string, unknown>>(o: T) {
  const out = Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== ""));
  return Object.keys(out).length ? out : undefined;
}

function slimDataSource(d: any) {
  const kind = d.primaryProductDataSource
    ? "primary"
    : d.supplementalProductDataSource
      ? "supplemental"
      : d.localInventoryDataSource
        ? "local_inventory"
        : d.regionalInventoryDataSource
          ? "regional_inventory"
          : d.promotionDataSource
            ? "promotions"
            : d.productReviewDataSource
              ? "product_reviews"
              : d.merchantReviewDataSource
                ? "merchant_reviews"
                : "other";
  const t = d.primaryProductDataSource ?? d.supplementalProductDataSource ?? {};
  const fi = d.fileInput;
  return {
    id: String(d.dataSourceId ?? cleanId(String(d.name).split("/").pop() ?? "")),
    name: d.displayName,
    kind,
    input: d.input, // API, FILE, UI, AUTOFEED
    feed_label: t.feedLabel,
    language: t.contentLanguage,
    countries: t.countries,
    file: fi
      ? pickDefined({
          type: fi.fileInputType,
          file_name: fi.fileName,
          fetch_url: fi.fetchSettings?.fetchUri,
          schedule: fi.fetchSettings
            ? [fi.fetchSettings.frequency, fi.fetchSettings.dayOfWeek, fi.fetchSettings.timeOfDay ? `${fi.fetchSettings.timeOfDay.hours ?? 0}:${String(fi.fetchSettings.timeOfDay.minutes ?? 0).padStart(2, "0")}` : undefined, fi.fetchSettings.timeZone]
                .filter(Boolean)
                .join(" ")
            : undefined,
          fetch_enabled: fi.fetchSettings?.enabled,
        })
      : undefined,
    default_rule: d.primaryProductDataSource?.defaultRule?.takeFromDataSources?.map((r: any) => (r.self ? "self" : String(r.supplementalDataSourceName ?? r.primaryDataSourceName ?? "").split("/").pop())),
    destinations: d.primaryProductDataSource?.destinations?.map((x: any) => `${x.destination}:${x.state}`),
    used_by_primaries: d.supplementalProductDataSource?.referencingPrimaryDataSources?.map((r: any) => String(r.primaryDataSourceName ?? "").split("/").pop()),
  };
}

// Attributes Claude can override per product through an API supplemental source.
const overrideAttributes = z.object({
  title: z.string().optional(),
  description: z.string().optional(),
  custom_label_0: z.string().optional(),
  custom_label_1: z.string().optional(),
  custom_label_2: z.string().optional(),
  custom_label_3: z.string().optional(),
  custom_label_4: z.string().optional(),
  product_types: z.array(z.string()).optional().describe("e.g. [\"Wallpaper > Floral > Peel and Stick\"]"),
  google_product_category: z.string().optional(),
  brand: z.string().optional(),
  price: z.number().optional().describe("Regular price in the currency given"),
  sale_price: z.number().optional(),
  sale_start: z.string().optional().describe("Sale start, ISO time e.g. 2026-12-20T00:00:00-06:00"),
  sale_end: z.string().optional().describe("Sale end, ISO time"),
  availability: z.enum(["IN_STOCK", "OUT_OF_STOCK", "PREORDER", "BACKORDER"]).optional(),
  excluded_destinations: z.array(z.string()).optional().describe("e.g. [\"SHOPPING_ADS\", \"DISPLAY_ADS\", \"FREE_LISTINGS\"]"),
  item_group_id: z.string().optional(),
  other: z.record(z.string(), z.unknown()).optional().describe("Any other ProductAttributes field in Merchant API camelCase JSON, e.g. {\"adsLabels\":[\"x\"]}"),
});

type Overrides = z.infer<typeof overrideAttributes>;

/** Turn tool-friendly fields into Merchant API productAttributes + the update mask paths. */
function toProductAttributes(o: Overrides, currency: string) {
  const attrs: Record<string, unknown> = {};
  const map: Record<string, string> = {
    title: "title",
    description: "description",
    custom_label_0: "customLabel0",
    custom_label_1: "customLabel1",
    custom_label_2: "customLabel2",
    custom_label_3: "customLabel3",
    custom_label_4: "customLabel4",
    product_types: "productTypes",
    google_product_category: "googleProductCategory",
    brand: "brand",
    availability: "availability",
    excluded_destinations: "excludedDestinations",
    item_group_id: "itemGroupId",
  };
  for (const [k, apiName] of Object.entries(map)) {
    const v = (o as any)[k];
    if (v !== undefined) attrs[apiName] = v;
  }
  if (o.price !== undefined) attrs.price = toPrice(o.price, currency);
  if (o.sale_price !== undefined) attrs.salePrice = toPrice(o.sale_price, currency);
  if (o.sale_start || o.sale_end) attrs.salePriceEffectiveDate = pickDefined({ startTime: o.sale_start, endTime: o.sale_end });
  for (const [k, v] of Object.entries(o.other ?? {})) attrs[k] = v;
  return attrs;
}

/** Display value of a productAttributes field, for before/after. */
function shown(attrs: any, field: string) {
  const v = attrs?.[field];
  if (v === undefined || v === null || v === "") return "(empty)";
  if (typeof v === "object" && "amountMicros" in v) return price(v);
  if (field === "salePriceEffectiveDate") return `${v.startTime ?? "…"} → ${v.endTime ?? "…"}`;
  if (Array.isArray(v)) return v.join(" | ") || "(empty)";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

/** "customLabel0" -> "productAttributes.customLabel0"; custom attributes keep their own prefix. */
const maskPath = (f: string) => (/^(productAttributes|custom_attribute|customAttribute)/.test(f) ? f : `productAttributes.${f.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase())}`);

const short = (s: string, n = 60) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export function buildServer(client: MerchantClient, gov: Governors) {
  const server = new McpServer(
    { name: "merchant-center", version: "1.0.0" },
    {
      instructions:
        "Google Merchant Center (Merchant API v1) for Benton Lane brands and clients. Start with list_accounts. " +
        "account_health gives approved/disapproved counts and the top product and account issues; find_products searches products by offer ID, title, brand or status; get_product shows one product's final attributes, custom labels and issues. " +
        "performance_report covers Shopping clicks/impressions/conversions by product, brand, category, product type or custom label; pricing_report, best_sellers and competitive_visibility cover Google's market insights; report_search runs any Merchant Center Query Language query. " +
        "Product changes go into an API supplemental data source (create_supplemental_source once per account, then set_product_overrides / clear_product_overrides). They layer on top of the Shopify or file feed without touching it. " +
        "Before any change, call the tool without confirm: it returns a before/after preview plus a one-line confirm question. Show the preview, ask the confirm line, and call again with confirm: true once the user says yes. " +
        `At most ${gov.maxItemsPerChange} products per change.` +
        " If a call says the Cloud project isn't registered with an account, an admin of that account runs register_api_access once." +
        (gov.writesEnabled ? "" : " Write tools are switched off on this connector (read-only)."),
    },
  );

  const requireWrites = () => {
    if (!gov.writesEnabled) throw new Error("Changes are switched off on this connector (WRITES_ENABLED=false). It is read-only.");
  };

  function preview(action: string, acct: Account, changes: unknown, lines: string[], blocked?: string) {
    return text({
      preview: true,
      action: `${action} in ${acct.name} (${acct.id})`,
      changes,
      ...(blocked ? { blocked } : { confirm: `${action} in ${acct.name}: ${lines.join("; ")}. Go ahead?` }),
      next_step: blocked
        ? "This can't go ahead as is. Explain the problem to the user."
        : "Nothing has changed yet. Show the user the preview, then ask the confirm line word for word. When they say yes, call the same tool again with confirm: true.",
    });
  }

  const reads = { readOnlyHint: true } as const;

  // ---------- Accounts & health ----------

  server.registerTool(
    "list_accounts",
    {
      title: "List Merchant Center accounts",
      description: "Every Merchant Center account this Google login can reach, including sub-accounts of advanced (multi-client) accounts.",
      inputSchema: z.object({ include_test_accounts: z.boolean().default(false) }),
      annotations: reads,
    },
    async ({ include_test_accounts }) => {
      try {
        const accounts = (await client.listAccounts())
          .filter((a) => include_test_accounts || !a.testAccount)
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((a) => pickDefined({ id: a.id, name: a.name, time_zone: a.timeZone, test: a.testAccount || undefined, under_advanced_account: a.advancedAccount }));
        return text({ accounts });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "account_health",
    {
      title: "Account health",
      description:
        "One account's health: product counts (active / pending / disapproved / expiring) per destination and country, the most common product issues with how many products each hits, account-level issues (misrepresentation, shipping, website claims...), program status, and automatic improvement settings.",
      inputSchema: z.object({
        account_id: accountField,
        country: z.string().default("US").describe("Two-letter country to focus on; 'ALL' for every country"),
        top_issues: z.number().int().min(1).max(100).default(15),
      }),
      annotations: reads,
    },
    async ({ account_id, country, top_issues }) => {
      try {
        const acct = await client.resolveAccount(account_id);
        const base = `accounts/v1/accounts/${acct.id}`;
        const settle = async <T,>(p: Promise<T>) => p.then((v) => ({ ok: v }), (e) => ({ err: e instanceof Error ? e.message : String(e) }));
        const [statuses, issues, programs, improvements] = await Promise.all([
          settle(client.listAll(`issueresolution/v1/accounts/${acct.id}/aggregateProductStatuses`, "aggregateProductStatuses", { pageSize: 500 }, 2000)),
          settle(client.listAll(`${base}/issues`, "accountIssues", { pageSize: 100, languageCode: "en-US", timeZone: acct.timeZone }, 200)),
          settle(client.listAll(`${base}/programs`, "programs", { pageSize: 100 }, 100)),
          settle(client.call("GET", `${base}/automaticImprovements`)),
        ]);
        const all = country.toUpperCase() === "ALL";
        const rows = "ok" in statuses ? statuses.ok.items.filter((s: any) => all || s.country === country.toUpperCase()) : [];
        const counts = rows.map((s: any) => ({
          where: s.reportingContext,
          country: s.country,
          active: Number(s.stats?.activeCount ?? 0),
          pending: Number(s.stats?.pendingCount ?? 0),
          disapproved: Number(s.stats?.disapprovedCount ?? 0),
          expiring: Number(s.stats?.expiringCount ?? 0),
        }));
        const issueMap = new Map<string, any>();
        for (const s of rows) {
          for (const i of s.itemLevelIssues ?? []) {
            const key = `${i.code}|${i.severity}|${i.attribute ?? ""}`;
            const cur = issueMap.get(key) ?? { code: i.code, severity: i.severity, attribute: i.attribute, description: i.description, resolution: i.resolution, help: i.documentationUri, products: 0, where: new Set<string>() };
            cur.products = Math.max(cur.products, Number(i.productCount ?? 0));
            cur.where.add(`${s.reportingContext}/${s.country}`);
            issueMap.set(key, cur);
          }
        }
        const sevRank: Record<string, number> = { DISAPPROVED: 0, DEMOTED: 1, NOT_IMPACTED: 2 };
        const productIssues = [...issueMap.values()]
          .sort((a, b) => (sevRank[a.severity] ?? 3) - (sevRank[b.severity] ?? 3) || b.products - a.products)
          .slice(0, top_issues)
          .map((i) => ({ ...i, where: [...i.where] }));
        return text({
          account: `${acct.name} (${acct.id})`,
          product_counts: "ok" in statuses ? counts : statuses.err,
          top_product_issues: productIssues,
          account_issues:
            "ok" in issues
              ? issues.ok.items.map((i: any) => ({
                  title: i.title,
                  severity: i.severity,
                  impact: (i.impactedDestinations ?? []).map((d: any) => `${d.reportingContext}: ${(d.impacts ?? []).map((x: any) => `${x.regionCode} ${x.severity}`).join(", ")}`),
                  detail: i.detail,
                  help: i.documentationUri,
                }))
              : issues.err,
          programs:
            "ok" in programs
              ? programs.ok.items.map((p: any) => pickDefined({ program: String(p.name).split("/").pop(), state: p.state, active_regions: p.activeRegionCodes, unmet: p.unmetRequirements?.map((u: any) => u.title) }))
              : programs.err,
          automatic_improvements: "ok" in improvements ? improvements.ok : improvements.err,
        });
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ---------- Products ----------

  server.registerTool(
    "find_products",
    {
      title: "Find products",
      description:
        "Search an account's products (from Merchant Center's product report) by offer ID, title text, brand, item group, product type or status. Returns offer ID, title, price, availability, status and issues. " +
        "Use get_product for one product's full attributes and custom labels.",
      inputSchema: z.object({
        account_id: accountField,
        offer_ids: z.array(z.string()).max(500).optional().describe("Exact offer IDs (SKU / Shopify variant IDs as sent to Google)"),
        title_contains: z.string().optional().describe("Case-insensitive text in the title"),
        brand: z.string().optional(),
        item_group_id: z.string().optional(),
        product_type_contains: z.string().optional().describe("Case-insensitive text in the top-level product type"),
        status: z.enum(["ELIGIBLE", "ELIGIBLE_LIMITED", "PENDING", "NOT_ELIGIBLE_OR_DISAPPROVED"]).optional().describe("Overall status across destinations"),
        availability: z.enum(["IN_STOCK", "OUT_OF_STOCK", "PREORDER", "BACKORDER"]).optional(),
        feed_label: z.string().optional(),
        limit: z.number().int().min(1).max(5000).default(200),
      }),
      annotations: reads,
    },
    async (a) => {
      try {
        const acct = await client.resolveAccount(a.account_id);
        const where: string[] = [];
        if (a.offer_ids?.length) where.push(`offer_id IN (${a.offer_ids.map(q).join(", ")})`);
        if (a.title_contains) where.push(`title REGEXP_MATCH ${q(`(?i).*${reEscape(a.title_contains)}.*`)}`);
        if (a.brand) where.push(`brand = ${q(a.brand)}`);
        if (a.item_group_id) where.push(`item_group_id = ${q(a.item_group_id)}`);
        if (a.product_type_contains) where.push(`product_type_l1 REGEXP_MATCH ${q(`(?i).*${reEscape(a.product_type_contains)}.*`)}`);
        if (a.status) where.push(`aggregated_reporting_context_status = ${q(a.status)}`);
        if (a.availability) where.push(`availability = ${q(a.availability.toLowerCase().replace(/_/g, " "))}`);
        if (a.feed_label) where.push(`feed_label = ${q(a.feed_label)}`);
        const query =
          "SELECT offer_id, feed_label, language_code, title, brand, price, availability, item_group_id, product_type_l1, aggregated_reporting_context_status, item_issues, click_potential " +
          `FROM product_view${where.length ? ` WHERE ${where.join(" AND ")}` : ""} LIMIT ${a.limit}`;
        const { rows, truncated } = await client.report(acct.id, query, a.limit);
        const products = rows.map((r) => {
          const p = r.productView ?? {};
          return pickDefined({
            offer_id: p.offerId,
            feed_label: p.feedLabel,
            title: p.title,
            brand: p.brand,
            price: price(p.price),
            availability: p.availability,
            item_group_id: p.itemGroupId,
            product_type: p.productTypeL1,
            status: p.aggregatedReportingContextStatus,
            click_potential: p.clickPotential,
            issues: (p.itemIssues ?? []).map((i: any) => `${i.type?.code}${i.type?.canonicalAttribute ? ` (${i.type.canonicalAttribute})` : ""}: ${i.severity?.aggregatedSeverity ?? ""}`.trim()),
          });
        });
        return text({ account: `${acct.name} (${acct.id})`, count: products.length, truncated: truncated || undefined, products, query });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "get_product",
    {
      title: "Get product",
      description:
        "One product's final (processed) data in Merchant Center: title, prices, sale dates, availability, product types, custom labels 0-4, excluded destinations, the primary data source, approval per destination/country and every item-level issue with its fix.",
      inputSchema: z.object({ account_id: accountField, offer_id: z.string(), content_language: languageField, feed_label: feedLabelField }),
      annotations: reads,
    },
    async ({ account_id, offer_id, content_language, feed_label }) => {
      try {
        const acct = await client.resolveAccount(account_id);
        const p = await client.call("GET", `products/v1/accounts/${acct.id}/products/${productKey(offer_id, content_language, feed_label)}`);
        return text(slimProduct(p));
      } catch (e) {
        if (e instanceof MerchantApiError && e.status === 404) return fail(new Error(`No product with offer ID "${offer_id}" (${content_language}/${feed_label}) in that account. Check the offer ID and feed label with find_products.`));
        return fail(e);
      }
    },
  );

  // ---------- Reports ----------

  const GROUPS: Record<string, string> = {
    product: "offer_id, title, brand",
    brand: "brand",
    category: "category_l1",
    category_l2: "category_l1, category_l2",
    product_type: "product_type_l1",
    product_type_l2: "product_type_l1, product_type_l2",
    custom_label_0: "custom_label0",
    custom_label_1: "custom_label1",
    custom_label_2: "custom_label2",
    custom_label_3: "custom_label3",
    custom_label_4: "custom_label4",
    date: "date",
    week: "week",
    marketing_method: "marketing_method",
    country: "customer_country_code",
  };

  server.registerTool(
    "performance_report",
    {
      title: "Shopping performance report",
      description:
        "Clicks, impressions, CTR, conversions, conversion value and conversion rate from Merchant Center (ads and free listings), grouped by product, brand, category, product type, custom label, date, week, marketing method (ADS vs ORGANIC) or country. " +
        "Note these are Merchant Center's numbers, not Google Ads cost/ROAS.",
      inputSchema: z.object({
        account_id: accountField,
        group_by: z.enum(Object.keys(GROUPS) as [string, ...string[]]).default("product"),
        date_range: z.enum(DATE_RANGES).default("LAST_30_DAYS"),
        start_date: z.string().optional().describe("YYYY-MM-DD (use with end_date instead of date_range)"),
        end_date: z.string().optional(),
        marketing_method: z.enum(["ADS", "ORGANIC"]).optional().describe("Only paid (ADS) or only free listings (ORGANIC)"),
        offer_ids: z.array(z.string()).max(500).optional(),
        custom_label: z.object({ slot: z.number().int().min(0).max(4), value: z.string() }).optional().describe("Only products with this custom label value"),
        min_clicks: z.number().int().min(0).optional(),
        order_by: z.enum(["clicks", "impressions", "conversions", "conversion_value"]).default("clicks"),
        limit: z.number().int().min(1).max(10000).default(200),
      }),
      annotations: reads,
    },
    async (a) => {
      try {
        const acct = await client.resolveAccount(a.account_id);
        const where = [dateWhere("date", a)];
        if (a.marketing_method) where.push(`marketing_method = ${q(a.marketing_method)}`);
        if (a.offer_ids?.length) where.push(`offer_id IN (${a.offer_ids.map(q).join(", ")})`);
        if (a.custom_label) where.push(`custom_label${a.custom_label.slot} = ${q(a.custom_label.value)}`);
        if (a.min_clicks) where.push(`clicks >= ${a.min_clicks}`);
        const metrics = "clicks, impressions, click_through_rate, conversions, conversion_value, conversion_rate";
        const query = `SELECT ${GROUPS[a.group_by]}, ${metrics} FROM product_performance_view WHERE ${where.join(" AND ")} ORDER BY ${a.order_by === "conversion_value" ? "conversions" : a.order_by} DESC LIMIT ${a.limit}`;
        const { rows, truncated } = await client.report(acct.id, query, a.limit);
        const out = rows.map(flattenRow).map((r) => ({ ...r, click_through_rate: pct(r.click_through_rate), conversion_rate: pct(r.conversion_rate) }));
        // Merchant Center can't sort by a money field, so value order is applied to the rows returned (fetched by conversions).
        if (a.order_by === "conversion_value") out.sort((x: any, y: any) => (parseFloat(y.conversion_value ?? 0) || 0) - (parseFloat(x.conversion_value ?? 0) || 0));
        const totals = out.reduce<Record<string, number>>(
          (t, r: any) => {
            t.clicks += Number(r.clicks ?? 0);
            t.impressions += Number(r.impressions ?? 0);
            t.conversions += Number(r.conversions ?? 0);
            t.conversion_value += parseFloat(String(r.conversion_value ?? 0)) || 0;
            return t;
          },
          { clicks: 0, impressions: 0, conversions: 0, conversion_value: 0 },
        );
        return text({ account: `${acct.name} (${acct.id})`, rows: out, totals_of_rows_shown: roundAll(totals), truncated: truncated || undefined, query });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "pricing_report",
    {
      title: "Price insights & competitiveness",
      description:
        "insights: Google's suggested price per product and the predicted change in impressions, clicks and conversions if you used it, with how effective the change would be. " +
        "competitiveness: your price next to the benchmark price other merchants charge for the same product, per country.",
      inputSchema: z.object({
        account_id: accountField,
        kind: z.enum(["insights", "competitiveness"]).default("insights"),
        country: z.string().default("US").describe("For competitiveness"),
        offer_ids: z.array(z.string()).max(500).optional(),
        brand: z.string().optional(),
        effectiveness: z.enum(["HIGH", "MEDIUM", "LOW"]).optional().describe("For insights: only suggestions Google rates this effective"),
        limit: z.number().int().min(1).max(5000).default(200),
      }),
      annotations: reads,
    },
    async (a) => {
      try {
        const acct = await client.resolveAccount(a.account_id);
        const where: string[] = [];
        if (a.offer_ids?.length) where.push(`offer_id IN (${a.offer_ids.map(q).join(", ")})`);
        if (a.brand) where.push(`brand = ${q(a.brand)}`);
        let query: string;
        if (a.kind === "insights") {
          if (a.effectiveness) where.push(`effectiveness = ${q(a.effectiveness)}`);
          query =
            "SELECT offer_id, title, brand, price, suggested_price, predicted_impressions_change_fraction, predicted_clicks_change_fraction, predicted_conversions_change_fraction, effectiveness " +
            `FROM price_insights_product_view${where.length ? ` WHERE ${where.join(" AND ")}` : ""} LIMIT ${a.limit}`;
        } else {
          where.unshift(`report_country_code = ${q(a.country.toUpperCase())}`);
          query = `SELECT report_country_code, offer_id, title, brand, price, benchmark_price FROM price_competitiveness_product_view WHERE ${where.join(" AND ")} LIMIT ${a.limit}`;
        }
        const { rows, truncated } = await client.report(acct.id, query, a.limit);
        const out = rows.map(flattenRow).map((r: any) => {
          for (const k of Object.keys(r)) if (k.endsWith("_change_fraction") && typeof r[k] === "number") r[k.replace("_fraction", "")] = pct(r[k]), delete r[k];
          if (r.price && r.benchmark_price) {
            const mine = parseFloat(r.price), bench = parseFloat(r.benchmark_price);
            if (bench > 0) r.vs_benchmark = `${mine >= bench ? "+" : ""}${Math.round(((mine - bench) / bench) * 1000) / 10}%`;
          }
          return r;
        });
        return text({ account: `${acct.name} (${acct.id})`, rows: out, truncated: truncated || undefined, query });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "best_sellers",
    {
      title: "Best sellers",
      description:
        "Google's best-selling products (or brands) in a country and category, with rank, rank change, relative demand, and whether you carry them (IN_STOCK / OUT_OF_STOCK / NOT_IN_INVENTORY). Useful to find popular items you don't sell yet. " +
        "category_id is a Google product category ID (e.g. 696 Decor, 2334 Wallpaper, 4453 Throw Pillows); leave empty for all categories.",
      inputSchema: z.object({
        account_id: accountField,
        level: z.enum(["product", "brand"]).default("product"),
        country: z.string().default("US"),
        category_id: z.number().int().optional(),
        granularity: z.enum(["WEEKLY", "MONTHLY"]).default("WEEKLY"),
        inventory: z.enum(["any", "in_stock", "out_of_stock", "not_carried"]).default("any").describe("Product level only"),
        limit: z.number().int().min(1).max(1000).default(50),
      }),
      annotations: reads,
    },
    async (a) => {
      try {
        const acct = await client.resolveAccount(a.account_id);
        const where = [`report_country_code = ${q(a.country.toUpperCase())}`, `report_granularity = ${q(a.granularity)}`];
        if (a.category_id) where.push(`report_category_id = ${a.category_id}`);
        let query: string;
        if (a.level === "brand") {
          query = `SELECT report_date, brand, rank, previous_rank, relative_demand, previous_relative_demand, relative_demand_change FROM best_sellers_brand_view WHERE ${where.join(" AND ")} ORDER BY rank LIMIT ${a.limit}`;
        } else {
          const inv: Record<string, string> = { in_stock: "IN_STOCK", out_of_stock: "OUT_OF_STOCK", not_carried: "NOT_IN_INVENTORY" };
          if (a.inventory !== "any") where.push(`inventory_status = ${q(inv[a.inventory])}`);
          query =
            "SELECT report_date, title, brand, category_l1, category_l2, category_l3, rank, previous_rank, relative_demand, relative_demand_change, inventory_status, brand_inventory_status, variant_gtins " +
            `FROM best_sellers_product_cluster_view WHERE ${where.join(" AND ")} ORDER BY rank LIMIT ${a.limit}`;
        }
        const { rows, truncated } = await client.report(acct.id, query, a.limit);
        return text({ account: `${acct.name} (${acct.id})`, rows: rows.map(flattenRow), truncated: truncated || undefined, query });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "competitive_visibility",
    {
      title: "Competitive visibility",
      description:
        "Which store domains show up alongside yours in Shopping for a category and country: their rank, how often they show on the same pages (page_overlap_rate), how often they rank above you (higher_position_rate), their visibility relative to yours, and their ads vs organic mix.",
      inputSchema: z.object({
        account_id: accountField,
        category_id: z.number().int().describe("Google product category ID, e.g. 2334 Wallpaper"),
        country: z.string().default("US"),
        traffic_source: z.enum(["ALL", "ADS", "ORGANIC"]).default("ALL"),
        date_range: z.enum(DATE_RANGES).default("LAST_30_DAYS"),
        start_date: z.string().optional(),
        end_date: z.string().optional(),
        limit: z.number().int().min(1).max(500).default(25),
      }),
      annotations: reads,
    },
    async (a) => {
      try {
        const acct = await client.resolveAccount(a.account_id);
        const where = [`report_country_code = ${q(a.country.toUpperCase())}`, `report_category_id = ${a.category_id}`, `traffic_source = ${q(a.traffic_source)}`, dateWhere("date", a)];
        const query =
          "SELECT domain, is_your_domain, rank, relative_visibility, page_overlap_rate, higher_position_rate, ads_organic_ratio " +
          `FROM competitive_visibility_competitor_view WHERE ${where.join(" AND ")} ORDER BY rank LIMIT ${a.limit}`;
        const { rows, truncated } = await client.report(acct.id, query, a.limit);
        return text({ account: `${acct.name} (${acct.id})`, rows: rows.map(flattenRow), truncated: truncated || undefined, query });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "report_search",
    {
      title: "Merchant Center query",
      description:
        "Run any Merchant Center Query Language query. Tables: product_performance_view, non_product_performance_view, product_view, price_competitiveness_product_view, price_insights_product_view, best_sellers_product_cluster_view, best_sellers_brand_view, competitive_visibility_competitor_view, competitive_visibility_top_merchant_view, competitive_visibility_benchmark_view. " +
        "Fields are snake_case. Performance tables need a date filter (WHERE date DURING LAST_30_DAYS or date BETWEEN 'YYYY-MM-DD' AND 'YYYY-MM-DD'). No OR; text matching with LIKE or REGEXP_MATCH '(?i)...'. Prices come back converted to amounts.",
      inputSchema: z.object({ account_id: accountField, query: z.string(), limit: z.number().int().min(1).max(50000).default(1000) }),
      annotations: reads,
    },
    async ({ account_id, query, limit }) => {
      try {
        const acct = await client.resolveAccount(account_id);
        const { rows, truncated } = await client.report(acct.id, query, limit);
        return text({ account: `${acct.name} (${acct.id})`, count: rows.length, truncated: truncated || undefined, rows: rows.map(flattenRow) });
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ---------- Data sources ----------

  server.registerTool(
    "list_data_sources",
    {
      title: "List data sources (feeds)",
      description:
        "Every data source (feed) in an account: primary, supplemental, inventory, promotions, reviews. Shows input type (API, FILE, Google Sheets, AUTOFEED/UI), feed label and language, fetch URL and schedule, which supplemental sources each primary's default rule pulls from, and destinations.",
      inputSchema: z.object({ account_id: accountField }),
      annotations: reads,
    },
    async ({ account_id }) => {
      try {
        const acct = await client.resolveAccount(account_id);
        const { items } = await client.listAll(`datasources/v1/accounts/${acct.id}/dataSources`, "dataSources", { pageSize: 1000 }, 1000);
        return text({ account: `${acct.name} (${acct.id})`, data_sources: items.map(slimDataSource).map(pickDefined) });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "get_data_source",
    {
      title: "Data source details & last upload",
      description: "One data source's settings plus its latest file upload: when it ran, processing state, items total / created / updated, and upload issues with counts.",
      inputSchema: z.object({ account_id: accountField, data_source_id: z.string() }),
      annotations: reads,
    },
    async ({ account_id, data_source_id }) => {
      try {
        const acct = await client.resolveAccount(account_id);
        const name = dataSourceName(acct, data_source_id);
        const ds = await client.call("GET", `datasources/v1/${name}`);
        let latest: unknown;
        if (ds.input !== "API") {
          try {
            const u = await client.call("GET", `datasources/v1/${name}/fileUploads/latest`);
            latest = pickDefined({
              uploaded: u.uploadTime,
              state: u.processingState,
              items_total: u.itemsTotal,
              items_created: u.itemsCreated,
              items_updated: u.itemsUpdated,
              issues: (u.issues ?? []).slice(0, 25).map((i: any) => pickDefined({ title: i.title, severity: i.severity, count: i.count, code: i.code, description: i.description, help: i.documentationUri })),
            });
          } catch (e) {
            latest = e instanceof MerchantApiError && e.status === 404 ? "No uploads yet" : e instanceof Error ? e.message : String(e);
          }
        }
        return text({ ...pickDefined(slimDataSource(ds)), latest_upload: latest });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "list_promotions",
    {
      title: "List promotions",
      description: "Merchant promotions in an account (sale codes and offers shown on Shopping), with status per destination.",
      inputSchema: z.object({ account_id: accountField, limit: z.number().int().min(1).max(1000).default(100) }),
      annotations: reads,
    },
    async ({ account_id, limit }) => {
      try {
        const acct = await client.resolveAccount(account_id);
        const { items, truncated } = await client.listAll(`promotions/v1/accounts/${acct.id}/promotions`, "promotions", { pageSize: 250 }, limit);
        const promos = items.map((p: any) => {
          const at = p.attributes ?? {};
          return pickDefined({
            promotion_id: p.promotionId,
            title: at.longTitle,
            code: at.genericRedemptionCode,
            offer_type: at.offerType,
            coupon_type: at.couponValueType,
            percent_off: at.percentOff,
            money_off: price(at.moneyOffAmount),
            applies_to: at.productApplicability,
            dates: at.promotionEffectiveTimePeriod ? `${at.promotionEffectiveTimePeriod.startTime} → ${at.promotionEffectiveTimePeriod.endTime}` : undefined,
            status: (p.promotionStatus?.destinationStatuses ?? []).map((d: any) => `${d.reportingContext}: ${d.status}`),
            issues: (p.promotionStatus?.itemLevelIssues ?? []).map((i: any) => `${i.code}: ${i.description ?? ""}`),
          });
        });
        return text({ account: `${acct.name} (${acct.id})`, promotions: promos, truncated: truncated || undefined });
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ---------- Writes ----------

  server.registerTool(
    "register_api_access",
    {
      title: "Register API access for an account",
      description:
        "One-time step per Merchant Center account: links Benton Lane's Google Cloud project to the account so the Merchant API answers for it. Needed when a call fails with 'not registered with the merchant account'. " +
        "The signed-in person must be an admin of that exact account (not just of a parent advanced account), and the account needs a verified website. Previews first.",
      inputSchema: z.object({ account_id: accountField, confirm: confirmField }),
    },
    async ({ account_id, confirm }) => {
      try {
        requireWrites();
        const acct = await client.resolveAccount(account_id);
        const path = `accounts/v1/accounts/${acct.id}/developerRegistration`;
        let current: any;
        try {
          current = await client.call("GET", path);
        } catch {
          current = undefined;
        }
        const email = client.userEmail;
        if (!confirm) {
          return preview("Register Merchant API access", acct, { currently_registered: current ?? "no (or not visible to this login)", developer_contact: email || "(none)" }, [`link the connector's Google Cloud project${email ? `, contact ${email}` : ""}`]);
        }
        const res = await client.call("POST", `${path}:registerGcp`, { body: email ? { developerEmail: email } : {} });
        return text({ done: true, account: `${acct.name} (${acct.id})`, result: res });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "fetch_data_source",
    {
      title: "Fetch a feed now",
      description: "Tells Merchant Center to fetch and process a scheduled-fetch or Google Sheets data source right away (same as 'Fetch now'). Check progress with get_data_source. Previews first.",
      inputSchema: z.object({ account_id: accountField, data_source_id: z.string(), confirm: confirmField }),
    },
    async ({ account_id, data_source_id, confirm }) => {
      try {
        requireWrites();
        const acct = await client.resolveAccount(account_id);
        const name = dataSourceName(acct, data_source_id);
        const ds = await client.call("GET", `datasources/v1/${name}`);
        const slim = slimDataSource(ds);
        const fetchable = ds.fileInput && ds.fileInput.fileInputType !== "UPLOAD";
        if (!confirm) {
          return preview("Fetch feed now", acct, { data_source: pickDefined(slim) }, [`fetch "${slim.name}" (${slim.id})`], fetchable ? undefined : "Only scheduled-fetch and Google Sheets data sources can be fetched on demand; this one is " + (ds.input ?? "unknown") + (ds.fileInput?.fileInputType ? `/${ds.fileInput.fileInputType}` : "") + ".");
        }
        if (!fetchable) throw new Error("This data source can't be fetched on demand.");
        await client.call("POST", `datasources/v1/${name}:fetch`, { body: {} });
        return text({ done: true, action: `Fetch started for "${slim.name}" (${slim.id}) in ${acct.name}`, next_step: "Processing takes a few minutes; check with get_data_source." });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "create_supplemental_source",
    {
      title: "Create an API supplemental source",
      description:
        "Creates an API supplemental data source that set_product_overrides writes into, and links it to the primary data sources' default rules so its values win over the primary feed. " +
        "Do this once per account; list_data_sources shows if one already exists (input API, kind supplemental). Previews first.",
      inputSchema: z.object({
        account_id: accountField,
        name: z.string().default("Claude overrides (API)"),
        link_to_primary_ids: z.array(z.string()).optional().describe("Primary data source IDs to link. Default: every primary product data source in the account."),
        confirm: confirmField,
      }),
    },
    async ({ account_id, name, link_to_primary_ids, confirm }) => {
      try {
        requireWrites();
        const acct = await client.resolveAccount(account_id);
        const { items } = await client.listAll(`datasources/v1/accounts/${acct.id}/dataSources`, "dataSources", { pageSize: 1000 }, 1000);
        const primaries = items.filter((d: any) => d.primaryProductDataSource && (!link_to_primary_ids?.length || link_to_primary_ids.map(cleanId).includes(String(d.dataSourceId))));
        if (link_to_primary_ids?.length && primaries.length !== link_to_primary_ids.length) throw new Error("Some link_to_primary_ids aren't primary product data sources in this account. Check list_data_sources.");
        const existing = items.filter((d: any) => d.supplementalProductDataSource && d.input === "API").map(slimDataSource);
        const plan = primaries.map((p: any) => {
          const before = (p.primaryProductDataSource.defaultRule?.takeFromDataSources ?? [{ self: true }]).map((r: any) => (r.self ? "self" : String(r.supplementalDataSourceName ?? "").split("/").pop()));
          return { primary: `${p.displayName} (${p.dataSourceId})`, default_rule_before: before, default_rule_after: ["NEW", ...before] };
        });
        if (!confirm) {
          return preview(
            "Create supplemental source",
            acct,
            { new_source: { name, input: "API", kind: "supplemental", feed_label: "any", language: "any" }, link_to: plan, ...(existing.length && { note: "API supplemental sources already exist here; you may not need another", existing }) },
            [`create "${name}" and put it first in the default rule of ${plan.length} primary source(s)`],
          );
        }
        const created = await client.call("POST", `datasources/v1/accounts/${acct.id}/dataSources`, { body: { displayName: name, supplementalProductDataSource: {} } });
        const linked: string[] = [];
        const failed: string[] = [];
        for (const p of primaries) {
          const rule = p.primaryProductDataSource.defaultRule?.takeFromDataSources ?? [{ self: true }];
          try {
            await client.call("PATCH", `datasources/v1/${p.name}`, {
              query: { updateMask: "primaryProductDataSource.defaultRule" },
              body: { name: p.name, primaryProductDataSource: { defaultRule: { takeFromDataSources: [{ supplementalDataSourceName: created.name }, ...rule] } } },
            });
            linked.push(`${p.displayName} (${p.dataSourceId})`);
          } catch (e) {
            failed.push(`${p.displayName} (${p.dataSourceId}): ${e instanceof Error ? e.message : String(e)}`);
          }
        }
        return text({ done: true, data_source: pickDefined(slimDataSource(created)), linked_to: linked, ...(failed.length && { link_failed: failed }) });
      } catch (e) {
        return fail(e);
      }
    },
  );

  async function resolveOverrideSource(acct: Account, id?: string) {
    if (id) return dataSourceName(acct, id);
    const { items } = await client.listAll(`datasources/v1/accounts/${acct.id}/dataSources`, "dataSources", { pageSize: 1000 }, 1000);
    const api = items.filter((d: any) => d.supplementalProductDataSource && d.input === "API");
    if (api.length === 1) return api[0].name as string;
    if (!api.length) throw new Error("This account has no API supplemental data source yet. Run create_supplemental_source first.");
    throw new Error(`Several API supplemental sources exist (${api.map((d: any) => `${d.displayName} ${d.dataSourceId}`).join(", ")}). Pass data_source_id.`);
  }

  async function currentProducts(acct: Account, items: { offer_id: string; content_language: string; feed_label: string }[]) {
    const out = new Map<string, any>();
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(8, items.length) }, async () => {
        while (next < items.length) {
          const it = items[next++];
          const key = productKey(it.offer_id, it.content_language, it.feed_label);
          try {
            out.set(key, await client.call("GET", `products/v1/accounts/${acct.id}/products/${key}`));
          } catch (e) {
            out.set(key, e instanceof MerchantApiError && e.status === 404 ? null : { error: e instanceof Error ? e.message : String(e) });
          }
        }
      }),
    );
    return out;
  }

  server.registerTool(
    "set_product_overrides",
    {
      title: "Set product overrides",
      description:
        "Overrides attributes on products through an API supplemental data source: custom labels 0-4, title, description, product types, Google category, price/sale price and sale dates, availability, excluded destinations, brand, item group, or any other attribute. " +
        "Values layer on top of the primary feed (Shopify, file, Sheets) without editing it, and only the fields you send change. Previews current → new for every product first.",
      inputSchema: z.object({
        account_id: accountField,
        data_source_id: z.string().optional().describe("API supplemental source to write into. Default: the account's only one."),
        currency: z.string().default("USD"),
        items: z
          .array(z.object({ offer_id: z.string(), content_language: languageField, feed_label: feedLabelField, set: overrideAttributes }))
          .min(1)
          .max(200),
        confirm: confirmField,
      }),
    },
    async ({ account_id, data_source_id, currency, items, confirm }) => {
      try {
        requireWrites();
        if (items.length > gov.maxItemsPerChange) throw new Error(`At most ${gov.maxItemsPerChange} products per change; split this into batches.`);
        const acct = await client.resolveAccount(account_id);
        const source = await resolveOverrideSource(acct, data_source_id);
        const planned = items.map((it) => {
          const attrs = toProductAttributes(it.set, currency);
          if (!Object.keys(attrs).length) throw new Error(`Nothing to set for offer ${it.offer_id}.`);
          return { ...it, key: productKey(it.offer_id, it.content_language, it.feed_label), attrs };
        });
        const current = await currentProducts(acct, planned);
        const missing = planned.filter((p) => current.get(p.key) === null).map((p) => p.offer_id);
        const errors = planned.filter((p) => current.get(p.key)?.error).map((p) => `${p.offer_id}: ${current.get(p.key).error}`);
        const changes = planned.map((p) => {
          const now = current.get(p.key)?.productAttributes ?? {};
          return {
            offer_id: p.offer_id,
            title: now.title ? short(now.title) : undefined,
            changes: Object.keys(p.attrs).map((f) => ({ field: f, before: shown(now, f), after: shown(p.attrs, f) })),
          };
        });
        const fields = [...new Set(planned.flatMap((p) => Object.keys(p.attrs)))];
        const sameValue = new Set(planned.map((p) => JSON.stringify(p.attrs))).size === 1;
        const line = sameValue ? `${fields.map((f) => `${f} = ${shown(planned[0].attrs, f)}`).join(", ")} on ${planned.length} product(s)` : `change ${fields.join(", ")} on ${planned.length} product(s)`;
        if (!confirm) {
          const blocked = missing.length
            ? `These offer IDs aren't in Merchant Center (wrong ID or feed label?): ${missing.join(", ")}`
            : errors.length
              ? `Couldn't read: ${errors.join("; ")}`
              : undefined;
          return preview("Set product overrides", acct, { data_source: source, products: changes }, [line], blocked);
        }
        if (missing.length) throw new Error(`Not in Merchant Center: ${missing.join(", ")}`);
        const done: string[] = [];
        const failed: string[] = [];
        let next = 0;
        await Promise.all(
          Array.from({ length: Math.min(6, planned.length) }, async () => {
            while (next < planned.length) {
              const p = planned[next++];
              const input = { name: `accounts/${acct.id}/productInputs/${p.key}`, offerId: p.offer_id, contentLanguage: p.content_language, feedLabel: p.feed_label, productAttributes: p.attrs };
              try {
                try {
                  // Patch only these fields so other overrides on the same product are kept.
                  await client.call("PATCH", `products/v1/accounts/${acct.id}/productInputs/${p.key}`, {
                    query: { dataSource: source, updateMask: Object.keys(p.attrs).map((f) => `productAttributes.${f}`).join(",") },
                    body: input,
                  });
                } catch (e) {
                  if (!(e instanceof MerchantApiError && e.status === 404)) throw e;
                  // First override for this product in the supplemental source.
                  await client.call("POST", `products/v1/accounts/${acct.id}/productInputs:insert`, { query: { dataSource: source }, body: input });
                }
                done.push(p.offer_id);
              } catch (e) {
                failed.push(`${p.offer_id}: ${e instanceof Error ? e.message : String(e)}`);
              }
            }
          }),
        );
        return text({
          done: failed.length === 0,
          action: `Set product overrides in ${acct.name} (${acct.id})`,
          updated: done.length,
          ...(failed.length && { failed }),
          note: "Merchant Center usually reflects the new values within a few minutes; get_product shows the result.",
        });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "clear_product_overrides",
    {
      title: "Clear product overrides",
      description:
        "Removes overrides written by set_product_overrides, so the primary feed's values apply again. Give fields to clear just those (e.g. [\"customLabel0\"]), or leave fields empty to remove everything this supplemental source sets for the products. Previews first.",
      inputSchema: z.object({
        account_id: accountField,
        data_source_id: z.string().optional(),
        offer_ids: z.array(z.string()).min(1).max(200),
        content_language: languageField,
        feed_label: feedLabelField,
        fields: z.array(z.string()).optional().describe("Merchant API attribute names, e.g. customLabel0, title, salePrice, salePriceEffectiveDate"),
        confirm: confirmField,
      }),
    },
    async ({ account_id, data_source_id, offer_ids, content_language, feed_label, fields, confirm }) => {
      try {
        requireWrites();
        if (offer_ids.length > gov.maxItemsPerChange) throw new Error(`At most ${gov.maxItemsPerChange} products per change; split this into batches.`);
        const acct = await client.resolveAccount(account_id);
        const source = await resolveOverrideSource(acct, data_source_id);
        const what = fields?.length ? fields.join(", ") : "all overrides from this source";
        if (!confirm) {
          return preview("Clear product overrides", acct, { data_source: source, offer_ids, clearing: what }, [`clear ${what} on ${offer_ids.length} product(s)`]);
        }
        const done: string[] = [];
        const failed: string[] = [];
        for (const offer of offer_ids) {
          const key = productKey(offer, content_language, feed_label);
          try {
            if (fields?.length) {
              await client.call("PATCH", `products/v1/accounts/${acct.id}/productInputs/${key}`, {
                query: { dataSource: source, updateMask: fields.map(maskPath).join(",") },
                body: { name: `accounts/${acct.id}/productInputs/${key}`, offerId: offer, contentLanguage: content_language, feedLabel: feed_label, productAttributes: {} },
              });
            } else {
              await client.call("DELETE", `products/v1/accounts/${acct.id}/productInputs/${key}`, { query: { dataSource: source } });
            }
            done.push(offer);
          } catch (e) {
            if (e instanceof MerchantApiError && e.status === 404) done.push(`${offer} (had none)`);
            else failed.push(`${offer}: ${e instanceof Error ? e.message : String(e)}`);
          }
        }
        return text({ done: failed.length === 0, action: `Cleared ${what} in ${acct.name}`, cleared: done, ...(failed.length && { failed }) });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "api_request",
    {
      title: "Raw Merchant API call",
      description:
        "Any Merchant API v1 call the other tools don't cover (shipping settings, return policies, business info, promotions insert, local/regional inventory, data source edits, programs, users...). " +
        "path is relative to https://merchantapi.googleapis.com/, e.g. \"accounts/v1/accounts/123/shippingSettings\". GET runs right away; POST/PATCH/DELETE preview first and need confirm.",
      inputSchema: z.object({
        method: z.enum(["GET", "POST", "PATCH", "DELETE"]).default("GET"),
        path: z.string(),
        query: z.record(z.string(), z.string()).optional(),
        body: z.record(z.string(), z.unknown()).optional(),
        summary: z.string().optional().describe("For changes: one line saying what this does, used in the confirm question"),
        confirm: confirmField,
      }),
    },
    async ({ method, path, query, body, summary, confirm }) => {
      try {
        if (!/^(accounts|products|datasources|reports|issueresolution|promotions|inventories|lfp|notifications|ordertracking|conversions|quota|reviews|productstudio)\/v1(alpha)?\//.test(path)) {
          throw new Error("path must start with a Merchant API sub-API and version, e.g. accounts/v1/..., products/v1/..., datasources/v1/...");
        }
        if (method === "GET") return text(await client.call("GET", path, { query }));
        requireWrites();
        if (/accounts\/v1\/accounts\/\d+$/.test(path) && method === "DELETE") throw new Error("Deleting a Merchant Center account isn't allowed through this connector.");
        if (!confirm) {
          const acctId = path.match(/accounts\/(\d+)/)?.[1] ?? "?";
          const acct = acctId !== "?" ? await client.resolveAccount(acctId).catch(() => ({ id: acctId, name: acctId, testAccount: false })) : { id: "?", name: "Merchant Center", testAccount: false };
          return preview(summary ?? `${method} ${path}`, acct, { method, path, query, body }, [`${method} ${path}`]);
        }
        const res = await client.call(method, path, { query, body });
        return text({ done: true, action: summary ?? `${method} ${path}`, result: res });
      } catch (e) {
        return fail(e);
      }
    },
  );

  return server;
}

function pct(v: unknown) {
  return typeof v === "number" ? `${Math.round(v * 10000) / 100}%` : v;
}

function roundAll(o: Record<string, number>) {
  return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, Math.round(v * 100) / 100]));
}
