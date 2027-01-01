/**
 * dsh-balance-widget — host half.
 *
 * Registers two loopback-only API routes over ctx.webServer:
 *   GET /api/dsh-balance/balance  → DeepSeek account balance (official /user/balance)
 *   GET /api/dsh-balance/cost     → cost endpoint (reserved; pricing is client-side)
 *
 * The API key is resolved through the host's credentials service (the same
 * seam dsh-llm uses) and never leaves the host process: the browser only
 * talks to these same-origin routes. Routes are guarded loopback-only,
 * mirroring dsh-ssh's pattern. This module deliberately imports NO
 * @deepseek-ai/* packages so it resolves from any profile layout (npm,
 * workspace link, or flat fallback).
 */

/** Stable cordis plugin name (also the client bundle mount id). */
export const name = "balance-widget";

/** Services required before the balance surface can mount. */
export const inject = ["webServer"];

/** Route paths shared with the browser half (spelled here, not imported). */
export const API = {
	balance: "/api/dsh-balance/balance",
	cost: "/api/dsh-balance/cost",
	lastCost: "/api/dsh-balance/last-cost",
	todayCost: "/api/dsh-balance/today-cost",
	activeCost: "/api/dsh-balance/active-cost"
};

/** Default DeepSeek API base (mirrors dsh-llm-deepseek's PUBLIC_BASE_URL). */
const DEFAULT_BASE_URL = "https://api.deepseek.com";
/** Default credential ref, mirrors dsh-llm-deepseek's DEFAULT_API_KEY_ENV. */
const DEFAULT_API_KEY_ENV = "DEEPSEEK_API_KEY";
/** Default model used to price client-side session cost. */
const DEFAULT_MODEL_ID = "deepseek-v4-flash";

/**
 * Config schema exposed to the cordis loader. Cordis calls
 * `Config["~standard"].validate(config)` and expects a Standard Schema
 * (version 1) result — the same interface @deepseek-ai/schemastery produces.
 * We hand-build it here so the host half keeps ZERO external imports (the
 * workspace-link layout cannot resolve @deepseek-ai/* from the plugin's own
 * path, and importing nothing sidesteps that entirely).
 */
const CONFIG_FIELDS = {
	balanceBaseURL: "string",
	balanceApiKeyEnv: "string",
	requestTimeoutMs: "number",
	modelId: "string",
	lowThreshold: "number",
	criticalThreshold: "number",
	spendDbPath: "string",
	qwenDataFile: "string",
	qwenDataUrl: "string"
};
/**
 * Общий источник денег Qwen для машин без своего сторожа: портал AORUS
 * отдаёт тот же data.json, что пишет сторож (проверено 18.12.2026: HTTP 200).
 */
const DEFAULT_QWEN_DATA_URL = "https://aorus.skyfish.ru/expenses/qwen/data.json";
const CONFIG_DEFAULTS = {
	balanceBaseURL: DEFAULT_BASE_URL,
	balanceApiKeyEnv: DEFAULT_API_KEY_ENV,
	requestTimeoutMs: 5000,
	modelId: DEFAULT_MODEL_ID,
	lowThreshold: 5,
	criticalThreshold: 1,
	spendDbPath: "",
	// 18.12.2026: блок Qwen снова в этой же карточке (решение Алексея — один плагин).
	// Пусто = блок Qwen выключен (на машине нет сторожа расхода).
	qwenDataFile: "",
	qwenDataUrl: DEFAULT_QWEN_DATA_URL
};

export const Config = {
	"~standard": {
		version: 1,
		vendor: "dsh-balance-widget",
		validate(value) {
			if (value === void 0 || value === null) value = {};
			if (typeof value !== "object") {
				return { issues: [{ message: "config must be an object", path: [] }] };
			}
			const out = {};
			for (const [key, type] of Object.entries(CONFIG_FIELDS)) {
				const raw = value[key];
				const fallback = CONFIG_DEFAULTS[key];
				if (raw === void 0 || raw === null) {
					out[key] = fallback;
					continue;
				}
				if (type === "string" && typeof raw === "string" && raw !== "") {
					out[key] = raw;
				} else if (type === "number" && typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
					out[key] = raw;
				} else {
					out[key] = fallback;
				}
			}
			return { value: out };
		}
	},
	shape: CONFIG_FIELDS,
	defaults: CONFIG_DEFAULTS
};

/** Resolve config with defaults applied. */
function resolveConfig(raw) {
	const value = raw ?? {};
	return {
		balanceBaseURL: typeof value.balanceBaseURL === "string" && value.balanceBaseURL !== ""
			? value.balanceBaseURL
			: Config.defaults.balanceBaseURL,
		balanceApiKeyEnv: typeof value.balanceApiKeyEnv === "string" && value.balanceApiKeyEnv !== ""
			? value.balanceApiKeyEnv
			: Config.defaults.balanceApiKeyEnv,
		requestTimeoutMs: typeof value.requestTimeoutMs === "number" && value.requestTimeoutMs > 0
			? value.requestTimeoutMs
			: Config.defaults.requestTimeoutMs,
		modelId: typeof value.modelId === "string" && value.modelId !== ""
			? value.modelId
			: Config.defaults.modelId,
		lowThreshold: typeof value.lowThreshold === "number" && Number.isFinite(value.lowThreshold) && value.lowThreshold >= 0
			? value.lowThreshold
			: Config.defaults.lowThreshold,
		criticalThreshold: typeof value.criticalThreshold === "number" && Number.isFinite(value.criticalThreshold) && value.criticalThreshold >= 0
			? value.criticalThreshold
			: Config.defaults.criticalThreshold,
		spendDbPath: typeof value.spendDbPath === "string" ? value.spendDbPath : Config.defaults.spendDbPath,
		qwenDataFile: typeof value.qwenDataFile === "string" ? value.qwenDataFile : Config.defaults.qwenDataFile,
		qwenDataUrl: typeof value.qwenDataUrl === "string" ? value.qwenDataUrl : Config.defaults.qwenDataUrl
	};
}

/** Write a JSON response with a status code. */
function writeJson(res, status, body) {
	const payload = JSON.stringify(body);
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"content-length": Buffer.byteLength(payload)
	});
	res.end(payload);
}

/** Whether the request comes from the loopback interface. */
function isLoopbackRequest(req) {
	const address = req.socket?.remoteAddress ?? "";
	return address === "::1"
		|| address === "::ffff:127.0.0.1"
		|| address === "127.0.0.1"
		|| address === "localhost"
		|| address.startsWith("::ffff:127.");
}

/** Guard helper: loopback fence + method check. */
function guard(req, res, method) {
	if (!isLoopbackRequest(req)) {
		writeJson(res, 403, { error: "forbidden: loopback-only" });
		return false;
	}
	if ((req.method ?? "GET") !== method) {
		writeJson(res, 405, { error: `method not allowed: ${req.method}` });
		return false;
	}
	return true;
}

/**
 * Resolve the DeepSeek API key through the host credentials service.
 * Falls back to the launch environment, then process env. Returns undefined
 * when absent everywhere.
 */
