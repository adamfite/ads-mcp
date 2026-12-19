import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { buildServer, governorsFrom } from "../src/tools";
import { MerchantClient, productKey } from "../src/gmc";

const calls: { method: string; url: string; body: any }[] = [];
const MCA = "100";
const PP = "200";
const HC = "300";
const UNREG = "400";
const KEY1 = productKey("PP-1"); // en~US~PP-1
const KEY2 = productKey("PP-2");
const KEYNEW = productKey("PP-NEW");
const patched = new Set<string>();
let blockList = false;

(globalThis as any).fetch = async (input: any, init: any = {}) => {
  const url = new URL(String(input));
  const path = url.pathname;
  const method = init.method ?? "GET";
  const body = init.body ? JSON.parse(init.body) : undefined;
  calls.push({ method, url: url.toString(), body });
  const j = (o: any, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json" } });

  if (path === "/accounts/v1/accounts" && blockList) return j({ error: { code: 401, message: "GCP project with id x is not registered with the merchant account." } }, 401);
  if (path === "/accounts/v1/accounts") return j({ accounts: [{ name: `accounts/${MCA}`, accountId: MCA, accountName: "Benton Lane MCA" }, { name: `accounts/${HC}`, accountId: HC, accountName: "Hillcroft", timeZone: { id: "America/Chicago" } }] });
  if (path === `/accounts/v1/accounts/${MCA}:listSubaccounts`) return j({ accounts: [{ name: `accounts/${PP}`, accountId: PP, accountName: "Painted Paper" }] });
  if (path.endsWith(":listSubaccounts")) return j({ error: { code: 403, message: "not an advanced account" } }, 403);

  if (path === `/issueresolution/v1/accounts/${PP}/aggregateProductStatuses`)
    return j({
      aggregateProductStatuses: [
        { reportingContext: "SHOPPING_ADS", country: "US", stats: { activeCount: "900", pendingCount: "5", disapprovedCount: "40", expiringCount: "0" }, itemLevelIssues: [{ code: "image_link_broken", severity: "DISAPPROVED", attribute: "image link", description: "Broken image", productCount: "30" }, { code: "missing_gtin", severity: "NOT_IMPACTED", productCount: "500" }] },
        { reportingContext: "FREE_LISTINGS", country: "US", stats: { activeCount: "930", disapprovedCount: "10" }, itemLevelIssues: [{ code: "image_link_broken", severity: "DISAPPROVED", attribute: "image link", description: "Broken image", productCount: "10" }] },
        { reportingContext: "SHOPPING_ADS", country: "CA", stats: { activeCount: "1" } },
      ],
    });
  if (path === `/accounts/v1/accounts/${PP}/issues`) return j({ accountIssues: [{ title: "Missing return policy", severity: "ERROR", impactedDestinations: [{ reportingContext: "SHOPPING_ADS", impacts: [{ regionCode: "US", severity: "ERROR" }] }] }] });
  if (path === `/accounts/v1/accounts/${PP}/programs`) return j({ programs: [{ name: `accounts/${PP}/programs/free-listings`, state: "ENABLED", activeRegionCodes: ["US"] }] });
  if (path === `/accounts/v1/accounts/${PP}/automaticImprovements`) return j({ itemUpdates: { accountItemUpdatesSettings: { allowPriceUpdates: true } } });

  if (path.endsWith("/reports:search")) {
    const q: string = body.query;
    if (q.includes("FROM product_view"))
      return j({ results: [{ productView: { offerId: "PP-1", feedLabel: "US", title: "Floral Wallpaper", brand: "Painted Paper", price: { amountMicros: "89000000", currencyCode: "USD" }, availability: "in stock", aggregatedReportingContextStatus: "ELIGIBLE", itemIssues: [{ type: { code: "missing_gtin", canonicalAttribute: "gtin" }, severity: { aggregatedSeverity: "NOT_IMPACTED" } }] } }] });
    if (q.includes("FROM product_performance_view"))
      return j({
        results: [
          { productPerformanceView: { offerId: "PP-1", title: "Floral", brand: "Painted Paper", clicks: "100", impressions: "5000", clickThroughRate: 0.02, conversions: 3, conversionValue: { amountMicros: "267000000", currencyCode: "USD" }, conversionRate: 0.03 } },
          { productPerformanceView: { offerId: "PP-2", title: "Stripe", brand: "Painted Paper", clicks: "80", impressions: "4000", clickThroughRate: 0.02, conversions: 4, conversionValue: { amountMicros: "500000000", currencyCode: "USD" }, conversionRate: 0.05 } },
        ],
      });
    if (q.includes("FROM price_competitiveness_product_view")) return j({ results: [{ priceCompetitivenessProductView: { reportCountryCode: "US", offerId: "PP-1", price: { amountMicros: "110000000", currencyCode: "USD" }, benchmarkPrice: { amountMicros: "100000000", currencyCode: "USD" } } }] });
    return j({ results: [] });
  }

  if (path === `/products/v1/accounts/${PP}/products/${KEY1}`) return j({ offerId: "PP-1", feedLabel: "US", contentLanguage: "en", dataSource: `accounts/${PP}/dataSources/1`, productAttributes: { title: "Floral Wallpaper", customLabel0: "core", price: { amountMicros: "89000000", currencyCode: "USD" } }, productStatus: { destinationStatuses: [{ reportingContext: "SHOPPING_ADS", approvedCountries: ["US"] }], itemLevelIssues: [] } });
  if (path === `/products/v1/accounts/${PP}/products/${KEY2}`) return j({ offerId: "PP-2", productAttributes: { title: "Stripe Wallpaper" } });
  if (path.startsWith(`/products/v1/accounts/${PP}/products/`)) return j({ error: { code: 404, message: "not found" } }, 404);

  if (path === `/datasources/v1/accounts/${PP}/dataSources` && method === "GET")
    return j({
      dataSources: [
        { name: `accounts/${PP}/dataSources/1`, dataSourceId: "1", displayName: "Shopify", input: "API", primaryProductDataSource: { feedLabel: "US", contentLanguage: "en", defaultRule: { takeFromDataSources: [{ self: true }, { supplementalDataSourceName: `accounts/${PP}/dataSources/2` }] } } },
        { name: `accounts/${PP}/dataSources/2`, dataSourceId: "2", displayName: "Label sheet", input: "FILE", supplementalProductDataSource: { feedLabel: "US", contentLanguage: "en" }, fileInput: { fileInputType: "GOOGLE_SHEETS", fetchSettings: { frequency: "FREQUENCY_DAILY", enabled: true } } },
        { name: `accounts/${PP}/dataSources/3`, dataSourceId: "3", displayName: "Manual upload", input: "FILE", supplementalProductDataSource: {}, fileInput: { fileInputType: "UPLOAD" } },
      ],
    });
  if (path === `/datasources/v1/accounts/${HC}/dataSources` && method === "GET")
    return j({ dataSources: [{ name: `accounts/${HC}/dataSources/9`, dataSourceId: "9", displayName: "Claude overrides (API)", input: "API", supplementalProductDataSource: {} }] });
  if (path === `/datasources/v1/accounts/${PP}/dataSources` && method === "POST") return j({ name: `accounts/${PP}/dataSources/77`, dataSourceId: "77", displayName: body.displayName, input: "API", supplementalProductDataSource: {} });
  if (path === `/datasources/v1/accounts/${PP}/dataSources/1` && method === "PATCH") return j({ ...body, dataSourceId: "1" });
  if (path === `/datasources/v1/accounts/${PP}/dataSources/2` && method === "GET") return j({ name: `accounts/${PP}/dataSources/2`, dataSourceId: "2", displayName: "Label sheet", input: "FILE", supplementalProductDataSource: {}, fileInput: { fileInputType: "GOOGLE_SHEETS" } });
  if (path === `/datasources/v1/accounts/${PP}/dataSources/3` && method === "GET") return j({ name: `accounts/${PP}/dataSources/3`, dataSourceId: "3", displayName: "Manual upload", input: "FILE", supplementalProductDataSource: {}, fileInput: { fileInputType: "UPLOAD" } });
  if (path === `/datasources/v1/accounts/${PP}/dataSources/2/fileUploads/latest`) return j({ uploadTime: "2026-12-18T10:00:00Z", processingState: "SUCCEEDED", itemsTotal: "940", itemsCreated: "0", itemsUpdated: "12", issues: [{ title: "Invalid value", severity: "WARNING", count: "3" }] });
  if (path === `/datasources/v1/accounts/${PP}/dataSources/2:fetch`) return j({});

  if (path.startsWith(`/products/v1/accounts/${HC}/productInputs/`) && method === "PATCH") {
    const key = path.split("/").pop()!;
    if (key === KEYNEW && !patched.has(key)) return j({ error: { code: 404, message: "Product input not found" } }, 404);
    patched.add(key);
    return j(body);
  }
  if (path === `/products/v1/accounts/${HC}/productInputs:insert`) return j(body);
  if (path.startsWith(`/products/v1/accounts/${HC}/productInputs/`) && method === "DELETE") return j({});
  if (path === `/products/v1/accounts/${HC}/products/${productKey("HC-1")}`) return j({ offerId: "HC-1", productAttributes: { title: "Pillow", customLabel1: "old" } });
  if (path === `/products/v1/accounts/${HC}/products/${KEYNEW}`) return j({ offerId: "PP-NEW", productAttributes: { title: "New pillow" } });
  if (path.startsWith(`/products/v1/accounts/${HC}/products/`)) return j({ error: { code: 404, message: "not found" } }, 404);

  if (path.startsWith(`/products/v1/accounts/${UNREG}/`))
    return j({ error: { code: 401, status: "UNAUTHENTICATED", message: "GCP project with id x and number 1 is not registered with the merchant account." } }, 401);
  if (path === `/accounts/v1/accounts/${HC}/shippingSettings`) return j({ services: [] });

  return j({ error: { message: `unmocked ${method} ${path}` } }, 400);
};

const env = { GOOGLE_CLIENT_ID: "c", GOOGLE_CLIENT_SECRET: "s" };
const client = new MerchantClient(env, { accessToken: "AT", refreshToken: "RT", expiresAt: Date.now() + 3600_000 }, undefined, "adam@bentonlane.com");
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
const last = (pred: (c: (typeof calls)[number]) => boolean) => [...calls].reverse().find(pred)!;

const tools = (await mcp.listTools()).tools.map((t: any) => t.name);
console.log("TOOLS:", tools.join(", "));
check("all tools registered", tools.length === 18);

check("product key is base64url of en~US~id", productKey("sku/123") === "ZW5-VVN-c2t1LzEyMw");

const accts = await call("list_accounts", {});
const names = accts.json?.accounts?.map((x: any) => x.name);
check("accounts include MCA sub-account", names?.includes("Painted Paper") && accts.json.accounts.find((x: any) => x.name === "Painted Paper").under_advanced_account === MCA);

const health = await call("account_health", { account_id: "Painted Paper" });
check("health resolves account by name", health.json?.account === `Painted Paper (${PP})`);
check("health counts US only", health.json?.product_counts?.length === 2 && health.json.product_counts[0].disapproved === 40);
check("health top issue is disapproval, merged across destinations", health.json?.top_product_issues?.[0]?.code === "image_link_broken" && health.json.top_product_issues[0].products === 30 && health.json.top_product_issues[0].where.length === 2);
check("health account issues + programs", health.json?.account_issues?.[0]?.title === "Missing return policy" && health.json?.programs?.[0]?.program === "free-listings");

const found = await call("find_products", { account_id: PP, title_contains: "flo'ral", status: "ELIGIBLE", offer_ids: ["PP-1", "PP-2"] });
const fq = last((c) => c.url.endsWith("reports:search")).body.query as string;
check("find_products query", fq.includes("FROM product_view") && fq.includes("offer_id IN ('PP-1', 'PP-2')") && fq.includes("title REGEXP_MATCH '(?i).*flo\\'ral.*'") && fq.includes("aggregated_reporting_context_status = 'ELIGIBLE'"));
check("find_products shapes rows", found.json?.products?.[0]?.price === "89 USD" && found.json.products[0].issues[0] === "missing_gtin (gtin): NOT_IMPACTED");

const prod = await call("get_product", { account_id: PP, offer_id: "PP-1" });
check("get_product", prod.json?.title === "Floral Wallpaper" && prod.json?.custom_labels?.["0"] === "core" && prod.json?.price === "89 USD");
const miss = await call("get_product", { account_id: PP, offer_id: "NOPE" });
check("get_product 404 explained", miss.error && miss.text.includes("find_products"));

const perf = await call("performance_report", { account_id: PP, group_by: "custom_label_0", date_range: "LAST_7_DAYS", marketing_method: "ADS" });
const pq = last((c) => c.url.endsWith("reports:search")).body.query as string;
check("performance query", pq.startsWith("SELECT custom_label0, clicks") && pq.includes("date DURING LAST_7_DAYS") && pq.includes("marketing_method = 'ADS'"));
check("performance totals", perf.json?.totals_of_rows_shown?.clicks === 180 && perf.json?.totals_of_rows_shown?.conversion_value === 767);
const byValue = await call("performance_report", { account_id: PP, order_by: "conversion_value", start_date: "2026-12-01", end_date: "2026-12-15" });
check("value sort + custom dates", byValue.json?.rows?.[0]?.offer_id === "PP-2" && byValue.json.query.includes("BETWEEN '2026-12-01' AND '2026-12-15'"));
const badDate = await call("performance_report", { account_id: PP, start_date: "12/1/2026", end_date: "2026-12-15" });
check("bad date rejected", badDate.error);

const comp = await call("pricing_report", { account_id: PP, kind: "competitiveness" });
check("price vs benchmark", comp.json?.rows?.[0]?.vs_benchmark === "+10%");

const ds = await call("list_data_sources", { account_id: PP });
check("data sources summarized", ds.json?.data_sources?.[0]?.default_rule?.join(",") === "self,2" && ds.json.data_sources[1].file.type === "GOOGLE_SHEETS");
const dsd = await call("get_data_source", { account_id: PP, data_source_id: "2" });
check("latest upload", dsd.json?.latest_upload?.state === "SUCCEEDED" && dsd.json.latest_upload.items_updated === "12");

const fetchPrev = await call("fetch_data_source", { account_id: PP, data_source_id: "2" });
check("fetch preview", fetchPrev.json?.preview && fetchPrev.json.confirm?.includes("Label sheet"));
const before = calls.length;
await call("fetch_data_source", { account_id: PP, data_source_id: "2", confirm: true });
check("fetch runs on confirm", calls.slice(before).some((c) => c.url.endsWith("dataSources/2:fetch") && c.method === "POST"));
const fetchUpload = await call("fetch_data_source", { account_id: PP, data_source_id: "3" });
check("upload source can't be fetched", fetchUpload.json?.blocked && !fetchUpload.json.confirm);

const sup = await call("create_supplemental_source", { account_id: PP });
check("supplemental preview shows rule change", sup.json?.changes?.link_to?.[0]?.default_rule_after?.join(",") === "NEW,self,2");
await call("create_supplemental_source", { account_id: PP, confirm: true });
const linkPatch = last((c) => c.method === "PATCH" && c.url.includes("dataSources/1"));
check("supplemental created then linked first", linkPatch.url.includes("updateMask=primaryProductDataSource.defaultRule") && linkPatch.body.primaryProductDataSource.defaultRule.takeFromDataSources[0].supplementalDataSourceName === `accounts/${PP}/dataSources/77`);

const ovPrev = await call("set_product_overrides", { account_id: HC, items: [{ offer_id: "HC-1", set: { custom_label_1: "q4-push", sale_price: 39.5 } }] });
check("override preview before/after", ovPrev.json?.changes?.products?.[0]?.changes?.find((c: any) => c.field === "customLabel1")?.before === "old" && ovPrev.json.changes.products[0].changes.find((c: any) => c.field === "salePrice").after === "39.5 USD");
console.log("  confirm line:", ovPrev.json?.confirm);
check("override confirm line", ovPrev.json?.confirm === "Set product overrides in Hillcroft: customLabel1 = q4-push, salePrice = 39.5 USD on 1 product(s). Go ahead?");
check("auto-picked the API supplemental", ovPrev.json?.changes?.data_source === `accounts/${HC}/dataSources/9`);
const n0 = calls.length;
const ovDone = await call("set_product_overrides", { account_id: HC, items: [{ offer_id: "HC-1", set: { custom_label_1: "q4-push" } }, { offer_id: "PP-NEW", set: { title: "Better title" } }], confirm: true });
const writes = calls.slice(n0).filter((c) => c.url.includes("productInputs"));
const p1 = writes.find((c) => c.method === "PATCH" && c.url.includes(productKey("HC-1")))!;
check("override patches only given fields", decodeURIComponent(p1.url).includes("updateMask=productAttributes.customLabel1") && decodeURIComponent(p1.url).includes(`dataSource=accounts/${HC}/dataSources/9`));
check("first-time override falls back to insert", writes.some((c) => c.url.includes("productInputs:insert") && c.body.offerId === "PP-NEW" && c.body.feedLabel === "US"));
check("override done", ovDone.json?.done === true && ovDone.json.updated === 2);

const ovMissing = await call("set_product_overrides", { account_id: HC, items: [{ offer_id: "GHOST", set: { title: "x" } }] });
check("missing product blocks confirm", ovMissing.json?.blocked?.includes("GHOST") && !ovMissing.json.confirm);
const tooMany = await call("set_product_overrides", { account_id: HC, items: Array.from({ length: 51 }, (_, i) => ({ offer_id: `X${i}`, set: { title: "x" } })) });
check("item cap enforced", tooMany.error && tooMany.text.includes("At most 50"));
const noSup = await call("set_product_overrides", { account_id: PP, items: [{ offer_id: "PP-1", set: { title: "x" } }] });
check("no API supplemental explained", noSup.error && noSup.text.includes("create_supplemental_source"));

const n1 = calls.length;
await call("clear_product_overrides", { account_id: HC, offer_ids: ["HC-1"], fields: ["custom_label_1", "salePrice"], confirm: true });
const clr = calls.slice(n1).find((c) => c.method === "PATCH")!;
check("clear specific fields via mask", decodeURIComponent(clr.url).includes("updateMask=productAttributes.customLabel1,productAttributes.salePrice"));
const n2 = calls.length;
await call("clear_product_overrides", { account_id: HC, offer_ids: ["HC-1"], confirm: true });
check("clear all = delete input", calls.slice(n2).some((c) => c.method === "DELETE" && c.url.includes("productInputs")));

const unreg = await call("get_product", { account_id: UNREG, offer_id: "A" });
check("unregistered project hint", unreg.error && unreg.text.includes("register_api_access"));
blockList = true;
(client as any).accountCache = undefined;
const regUnreg = await call("register_api_access", { account_id: UNREG });
check("register works by ID even when listing is blocked", regUnreg.json?.preview === true);
blockList = false;
const reg = await call("register_api_access", { account_id: HC });
check("register previews with contact email", reg.json?.preview && reg.json.confirm.includes("adam@bentonlane.com"));

const raw = await call("api_request", { path: `accounts/v1/accounts/${HC}/shippingSettings` });
check("raw GET", !raw.error && raw.json?.services);
const rawPost = await call("api_request", { method: "PATCH", path: `accounts/v1/accounts/${HC}/shippingSettings`, body: { x: 1 }, summary: "Update shipping" });
check("raw write previews", rawPost.json?.preview && rawPost.json.confirm.startsWith("Update shipping in Hillcroft"));
const rawBad = await call("api_request", { path: "https://evil.example/x" });
check("raw path restricted", rawBad.error);
const rawDel = await call("api_request", { method: "DELETE", path: `accounts/v1/accounts/${HC}` });
check("account delete refused", rawDel.error);

const ro = buildServer(client, governorsFrom({ WRITES_ENABLED: "false" }));
const [c2, d2] = InMemoryTransport.createLinkedPair();
await ro.connect(c2);
const mcp2 = new Client({ name: "t2", version: "1" });
await mcp2.connect(d2);
const roRes: any = await mcp2.callTool({ name: "set_product_overrides", arguments: { account_id: HC, items: [{ offer_id: "HC-1", set: { title: "x" } }] } });
check("read-only mode blocks writes", roRes.isError && roRes.content[0].text.includes("read-only"));

console.log(failures ? `\n${failures} FAILED` : "\nALL PASSED");
process.exit(failures ? 1 : 0);