async function resolveApiKey(ctx, config) {
	try {
		const credentials = ctx.get("credentials");
		if (credentials !== void 0) {
			const hit = await credentials.resolve(config.balanceApiKeyEnv);
			if (hit !== void 0 && hit.value !== void 0 && hit.value !== "") return hit.value;
		}
	} catch (error) {
		ctx.logger?.warn?.("[dsh-balance-widget] credentials resolve failed: %s", error instanceof Error ? error.message : String(error));
	}
	try {
		const environment = ctx.get("launchEnvironment");
		if (environment !== void 0) {
			const entry = environment.get(config.balanceApiKeyEnv);
			if (entry !== void 0 && entry.value.length > 0) return entry.value;
		}
	} catch {
		/* fall through to process env */
	}
	const ambient = process.env[config.balanceApiKeyEnv];
	if (ambient !== void 0 && ambient !== "") return ambient;
	return void 0;
}

/**
 * The host account service behind the official "Settings → Account & balance"
 * page. `@deepseek-ai/dsh-deepseek-account-platform` registers it as
 * `deepseekAccount` (its `super(ctx, "deepseekAccount")`, and the account
 * controller's `inject = ["deepseekAccount", ...]`), shipped from DSH 0.2.0 on;
 * on older hosts and profiles without an account backend ctx.get() returns
 * undefined. The package's credential key happens to be spelled differently
 * (`deepseek-account-platform`) and is deliberately not used here.
 */
const ACCOUNT_SERVICE = "deepseekAccount";

/**
 * A platform wallet amount as integer cents, truncated below a cent — the same
 * rule the official page uses for positive amounts ("正金额截断至分").
 * @returns BigInt cents, or null when the value is not a decimal string.
 */
function centsOf(value) {
	const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(String(value ?? "").trim());
	if (match === null) return null;
	const cents = BigInt(match[2]) * 100n + BigInt((match[3] ?? "").slice(0, 2).padEnd(2, "0"));
	return match[1] === "-" ? -cents : cents;
}

/** Render integer cents as a two-decimal string. */
function formatCents(cents) {
	const negative = cents < 0n;
	const absolute = negative ? -cents : cents;
	const text = `${absolute / 100n}.${String(absolute % 100n).padStart(2, "0")}`;
	return negative ? `-${text}` : text;
}

/**
 * Reshape an account balance view into the /user/balance payload the client
 * already reads (purchased + granted wallets per currency).
 */
function accountBalancePayload(view) {
	const wallets = Array.isArray(view.value) ? view.value : [];
	const bonuses = Array.isArray(view.bonusWallets) ? view.bonusWallets : [];
	const currencies = [];
	for (const wallet of [...wallets, ...bonuses]) {
		if (typeof wallet?.currency === "string" && !currencies.includes(wallet.currency)) currencies.push(wallet.currency);
	}
	const sumCents = (list, currency) => list.reduce((total, wallet) => {
		if (wallet?.currency !== currency) return total;
		const cents = centsOf(wallet.balance);
		return cents === null ? total : total + cents;
	}, 0n);
	const balance_infos = currencies.map((currency) => {
		const toppedUp = sumCents(wallets, currency);
		const granted = sumCents(bonuses, currency);
		return {
			currency,
			total_balance: formatCents(toppedUp + granted),
			granted_balance: formatCents(granted),
			topped_up_balance: formatCents(toppedUp)
		};
	});
	return {
		is_available: balance_infos.some((info) => Number(info.total_balance) > 0),
		balance_infos,
		balanceSource: ACCOUNT_SERVICE
	};
}

/**
 * Read the balance from the host account service — the official page's own
 * source, so both surfaces show the same number, and no API key is involved.
 * @returns the /user/balance-shaped payload, or undefined when the service is
 * absent, the user is not signed in, or the read fails (caller falls back).
 */
async function fetchAccountBalance(ctx) {
	let account;
	try {
		account = ctx.get(ACCOUNT_SERVICE);
	} catch {
		return void 0;
	}
	if (account === void 0 || typeof account.getBalance !== "function") return void 0;
	try {
		const view = await account.getBalance({
			version: "dsh-balance-widget",
			locale: Intl.DateTimeFormat().resolvedOptions().locale,
			timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60
		});
		if (view?.status !== "ready") return void 0;
		const payload = accountBalancePayload(view);
		return payload.balance_infos.length === 0 ? void 0 : payload;
	} catch (error) {
		ctx.logger?.warn?.("[dsh-balance-widget] account balance read failed: %s", error instanceof Error ? error.message : String(error));
		return void 0;
	}
}

/**
 * Query the account balance: the host's account service when the user signed in
 * with a DeepSeek account, else the official /user/balance endpoint with the API
 * key.
 * @returns { ok: true, ...payload } | { ok: false, error }
 */
async function fetchBalance(ctx, config) {
	const account = await fetchAccountBalance(ctx);
	if (account !== void 0) return { ok: true, ...account };
	let apiKey;
	try {
		apiKey = await resolveApiKey(ctx, config);
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
	if (apiKey === void 0) {
		return {
			ok: false,
			error: `no API key for ${config.balanceApiKeyEnv}; store it through the credentials service or export it in the launching environment`
		};
	}
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), config.requestTimeoutMs);
	try {
		const response = await fetch(`${config.balanceBaseURL}/user/balance`, {
			headers: { authorization: `Bearer ${apiKey}` },
			signal: controller.signal
		});
		if (!response.ok) {
			const text = await response.text().catch(() => "");
			return { ok: false, error: `balance endpoint responded ${response.status}: ${text.slice(0, 200)}` };
		}
		const payload = await response.json();
		return { ok: true, ...payload };
	} catch (error) {
		return {
			ok: false,
			error: error instanceof Error ? error.message : String(error)
		};
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Built-in pricing table (CNY per 1M tokens). Used before the first successful
 * sync and as the fallback for any model the official page cannot be parsed
 * for, so it must be kept current by hand: V4.1-Flash rates as of 2026-09-10.
 * Mutable: syncOfficialPricing() replaces entries with freshly parsed rates.
 */
const FLASH_RATES = {
	peak: { inputMiss: 2.0, inputHit: 0.04, output: 8.0 },
	offPeak: { inputMiss: 1.0, inputHit: 0.02, output: 4.0 }
};
const PRO_RATES = {
	peak: { inputMiss: 9.0, inputHit: 0.30, output: 27.0 },
	offPeak: { inputMiss: 4.5, inputHit: 0.15, output: 13.5 }
};
/**
 * "deepseek-flash" is the current model name; the older names below are
 * retired but still accepted by the API and billed at the Flash rate
 * (V4-Pro requests are routed to V4.1-Flash from 2026-09-14 12:00 CST).
 */
const DEFAULT_PRICING = {
	"deepseek-flash": FLASH_RATES,
	"deepseek-v4-flash": FLASH_RATES,
	"deepseek-v4-flash-vision-exp": FLASH_RATES,
	"deepseek-v4-pro": PRO_RATES,
	"deepseek-chat": FLASH_RATES,
	"deepseek-reasoner": PRO_RATES
};
let pricingTable = { ...DEFAULT_PRICING };
/** Source of the current pricing: "default" | "synced". */
let pricingSource = "default";
/** Last successful sync time (ms epoch), or null. */
let pricingSyncedAt = null;

/** Official pricing page (parsed for peak/off-peak rates). */
const PRICING_URL = "https://api-docs.deepseek.com/zh-cn/quick_start/pricing/";
const PRICE_SYNC_INTERVAL_MS = 12 * 60 * 60 * 1000;

const PRICING_ALIASES = {
	"deepseek-vision": "deepseek-v4-flash",
	"deepseek-official": "deepseek-v4-flash"
};

/**
 * Statutory holiday days (Beijing calendar dates) of the 2026 arrangement,
 * per 国办发明电〔2025〕7号. DeepSeek bills Beijing time 周一至周五（**不含中国
 * 法定节假日**）09:00-12:00 / 14:00-18:00 as peak; everything else — weekends
 * (including 调休 workdays) and statutory holidays all day — is off-peak, so a
 * weekday holiday must never be priced as peak. Weekend days are listed too:
 * harmless here, and it keeps the table a verbatim copy of the notice.
 * Refresh once a year, when the State Council publishes the next arrangement
 * (usually the previous November).
 */
const CN_HOLIDAYS = new Set([
	// 元旦：1月1日（周四）至3日（周六）
	"2026-01-01", "2026-01-02", "2026-01-03",
	// 春节：2月15日（周日）至23日（周一）
	"2026-02-15", "2026-02-16", "2026-02-17", "2026-02-18", "2026-02-19",
	"2026-02-20", "2026-02-21", "2026-02-22", "2026-02-23",
	// 清明节：4月4日（周六）至6日（周一）
	"2026-04-04", "2026-04-05", "2026-04-06",
	// 劳动节：5月1日（周五）至5日（周二）
	"2026-05-01", "2026-05-02", "2026-05-03", "2026-05-04", "2026-05-05",
	// 端午节：6月19日（周五）至21日（周日）
	"2026-06-19", "2026-06-20", "2026-06-21",
	// 中秋节：9月25日（周五）至27日（周日）
	"2026-09-25", "2026-09-26", "2026-09-27",
	// 国庆节：10月1日（周四）至7日（周三）
	"2026-10-01", "2026-10-02", "2026-10-03", "2026-10-04", "2026-10-05",
	"2026-10-06", "2026-10-07"
]);

/** The Beijing (UTC+8) calendar day of an instant, as "YYYY-MM-DD". */
function beijingDay(date) {
	const beijing = new Date(date.getTime() + 8 * 60 * 60 * 1000);
	const month = String(beijing.getUTCMonth() + 1).padStart(2, "0");
	const day = String(beijing.getUTCDate()).padStart(2, "0");
	return `${beijing.getUTCFullYear()}-${month}-${day}`;
}

/**
 * Whether `date` falls inside a Beijing-time (UTC+8) peak window.
 * DeepSeek's peak pricing applies to Beijing time 09:00-12:00 and 14:00-18:00
 * on weekdays only, and explicitly excludes China's statutory holidays; the
 * whole weekend counts as off-peak even when a 调休 turns it into a workday.
 * The window is computed in UTC+8 explicitly instead of the machine's local
 * time, which also supplies the Beijing weekday and calendar day.
 */
function isPeak(date) {
	const beijing = new Date(date.getTime() + 8 * 60 * 60 * 1000);
	const day = beijing.getUTCDay(); // 0 = Sunday, 6 = Saturday
	if (day === 0 || day === 6) return false;
	if (CN_HOLIDAYS.has(beijingDay(date))) return false;
	const hour = beijing.getUTCHours();
	return (hour >= 9 && hour < 12) || (hour >= 14 && hour < 18);
}

/** Map a provider/model id to a pricing key. */
function pricingKey(modelId) {
	if (modelId === void 0 || modelId === null) return "deepseek-v4-flash";
	if (pricingTable[modelId] !== void 0) return modelId;
	const alias = PRICING_ALIASES[modelId];
	if (alias !== void 0) return alias;
	// heuristic: pro/reasoner-ish names price as pro
	if (/pro|reasoner|r1/i.test(modelId)) return "deepseek-v4-pro";
	return "deepseek-v4-flash";
}

/** Price one usage sample in CNY. */
function priceUsage(usage, modelId, timeMs) {
	if (usage === void 0 || usage === null) return 0;
	const input = usage.inputTokens ?? usage.uncachedInputTokens ?? 0;
	const hit = usage.cacheReadTokens ?? 0;
	const output = usage.outputTokens ?? 0;
	if (input + hit + output <= 0) return 0;
	const table = isPeak(new Date(timeMs ?? Date.now())) ? pricingTable[pricingKey(modelId)].peak : pricingTable[pricingKey(modelId)].offPeak;
	return (input * table.inputMiss + hit * table.inputHit + output * table.output) / 1e6;
}

/**
 * Estimated token footprint of one auxiliary web-search turn.
 *
 * DeepSeek runs every `web_search` query as its own Messages call (see
 * @deepseek-ai/dsh-web-search-deepseek) and DSH records only the
 * pre-dispatch `web/deepseek-search-llm-request` event — never the response
 * usage — so the real token counts are not recoverable from any local file.
 * These constants were calibrated on 2026-09-22 against the account balance
 * delta (14 searches over one window: ~¥0.0133 per search at off-peak Flash
 * rates, i.e. ~6k cache-miss input + ~2k output per search).
 */
const SEARCH_TURN_INPUT_TOKENS = 6000;
const SEARCH_TURN_OUTPUT_TOKENS = 2000;

/**
 * The Search API is billed per successful request from 2026-11-01 00:00
 * Beijing time (¥5 per 1,000 requests, i.e. ¥0.005 each); before that date the
 * official page states the calls are not charged. One `web_search` query
 * dispatches one Messages call that may run up to its `max_uses` server-side
 * searches, and the log records the request only — never how many searches
 * ran — so this estimate counts one search per query (a lower bound when a
 * turn searches more than once). `dsh-web-fetch-http` fetches pages with a
 * plain HTTP request, so the Fetch API is not involved.
 */
const SEARCH_REQUEST_FEE_CNY = 0.005;
const SEARCH_REQUEST_FEE_SINCE_MS = Date.parse("2026-11-01T00:00:00+08:00");

/** Price one auxiliary web-search turn (estimated; see constants above). */
function priceSearchTurn(modelId, timeMs) {
	const at = timeMs ?? Date.now();
	const table = isPeak(new Date(at)) ? pricingTable[pricingKey(modelId)].peak : pricingTable[pricingKey(modelId)].offPeak;
	const tokens = (SEARCH_TURN_INPUT_TOKENS * table.inputMiss + SEARCH_TURN_OUTPUT_TOKENS * table.output) / 1e6;
	return at >= SEARCH_REQUEST_FEE_SINCE_MS ? tokens + SEARCH_REQUEST_FEE_CNY : tokens;
}

/** Cost of one parsed sample — a real usage sample, or an estimated search turn. */
function sampleCost(sample) {
	return sample.search === true ? priceSearchTurn(sample.model, sample.time) : priceUsage(sample.usage, sample.model, sample.time);
}

/** Token totals of one parsed sample (a search turn contributes its estimate). */
function sampleTokens(sample) {
	if (sample.search === true) return { input: SEARCH_TURN_INPUT_TOKENS, output: SEARCH_TURN_OUTPUT_TOKENS };
	return {
		input: (sample.usage.inputTokens ?? sample.usage.uncachedInputTokens ?? 0) + (sample.usage.cacheReadTokens ?? 0),
		output: sample.usage.outputTokens ?? 0
	};
}

/**
 * Parse the official pricing page into our pricingTable shape.
 * The page is HTML; we look for per-model peak/off-peak "per 1M tokens" rates.
 * Returns true on success (pricingTable updated), false on any failure
 * (pricingTable left untouched).
 */
async function syncOfficialPricing() {
	try {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 15000);
		const response = await fetch(PRICING_URL, { signal: controller.signal });
		clearTimeout(timer);
		if (!response.ok) return false;
		const html = await response.text();
		const parsed = parsePricingPage(html);
		if (parsed === null || Object.keys(parsed).length === 0) return false;
		// Merge over defaults so any model we cannot parse keeps its fallback.
		const merged = { ...DEFAULT_PRICING };
		for (const [model, rates] of Object.entries(parsed)) merged[model] = rates;
		pricingTable = merged;
		pricingSource = "synced";
		pricingSyncedAt = Date.now();
		return true;
	} catch {
		return false;
	}
}

/**
 * Pricing keys served by the page's leftmost (Flash) model column. Retired
 * names are still billed at the Flash rate, so they share its entries.
 */
const FLASH_PRICING_KEYS = ["deepseek-flash", "deepseek-v4-flash", "deepseek-v4-flash-vision-exp", "deepseek-chat"];

/**
 * Best-effort parse of the official pricing page HTML. Only the leftmost model
 * column is readable by {@link parseRates}, i.e. the Flash-tier column, so its
 * rates are applied to every flash-family pricing key. Heuristic: returns a
 * partial table rather than failing the whole sync.
 */
function parsePricingPage(html) {
	const block = extractPricingTable(html);
	if (block === null) return {};
	const rates = parseRates(block);
	if (rates === null) return {};
	const out = {};
	for (const key of FLASH_PRICING_KEYS) out[key] = rates;
	return out;
}

/**
 * Extract the pricing-table region: a window around the first per-metric row
 * label. Anchoring on the row label rather than on a model id keeps the sync
 * alive across DeepSeek's model renames — anchoring on "deepseek-v4-flash"
 * silently broke once that id survived only in a footnote *after* the table.
 */
function extractPricingTable(html) {
	const idx = html.indexOf("缓存命中");
	if (idx < 0) return null;
	return html.slice(Math.max(0, idx - 200), Math.min(html.length, idx + 1600));
}

/**
 * Parse per-1M-token rates from a block of HTML text. The pricing table lists
 * rows per metric with "空闲时段 <off-peak> … 高峰时段 <peak>" columns (CN) or
 * "off-peak … peak" (EN); the first model column is the one we price. Each
 * metric is captured as an (offPeak, peak) pair from its labelled row.
 * Returns { offPeak, peak } or null when any off-peak figure is missing
 * (the caller then falls back to the built-in rate table rather than silently
 * pricing cache hits at 0).
 */
function parseRates(block) {
	// Strip tags to plain text for simpler matching.
	const text = block.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
	const pair = (label) => {
		// label + short gap + "空闲时段 <n>" + gap + "高峰时段 <n>" (first model
		// column). Also tolerate EN "off-peak … peak".
		const re = new RegExp(
			label + "[\\s\\S]{0,120}?(?:空闲时段|off[- ]?peak)\\s*([\\d.]+)[\\s\\S]{0,80}?(?:高峰时段|peak)\\s*([\\d.]+)",
			"i"
		);
		const m = text.match(re);
		if (!m) return null;
		const a = parseFloat(m[1]);
		const b = parseFloat(m[2]);
		return Number.isFinite(a) && Number.isFinite(b) ? [a, b] : null;
	};
	const hit = pair("缓存命中");
	const miss = pair("缓存未命中");
	const out = pair("百万tokens输出") ?? pair("输出");
	if (miss === null || out === null) return null;
	// Cache-hit row missing is acceptable only if it cannot be parsed at all —
	// reject rather than guess zero.
	if (hit === null) return null;
	return {
		offPeak: { inputMiss: miss[0], inputHit: hit[0], output: out[0] },
		peak: { inputMiss: miss[1], inputHit: hit[1], output: out[1] }
	};
}

/** Kick off the first sync (fire-and-forget) and schedule the interval. */
function startPricingSync() {
	syncOfficialPricing().catch(() => {});
	const timer = setInterval(() => {
		syncOfficialPricing().catch(() => {});
	}, PRICE_SYNC_INTERVAL_MS);
	// Unref so the interval never keeps the process alive on its own.
	if (typeof timer.unref === "function") timer.unref();
	return timer;
}

/**
 * Resolve the DSH sessions root directory (defaults to ~/.dsh/sessions).
 * Avoids importing dsh-home-paths to keep zero external dependencies.
 */
function sessionsRoot() {
	// Windows does not set HOME by default, so fall back to USERPROFILE; without
	// this the walker targets "/.dsh/sessions" and every cost query reports
	// "no session files found".
	return `${process.env.HOME ?? process.env.USERPROFILE ?? ""}/.dsh/sessions`;
}

/** Strip a leading "session-" prefix if present (callers may pass either form). */
function normalizeSessionId(sessionId) {
	return sessionId.startsWith("session-") ? sessionId.slice("session-".length) : sessionId;
}

/**
 * Canonical session log basenames (DSH's @deepseek-ai/dsh-session-format):
 * generation 0 is "session.jsonl.zstd"; later generations carry a lowercase
 * ".vN" tag, e.g. "session.v3.jsonl.zstd" (Session format v3, DSH 0.1.5+).
 */
const SESSION_LOG_RE = /^session(?:\.v([1-9][0-9]*))?\.jsonl\.zstd$/;

/** Session format generation of a canonical log name, or undefined if not one. */
function sessionLogVersion(filename) {
	const match = SESSION_LOG_RE.exec(filename);
	if (match === null) return void 0;
	return match[1] === void 0 ? 0 : Number(match[1]);
}

/**
 * Collect the newest-generation log of every session directory, walking the
 * sessions tree. A session that migrated formats keeps its older artifact on
 * disk, and the newer generation is a full rewrite that already contains those
 * rows — so only the highest generation per directory may be read. Reading
 * both would double-count the whole session.
 */
function collectNewestSessionLogs(fs) {
	const out = [];
	const walk = (dir) => {
		let entries;
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		let newest;
		let newestVersion = -1;
		for (const entry of entries) {
			if (entry.isDirectory()) {
				walk(`${dir}/${entry.name}`);
				continue;
			}
			const version = sessionLogVersion(entry.name);
			if (version === void 0 || version <= newestVersion) continue;
			newestVersion = version;
			newest = `${dir}/${entry.name}`;
		}
		if (newest !== void 0) out.push(newest);
	};
	walk(sessionsRoot());
	return out;
}

/** Resolve the current session's JSONL path by walking the sessions tree. */
async function resolveSessionFile(sessionId) {
	if (sessionId === void 0 || sessionId === "") return void 0;
	const marker = `/session-${normalizeSessionId(sessionId)}/`;
	try {
		const fs = await awaitImportFs();
		return collectNewestSessionLogs(fs).find((path) => path.includes(marker));
	} catch {
		/* ignore filesystem errors */
	}
	return void 0;
}

let _fs;
function awaitImportFs() {
	if (_fs === void 0) _fs = import("node:fs");
	return _fs;
}


/** Zstandard frame magic number (RFC 8878 §3.1.1). */
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

/**
 * Decompress a .zstd session file using Node's built-in zstd (>=22.15), which
 * is what DSH itself writes with — no external CLI and no PATH dependency, so
 * this also works when the host was launched by the desktop app.
 *
 * The log is append-only: each flush appends its own complete frame, so a real
 * log holds dozens of frames back to back (a 459 KB 0.1.7 log measured 97).
 * Node's decompressor stops at the end of the first frame and would silently
 * return a few hundred bytes out of a few hundred kilobytes, so frames are
 * located by their magic number and decoded one at a time. A magic sequence
 * occurring inside compressed data fails to decode and is skipped.
 * @returns { ok: true, text } | { ok: false, error }
 */
async function decompressSession(path) {
	const zlib = await import("node:zlib");
	if (typeof zlib.zstdDecompressSync !== "function") {
		return {
			ok: false,
			error: "this Node build has no built-in zstd — Node >=22.15 is required to read session files"
		};
	}
	const fs = await awaitImportFs();
	let buf;
	try {
		buf = await fs.promises.readFile(path);
	} catch (error) {
		return {
			ok: false,
			error: `failed to read session file: ${error instanceof Error ? error.message : String(error)}`
		};
	}
	/** Decoded frame payloads, concatenated as bytes so a frame boundary that
	 * splits a UTF-8 character still decodes correctly. */
	const parts = [];
	let offset = 0;
	while (offset < buf.length) {
		const start = buf.indexOf(ZSTD_MAGIC, offset);
		if (start === -1) break;
		try {
			parts.push(zlib.zstdDecompressSync(buf.subarray(start)));
			offset = start + ZSTD_MAGIC.length;
		} catch {
			offset = start + 1;
		}
	}
	if (parts.length === 0) {
		return { ok: false, error: `no zstd frame decoded (${buf.length} bytes)` };
	}
	return { ok: true, text: Buffer.concat(parts).toString("utf8") };
}

/**
 * Parse a decompressed session JSONL and return every assistant usage sample
 * with its turn, time, and the model id from the nearest request/header.
 */
function parseSessionUsages(text) {
	const samples = [];
	let currentModel = void 0;
	let currentTurn = 0;
	let cwd = void 0;
	let title = void 0;
	for (const line of text.split("\n")) {
		if (line === "") continue;
		let event;
		try {
			event = JSON.parse(line);
		} catch {
			continue;
		}
		const type = event.type;
		if (type === "session") {
			cwd = event.cwd;
		} else if (type === "session/title") {
			title = event.data?.title ?? title;
		} else if (type === "turn/start") {
			currentTurn = event.data?.turn ?? currentTurn;
		} else if (type === "request/header") {
			currentModel = event.data?.header?.config?.model ?? currentModel;
		} else if (type === "assistant/message") {
			const usage = event.data?.usage;
			if (usage !== void 0) {
				samples.push({
					turn: event.data?.turn ?? 0,
					time: event.time ?? Date.now(),
					model: currentModel,
					usage
				});
			}
		} else if (type === "compaction/summary") {
			// Context compaction is a real model call: it records usage (and its
			// own model) but no turn, so it counts toward the day and workspace
			// totals and never toward "last prompt".
			const usage = event.data?.usage;
			if (usage !== void 0) {
				samples.push({
					turn: 0,
					compaction: true,
					time: event.time ?? Date.now(),
					model: event.data?.model ?? currentModel,
					usage
				});
			}
		} else if (type === "web/deepseek-search-llm-request") {
			// One auxiliary search turn: no usage is recorded anywhere, so it is
			// priced from the calibrated estimate below.
			samples.push({
				turn: currentTurn,
				time: event.time ?? Date.now(),
				model: event.data?.body?.model ?? currentModel,
				search: true
			});
		}
	}
	return { samples, cwd, title };
}

/** Cost of the last turn (the most recent user prompt) in one session file. */
function lastTurnCost(samples) {
	if (samples.length === 0) return { cost: 0, inputTokens: 0, outputTokens: 0 };
	let lastTurn = -1;
	for (const s of samples) if (s.compaction !== true && s.turn > lastTurn) lastTurn = s.turn;
	let cost = 0;
	let input = 0;
	let output = 0;
	for (const s of samples) {
		if (s.compaction === true || s.turn !== lastTurn) continue;
		cost += sampleCost(s);
		const t = sampleTokens(s);
		input += t.input;
		output += t.output;
	}
	return { cost, inputTokens: input, outputTokens: output };
}

/** Cost of one session's usage that falls on the current calendar day. */
function todaySessionCost(samples) {
	const now = new Date();
	const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
	const dayEnd = dayStart + 24 * 60 * 60 * 1000;
	let cost = 0;
	let input = 0;
	let output = 0;
	for (const s of samples) {
		if (s.time < dayStart || s.time >= dayEnd) continue;
		cost += sampleCost(s);
		const t = sampleTokens(s);
		input += t.input;
		output += t.output;
	}
	return { cost, inputTokens: input, outputTokens: output };
}

/**
 * Find the session file modified most recently (the "active" session).
 * Walks the sessions tree and picks by mtime; returns the path or undefined.
 */
async function findMostRecentSessionFile() {
	try {
		const fs = await awaitImportFs();
		const { statSync } = fs;
		let best = void 0;
		let bestMtime = -1;
		for (const file of collectNewestSessionLogs(fs)) {
			try {
				const mtime = statSync(file).mtimeMs;
				if (mtime > bestMtime) {
					bestMtime = mtime;
					best = file;
				}
			} catch {
				/* ignore unreadable files */
			}
		}
		return best;
	} catch {
		return void 0;
	}
}

/**
 * Sum today's usage across session files. "Today" = events whose time
 * falls on the same calendar day (local time) as now.
 * @param {Array<{samples:Array,cwd?:string}>} sessionList - parsed sessions.
 * @param {string} [cwdFilter] - if given, only sessions with this cwd count.
 */
function todayCost(sessionList, cwdFilter) {
	const now = new Date();
	const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
	const dayEnd = dayStart + 24 * 60 * 60 * 1000;
	let cost = 0;
	let input = 0;
	let output = 0;
	for (const session of sessionList) {
		if (cwdFilter !== void 0 && session.cwd !== cwdFilter) continue;
		for (const s of session.samples) {
			if (s.time < dayStart || s.time >= dayEnd) continue;
			cost += sampleCost(s);
			const t = sampleTokens(s);
			input += t.input;
			output += t.output;
		}
	}
	return { cost, inputTokens: input, outputTokens: output };
}

/**
 * Decompressed session parse cache, keyed by path and validated against the
 * file's mtime. Long-lived: an untouched file is never re-decompressed, so a
 * cold /today-cost after the outer 30s TTL expires only re-reads files that
 * actually changed. Cleared wholesale when it outgrows a bound.
 */
const sessionParseCache = new Map();
const SESSION_PARSE_CACHE_MAX = 600;

/** Decompress+parse one file, honoring the (path,mtime) cache. */
async function parseSessionFileCached(path, mtimeMs) {
	const hit = sessionParseCache.get(path);
	if (hit !== void 0 && hit.mtimeMs === mtimeMs) return hit.parsed;
	const result = await decompressSession(path);
	if (!result.ok) return null;
	const parsed = parseSessionUsages(result.text);
	if (sessionParseCache.size >= SESSION_PARSE_CACHE_MAX) sessionParseCache.clear();
	sessionParseCache.set(path, { mtimeMs, parsed });
	return parsed;
}

/**
 * Walk every session file under the sessions root and parse the ones that can
 * contribute to "today" numbers. Only files whose mtime falls on the current
 * local calendar day can contain today's samples, so older files are skipped
 * entirely (avoids decompressing the whole ~/.dsh/sessions tree on every cold
 * call). Parsing runs in parallel; results are cached by (path, mtime).
 */
async function collectAllSessionSamples() {
	const fs = (await awaitImportFs());
	const files = collectNewestSessionLogs(fs);
	const now = new Date();
	const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
	const candidates = [];
	for (const file of files) {
		try {
			const mtimeMs = fs.statSync(file).mtimeMs;
			if (mtimeMs >= dayStart) candidates.push({ path: file, mtimeMs });
		} catch { /* file vanished mid-walk */ }
	}
	const parsed = await Promise.all(candidates.map((c) => parseSessionFileCached(c.path, c.mtimeMs)));
	return parsed.filter((p) => p !== null);
}

/**
 * SQLite-индекс расхода, который ведёт вотчер расхода (spend.sqlite): чтение
 * только готовых строк usage, без распаковки логов сессий. Пустой путь или
 * отсутствие файла = индекс недоступен, маршруты отвечают ошибкой.
 *
 * 18.12.2026: индекс версии 2 хранит провайдера и настоящие имена моделей.
 * Карточка этого плагина — только DeepSeek, поэтому в расчёт идут лишь строки
 * DeepSeek-провайдера: qwen/ollama/bitrix24 считаются по своим тарифам в
 * других инструментах и не должны попадать в цену DeepSeek.
 */
async function openSpendDb(config) {
	if (typeof config.spendDbPath !== "string" || config.spendDbPath === "") return void 0;
	try {
		const { DatabaseSync } = await import("node:sqlite");
		const db = new DatabaseSync(config.spendDbPath, { readOnly: true });
		db.exec("PRAGMA busy_timeout = 5000");
		return db;
	} catch {
		return void 0;
	}
}

/** Условие SQL «строка — расход DeepSeek». */
const DEEPSEEK_SPEND_SQL = "(lower(provider) LIKE '%deepseek%' OR (provider = '' AND lower(model) LIKE 'deepseek%'))";

/** Версия 2 индекса: есть колонка provider (иначе строки ещё все model='default'). */
function isCurrentSpendDb(db) {
	try {
		const columns = db.prepare("PRAGMA table_info(usage)").all().map((c) => c.name);
		if (!columns.includes("provider")) return false;
		const version = Number(db.prepare("PRAGMA user_version").get().user_version) || 0;
		return version >= 2;
	} catch {
		return false;
	}
}

/** Строка usage относится к DeepSeek (по провайдеру, с запасным вариантом по модели). */
export function isDeepSeekSpendRow(row) {
	if (row === null || typeof row !== "object") return false;
	const provider = typeof row.provider === "string" ? row.provider : "";
	const model = typeof row.model === "string" ? row.model : "";
	if (provider !== "") return /deepseek/i.test(provider);
	if (model === "" || model === "default") return false;
	return /^deepseek/i.test(model) || PRICING_ALIASES[model] !== void 0;
}

/** Поля JSON сторожа Qwen → форма для второй строки карточки. */
export function qwenMoneyFromData(data) {
	const bill = data.bill || {};
	const debt = data.debt || {};
	const today = data.todayBill || {};
	const yesterday = data.yesterdayBill || {};
	return {
		at: data.generatedAtMsk || null,
		month: bill.month || null,
		billUsd: bill.usd ?? null,
		billRub: bill.rub ?? null,
		// T329 (25.12.2026): долг — это debt (минус баланса Alibaba, BSS), а bill — счёт/потребление за месяц.
		debtUsd: debt.usd ?? null,
		debtSource: debt.source ?? null,
		debtRub: debt.rub ?? null,
		// T620/T621 (01.01.2027): статус доступа к моделям (data.json → balance.access): цвет строки Qwen и подсказка.
		access: data.balance?.access ? {
			ok: typeof data.balance.access.ok === "boolean" ? data.balance.access.ok : null,
			status: data.balance.access.status ?? null,
			message: data.balance.access.message ?? null,
			at: data.balance.access.at ?? null
		} : null,
		todayRub: today.rub ?? null,
		todayUsd: today.usd ?? null,
		yesterdayRub: yesterday.rub ?? null,
		yesterdayUsd: yesterday.usd ?? null,
		since: today.since || null
	};
}

/**
 * Деньги Qwen для второй строки той же карточки: сумму счёта и рост за сутки
 * считает внешний сторож (JSON). Сначала читаем локальный файл `qwenDataFile`
 * (AORUS), если его нет или путь пуст — тянем общий JSON с портала `qwenDataUrl`
 * (так карточка работает на любой машине без своего сторожа). Оба источника
 * недоступны → null (строка Qwen покажет «—»).
 */
export async function readQwenMoney(file, url) {
	if (typeof file === "string" && file !== "") {
		try {
			const fs = await awaitImportFs();
			return qwenMoneyFromData(JSON.parse(await fs.promises.readFile(file, "utf8")));
		} catch { /* локального файла нет — пробуем общий источник */ }
	}
	if (typeof url === "string" && url !== "") {
		try {
			const response = await fetch(url, {
				headers: { accept: "application/json" },
				signal: AbortSignal.timeout(7000)
			});
			if (response.ok) return qwenMoneyFromData(await response.json());
		} catch { /* общий источник недоступен — блок Qwen пуст */ }
	}
	return null;
}

/** usage-строка индекса → форма usage, которую понимает priceUsage. */
function spendRowUsage(row) {
	return {
		inputTokens: Number(row.input) || 0,
		cacheReadTokens: Number(row.cache_read) || 0,
		cacheWriteTokens: Number(row.cache_write) || 0,
		outputTokens: Number(row.output) || 0
	};
}

/** Цена одной строки индекса в CNY (тот же прайс с пик/непик, что у логов). */
function spendRowCost(row) {
	return priceUsage(spendRowUsage(row), row.model, row.time);
}

/** Сумма строк usage: стоимость и токены. */
function spendTotals(rows) {
	let cost = 0;
	let input = 0;
	let output = 0;
	for (const row of rows) {
		if (!isDeepSeekSpendRow(row)) continue;
		cost += spendRowCost(row);
		const u = spendRowUsage(row);
		input += u.inputTokens + u.cacheReadTokens;
		output += u.outputTokens;
	}
	return { cost, inputTokens: input, outputTokens: output };
}

/** Границы сегодняшнего локального дня (мс). */
function localDayBounds() {
	const now = new Date();
	const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
	return { start, end: start + 24 * 60 * 60 * 1000 };
}

/** Папка рабочей области из пути лога: sessions/<workspace-dir>/session-<id>/session...zstd */
function workspaceDirOfFile(file) {
	if (typeof file !== "string") return void 0;
	const sep = file.includes("\\") ? "\\" : "/";
	const p1 = file.lastIndexOf(sep);
	if (p1 <= 0) return void 0;
	const p2 = file.lastIndexOf(sep, p1 - 1);
	if (p2 <= 0) return void 0;
	return file.slice(0, p2);
}

/** Сегодняшние суммы по индексу: всё и текущая рабочая область (по файлу сессии). */
export async function spendToday(config, sessionId) {
	const db = await openSpendDb(config);
	if (db === void 0) return { ok: false, error: "spend index unavailable (spendDbPath): запустите node scripts/spend-index.mjs и укажите локальный путь к spend.sqlite в конфиге" };
	try {
		if (!isCurrentSpendDb(db)) return { ok: false, error: "spend index is outdated: rebuild with current spend-index.mjs" };
		const { start, end } = localDayBounds();
		const rows = db.prepare("SELECT session, time, model, provider, input, cache_read, cache_write, output, file FROM usage WHERE time >= ? AND time < ?").all(start, end).filter(isDeepSeekSpendRow);
		const all = spendTotals(rows);
		let wsDir;
		if (sessionId !== "") {
			// Папка сессии в логах бывает и «session-<uuid>», и просто «<uuid>» — ищем оба ключа.
			const bare = normalizeSessionId(sessionId);
			const hit = db.prepare("SELECT file FROM usage WHERE session IN (?, ?) LIMIT 1").get("session-" + bare, bare);
			if (hit !== void 0) wsDir = workspaceDirOfFile(hit.file);
		}
		const workspace = wsDir === void 0
			? { cost: 0, inputTokens: 0, outputTokens: 0, cwd: void 0 }
			: { ...spendTotals(rows.filter((r) => typeof r.file === "string" && r.file.startsWith(wsDir))), cwd: wsDir };
		return { ok: true, value: { workspace, all } };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	} finally {
		db.close();
	}
}

/** Активная сессия по индексу: цена последнего ответа и сегодняшняя сумма сессии. */
async function spendActive(config, sessionId) {
	const db = await openSpendDb(config);
	if (db === void 0) return { ok: false, error: "spend index unavailable (spendDbPath): запустите node scripts/spend-index.mjs и укажите локальный путь к spend.sqlite в конфиге" };
	try {
		if (!isCurrentSpendDb(db)) return { ok: false, error: "spend index is outdated: rebuild with current spend-index.mjs" };
		const { start, end } = localDayBounds();
		let sessionKey;
		if (sessionId !== "") {
			// Папка сессии в логах бывает и «session-<uuid>», и просто «<uuid>» — берём ту, что есть.
			const bare = normalizeSessionId(sessionId);
			const hit = db.prepare("SELECT session FROM usage WHERE session IN (?, ?) ORDER BY time DESC LIMIT 1").get("session-" + bare, bare);
			sessionKey = hit !== void 0 ? hit.session : "session-" + bare;
		} else {
			const latest = db.prepare(`SELECT session FROM usage WHERE ${DEEPSEEK_SPEND_SQL} ORDER BY time DESC LIMIT 1`).get();
			if (latest !== void 0) sessionKey = latest.session;
		}
		if (sessionKey === void 0) return { ok: false, error: "no rows in spend index" };
		const rows = db.prepare("SELECT session, time, model, provider, input, cache_read, cache_write, output, file FROM usage WHERE session = ? ORDER BY time").all(sessionKey).filter(isDeepSeekSpendRow);
		const lastRow = rows.length > 0 ? rows[rows.length - 1] : void 0;
		const lastPrompt = lastRow === void 0 ? { cost: 0, inputTokens: 0, outputTokens: 0 } : spendTotals([lastRow]);
		const todaySession = spendTotals(rows.filter((r) => r.time >= start && r.time < end));
		const now = new Date();
		const peakActive = isPeak(now);
		const table = peakActive ? pricingTable[pricingKey(config.modelId)].peak : pricingTable[pricingKey(config.modelId)].offPeak;
		const file = lastRow === void 0 ? void 0 : lastRow.file;
		const wsDir = workspaceDirOfFile(file);
		const segs = wsDir === void 0 ? [] : wsDir.split(/[\\/]/).filter((x) => x !== "");
		return { ok: true, value: {
			lastPrompt,
			todaySession,
			title: null,
			workspaceName: segs.length > 0 ? segs[segs.length - 1] : void 0,
			cwd: wsDir,
			sessionId: normalizeSessionId(sessionKey),
			peak: { active: peakActive, inputMiss: table.inputMiss, inputHit: table.inputHit, output: table.output }
		} };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	} finally {
		db.close();
	}
}

/** Simple in-memory TTL cache for cost computations (30s). */
const costCache = new Map();
const COST_CACHE_TTL_MS = 30000;
function cachedOrCompute(key, compute) {
	const hit = costCache.get(key);
	if (hit !== void 0 && Date.now() - hit.at < COST_CACHE_TTL_MS) return hit.value;
	const value = compute();
	costCache.set(key, { at: Date.now(), value });
	return value;
}
/** In-flight dedupe: key → shared promise, dropped when settled. */
const costInflight = new Map();
function dedupe(key, compute) {
	const pending = costInflight.get(key);
	if (pending !== void 0) return pending;
	const promise = compute().finally(() => costInflight.delete(key));
	costInflight.set(key, promise);
	return promise;
}

/**
 * Cached USD-based FX rates (1 USD = usdRub RUB, 1 USD = usdCny CNY) so the
 * widget can show every amount in CNY, USD and RUB. Six-hour TTL; a failed
 * refresh keeps the last good snapshot and a cold failure returns undefined,
 * which leaves the widget on CNY only.
 */
let fxCache;
async function fxRates() {
	if (fxCache !== void 0 && Date.now() - fxCache.at < 6 * 60 * 60 * 1000) return fxCache;
	try {
		const response = await fetch("https://open.er-api.com/v6/latest/USD", {
			headers: { accept: "application/json", "user-agent": "dsh-balance-widget/0.6.4" },
			signal: AbortSignal.timeout(8000)
		});
		if (!response.ok) throw new Error(`rate feed responded ${response.status}`);
		const payload = await response.json();
		const usdRub = Number(payload?.rates?.RUB);
		const usdCny = Number(payload?.rates?.CNY);
		if (!(usdRub > 0) || !(usdCny > 0)) throw new Error("rate feed carried no RUB/CNY rate");
		fxCache = { at: Date.now(), usdRub, cnyRub: usdRub / usdCny };
		return fxCache;
	} catch {
		return fxCache;
	}
}

/** Build the route table for the balance widget. */
function makeRoutes(ctx, config) {
	return [
		{
			kind: "exact",
			path: API.balance,
			handler: async (req, res) => {
				if (!guard(req, res, "GET")) return;
				const result = await fetchBalance(ctx, config);
				const fx = await fxRates();
				if (result.ok) {
					writeJson(res, 200, {
						...result,
						fx,
						modelId: config.modelId,
						lowThreshold: config.lowThreshold,
						criticalThreshold: config.criticalThreshold
					});
				} else {
					writeJson(res, 502, {
						error: result.error,
						modelId: config.modelId,
						lowThreshold: config.lowThreshold,
						criticalThreshold: config.criticalThreshold
					});
				}
			}
		},
		{
			kind: "exact",
			path: API.cost,
			handler: async (req, res) => {
				if (!guard(req, res, "GET")) return;
				// Legacy route: cost is priced per-session; keep responding for
				// compatibility with older client builds.
				writeJson(res, 200, { ok: true, note: "use /last-cost and /today-cost" });
			}
		},
		{
			kind: "exact",
			path: API.lastCost,
			handler: async (req, res) => {
				if (!guard(req, res, "GET")) return;
				const url = new URL(req.url ?? "/", "http://localhost");
				const sessionId = url.searchParams.get("session") ?? "";
				const outcome = await spendActive(config, sessionId);
				if (!outcome.ok) {
					writeJson(res, 404, { error: outcome.error, modelId: config.modelId });
					return;
				}
				writeJson(res, 200, { ...outcome.value.lastPrompt, modelId: config.modelId, pricingSource, pricingSyncedAt });
			}
		},
		{
			kind: "exact",
			path: API.todayCost,
			handler: async (req, res) => {
				if (!guard(req, res, "GET")) return;
				const url = new URL(req.url ?? "/", "http://localhost");
				const sessionId = url.searchParams.get("session") ?? "";
				const outcome = await spendToday(config, sessionId);
				if (!outcome.ok) {
					// Строка Qwen должна показываться и когда DeepSeek-индекс недоступен
					// (например, на машине нет spend.sqlite).
					writeJson(res, 502, { error: outcome.error, modelId: config.modelId, qwen: await readQwenMoney(config.qwenDataFile, config.qwenDataUrl) });
					return;
				}
				writeJson(res, 200, {
					...outcome.value,
					modelId: config.modelId,
					pricingSource,
					pricingSyncedAt,
					qwen: await readQwenMoney(config.qwenDataFile, config.qwenDataUrl)
				});
			}
		},
		{
			kind: "exact",
			path: API.activeCost,
			handler: async (req, res) => {
				if (!guard(req, res, "GET")) return;
				const url = new URL(req.url ?? "/", "http://localhost");
				const sessionId = url.searchParams.get("session") ?? "";
				const outcome = await spendActive(config, sessionId);
				if (!outcome.ok) {
					writeJson(res, 404, { error: outcome.error, modelId: config.modelId });
					return;
				}
				writeJson(res, 200, { ...outcome.value, modelId: config.modelId, pricingSource, pricingSyncedAt });
			}
		}
	];
}

/**
 * Build the `deepseek_billing` agent tool: lets the model query balance and
 * session costs directly ("how much balance do I have?"). Hand-constructed
 * tool object (no defineTool import) to keep zero external dependencies;
 * mirrors the shape defineTool produces.
 */
function buildBillingTool(ctx, config) {
	return {
		name: "deepseek_billing",
		description: "Query the DeepSeek account balance and estimated session costs. Use when the user asks about their balance, spending, or token costs. query = 'balance' (account balance), 'cost' (current session estimated cost), or 'both'.",
		parameters: {
			type: "object",
			properties: {
				query: {
					type: "string",
					enum: ["balance", "cost", "both"],
					description: "What to query: balance, cost, or both."
				}
			},
			required: ["query"]
		},
		async execute(args) {
			const query = args?.query ?? "both";
			const parts = [];
			if (query === "balance" || query === "both") {
				const result = await fetchBalance(ctx, config);
				if (result.ok) {
					const info = (result.balance_infos ?? [])[0];
					if (info !== void 0) {
						parts.push(`Balance: ${info.currency} ${info.total_balance} (granted ${info.granted_balance}, topped up ${info.topped_up_balance})`);
					} else {
						parts.push("Balance: unavailable (no balance info returned)");
					}
				} else {
					parts.push(`Balance query failed: ${result.error}`);
				}
			}
			if (query === "cost" || query === "both") {
				try {
					const today = await spendToday(config, "");
					if (!today.ok) throw new Error(today.error);
					const v = today.value.all;
					parts.push(`Today's estimated cost: CNY ${v.cost.toFixed(4)} (${v.inputTokens} input tokens, ${v.outputTokens} output tokens)`);
				} catch (error) {
					parts.push(`Cost query failed: ${error instanceof Error ? error.message : String(error)}`);
				}
			}
			return { result: parts.join("\n") };
		}
	};
}

/** Cordis plugin apply: register routes on the host webServer. */
export function apply(ctx, config) {
	const resolved = resolveConfig(config);
	const routes = makeRoutes(ctx, resolved);
	const disposers = routes.map((route) => ctx.webServer.register(route));
	// Register the agent-facing billing tool when the tools service exists.
	let toolDisposer;
	try {
		if (ctx.tools !== void 0 && typeof ctx.tools.register === "function") {
			toolDisposer = ctx.tools.register(buildBillingTool(ctx, resolved));
		}
	} catch (error) {
		ctx.logger?.warn?.("[dsh-balance-widget] tool registration failed: %s", error instanceof Error ? error.message : String(error));
	}
	// Kick off official price sync (fire-and-forget) and keep the interval
	// handle for teardown.
	const syncTimer = startPricingSync();
	ctx.effect(() => () => {
		clearInterval(syncTimer);
		for (const dispose of disposers) dispose();
		if (typeof toolDisposer === "function") toolDisposer();
	}, "dsh-balance-widget: routes");
}
