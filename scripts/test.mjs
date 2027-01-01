#!/usr/bin/env node
/**
 * Тесты dsh-balance-widget-fx — без DSH, без сети, без профиля.
 *
 *   node scripts/test.mjs
 *
 * Проверяем то, что легко сломать при переносе на другую машину:
 *   - маршруты API не переименованы (клиент ходит по строкам);
 *   - конфиг собирается с дефолтами;
 *   - версия в package.json совпадает с версией в README.
 *
 * Блок Qwen вынесен в отдельный плагин dsh-qwen-widget — его тесты живут там.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { API, Config, apply, inject, name, isDeepSeekSpendRow, qwenMoneyFromData, readQwenMoney, spendToday } from "../lib/index.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const passed = [];
const failed = [];

async function check(title, fn) {
	try {
		await fn();
		passed.push(title);
		console.log("ok   " + title);
	} catch (error) {
		failed.push(title);
		console.log("FAIL " + title + " — " + (error && error.message || error));
	}
}

function defaults() {
	return Config["~standard"].validate({}).value;
}

// --- маршруты: клиент и хост договариваются строками, их нельзя менять молча ---
await check("API: пять маршрутов на месте и с прежними путями", () => {
	assert.equal(API.balance, "/api/dsh-balance/balance");
	assert.equal(API.cost, "/api/dsh-balance/cost");
	assert.equal(API.lastCost, "/api/dsh-balance/last-cost");
	assert.equal(API.todayCost, "/api/dsh-balance/today-cost");
	assert.equal(API.activeCost, "/api/dsh-balance/active-cost");
});

await check("плагин регистрируется под именами name/inject", () => {
	assert.equal(name, "balance-widget");
	assert.deepEqual(inject, ["webServer"]);
});

// --- конфиг ---
await check("конфиг: дефолты на месте", () => {
	const v = defaults();
	assert.equal(v.lowThreshold, 5);
	assert.equal(v.criticalThreshold, 1);
	assert.equal(v.balanceBaseURL, "https://api.deepseek.com");
	assert.equal(v.qwenDataFile, "", "qwenDataFile по умолчанию пуст");
	assert.equal(v.qwenDataUrl, "https://aorus.skyfish.ru/expenses/qwen/data.json", "общий JSON Qwen с портала по умолчанию");
	assert.equal(v.spendDbPath, "", "путь к SQLite-индексу расхода по умолчанию пуст");
});

// --- версия ---
await check("версия в package.json и README совпадает", () => {
	const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
	const readme = fs.readFileSync(path.join(root, "README.md"), "utf8");
	const m = readme.match(/Версия:\s*([0-9]+\.[0-9]+\.[0-9]+)/);
	assert.ok(m, "в README нет строки «Версия: x.y.z»");
	assert.equal(m[1], pkg.version);
});

// --- индекс расхода: модель/провайдер и фильтр DeepSeek (18.12.2026) ---
await check("qwenMoneyFromData: поля сторожа → вторая строка карточки", () => {
	const q = qwenMoneyFromData({
		generatedAtMsk: "18.12.2026, 16:49",
		bill: { month: "2026-12", usd: 40.811, rub: 3399 },
		debt: { rub: 0 },
		todayBill: { rub: 18, usd: 0.213, since: "2026-12-17 23:21" },
		yesterdayBill: { rub: 908, usd: 10.899 }
	});
	assert.equal(q.month, "2026-12");
	assert.equal(q.billUsd, 40.811);
	assert.equal(q.billRub, 3399);
	assert.equal(q.debtRub, 0);
	assert.equal(q.debtUsd, null, "старый data.json без debt.usd не ломает разбор");
	assert.equal(q.todayRub, 18);
	assert.equal(q.yesterdayRub, 908);
	assert.equal(q.since, "2026-12-17 23:21");
});

await check("readQwenMoney: локальный файл, иначе общий URL (портал)", async () => {
	const http = await import("node:http");
	const file = path.join(os.tmpdir(), "dshbw-qwen-" + process.pid + ".json");
	const payload = {
		generatedAtMsk: "18.12.2026, 16:49",
		bill: { month: "2026-12", usd: 40.811, rub: 3399 },
		debt: { rub: 0 },
		todayBill: { rub: 18, usd: 0.213, since: "2026-12-17 23:21" },
		yesterdayBill: { rub: 908, usd: 10.899 }
	};
	let hits = 0;
	const server = http.createServer((req, res) => {
		hits++;
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify(payload));
	});
	try {
		fs.writeFileSync(file, JSON.stringify(payload), "utf8");
		const local = await readQwenMoney(file, "");
		assert.equal(local.billRub, 3399);
		assert.equal(local.yesterdayRub, 908);
		await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
		const port = server.address().port;
		// локального файла нет → берём общий JSON по URL
		const remote = await readQwenMoney(file + ".missing", `http://127.0.0.1:${port}/data.json`);
		assert.equal(remote.billUsd, 40.811);
		assert.equal(hits, 1);
		// когда нет ничего — null, без исключения
		assert.equal(await readQwenMoney("", ""), null);
	} finally {
		await new Promise((resolve) => server.close(resolve));
		try { fs.rmSync(file, { force: true }); } catch { /* */ }
	}
});

await check("apply: 5 маршрутов, today-cost отдаёт qwen даже без DeepSeek-индекса", async () => {
	const prevFetch = globalThis.fetch;
	globalThis.fetch = async () => { throw new Error("offline"); };
	const routes = [];
	let registeredEffect;
	const ctx = {
		webServer: { register: (r) => { routes.push(r); return () => {}; } },
		effect: (fn) => { registeredEffect = fn; },
		get: () => undefined,
		logger: undefined
	};
	const qfile = path.join(os.tmpdir(), "dshbw-qwen-int-" + process.pid + ".json");
	fs.writeFileSync(qfile, JSON.stringify({
		generatedAtMsk: "18.12.2026, 16:49",
		bill: { month: "2026-12", usd: 40.811, rub: 3399 },
		debt: { rub: 0 },
		todayBill: { rub: 18 },
		yesterdayBill: { rub: 908 }
	}), "utf8");
	try {
		apply(ctx, { spendDbPath: path.join(os.tmpdir(), "no-such-spend-" + process.pid + ".sqlite"), qwenDataFile: qfile, qwenDataUrl: "" });
		assert.equal(routes.length, 5);
		const route = routes.find((r) => r.path === API.todayCost);
		const res = { status: 0, body: "", writeHead(s) { this.status = s; }, end(b) { this.body = String(b); } };
		await route.handler({ method: "GET", socket: { remoteAddress: "127.0.0.1" }, url: "/api/dsh-balance/today-cost" }, res);
		const body = JSON.parse(res.body);
		assert.equal(res.status, 502, "без индекса DeepSeek маршрут отвечает 502");
		assert.equal(body.qwen?.billRub, 3399, "строка Qwen приезжает и в ошибке");
	} finally {
		globalThis.fetch = prevFetch;
		try { const cleanup = registeredEffect?.(); if (typeof cleanup === "function") cleanup(); } catch { /* */ }
		try { fs.rmSync(qfile, { force: true }); } catch { /* */ }
	}
});

const USAGE_V2 = `CREATE TABLE usage (
	file TEXT NOT NULL, seq INTEGER NOT NULL, session TEXT NOT NULL, time INTEGER NOT NULL,
	model TEXT NOT NULL, provider TEXT NOT NULL DEFAULT '',
	input INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL, output INTEGER NOT NULL,
	PRIMARY KEY (file, seq)
)`;

await check("isDeepSeekSpendRow: deepseek по провайдеру да, qwen/ollama/default нет", () => {
	assert.equal(isDeepSeekSpendRow({ model: "deepseek-flash", provider: "deepseek-account" }), true);
	assert.equal(isDeepSeekSpendRow({ model: "deepseek-v4-pro", provider: "deepseek-official" }), true);
	assert.equal(isDeepSeekSpendRow({ model: "qwen3.8-flash", provider: "qwen" }), false);
	assert.equal(isDeepSeekSpendRow({ model: "qwen3.5:9b-local", provider: "ollama" }), false);
	assert.equal(isDeepSeekSpendRow({ model: "default", provider: "" }), false);
	assert.equal(isDeepSeekSpendRow({ model: "deepseek-chat", provider: "" }), true);
});

await check("spendToday: в итог DeepSeek идут только DeepSeek-строки, Qwen мимо", async () => {
	const dbPath = path.join(os.tmpdir(), "dshbw-spend-v2-" + process.pid + ".sqlite");
	try {
		const db = new DatabaseSync(dbPath);
		db.exec(USAGE_V2);
		db.exec("PRAGMA user_version = 2");
		const ins = db.prepare("INSERT INTO usage (file, seq, session, time, model, provider, input, cache_read, cache_write, output) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
		const now = Date.now();
		ins.run("f\\session-a\\session.v4.jsonl.zstd", 1, "session-a", now, "deepseek-flash", "deepseek-account", 1000000, 0, 0, 10000);
		ins.run("f\\session-a\\session.v4.jsonl.zstd", 2, "session-a", now, "deepseek-v4-pro", "deepseek-official", 2000000, 500000, 0, 20000);
		ins.run("f\\session-a\\session.v4.jsonl.zstd", 3, "session-a", now, "qwen3.8-flash", "qwen", 9000000, 0, 0, 90000);
		ins.run("f\\session-a\\session.v4.jsonl.zstd", 4, "session-a", now, "qwen3.5:9b-local", "ollama", 800000, 0, 0, 8000);
		db.close();
		const res = await spendToday({ spendDbPath: dbPath }, "");
		assert.equal(res.ok, true, res.error);
		assert.equal(res.value.all.inputTokens, 1000000 + 2000000 + 500000);
		assert.equal(res.value.all.outputTokens, 30000);
		assert.ok(res.value.all.cost > 0);
	} finally {
		try { fs.rmSync(dbPath, { force: true }); } catch { /* */ }
	}
});

await check("spendToday: сессия в папке без префикса session- тоже находится", async () => {
	const dbPath = path.join(os.tmpdir(), "dshbw-spend-bare-" + process.pid + ".sqlite");
	try {
		const db = new DatabaseSync(dbPath);
		db.exec(USAGE_V2);
		db.exec("PRAGMA user_version = 2");
		const ins = db.prepare("INSERT INTO usage (file, seq, session, time, model, provider, input, cache_read, cache_write, output) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
		const now = Date.now();
		const bare = "0b0a1207-aaaa-4bbb-8ccc-1234567890ab";
		ins.run("ws\\" + bare + "\\session.v4.jsonl.zstd", 1, bare, now, "deepseek-flash", "deepseek-account", 1000000, 0, 0, 5000);
		db.close();
		const res = await spendToday({ spendDbPath: dbPath }, bare);
		assert.equal(res.ok, true, res.error);
		assert.equal(res.value.workspace.inputTokens, 1000000);
		assert.ok(res.value.workspace.cost > 0, "рабочая область должна посчитаться по голому uuid");
	} finally {
		try { fs.rmSync(dbPath, { force: true }); } catch { /* */ }
	}
});

await check("spendToday: старый индекс без provider — ошибка, а не нули", async () => {
	const dbPath = path.join(os.tmpdir(), "dshbw-spend-v1-" + process.pid + ".sqlite");
	try {
		const db = new DatabaseSync(dbPath);
		db.exec("CREATE TABLE usage (file TEXT NOT NULL, seq INTEGER NOT NULL, session TEXT NOT NULL, time INTEGER NOT NULL, model TEXT NOT NULL, input INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL, output INTEGER NOT NULL, PRIMARY KEY (file, seq))");
		db.close();
		const res = await spendToday({ spendDbPath: dbPath }, "");
		assert.equal(res.ok, false);
		assert.match(res.error, /outdated/);
	} finally {
		try { fs.rmSync(dbPath, { force: true }); } catch { /* */ }
	}
});

// --- выбор кошелька: нулевой CNY не должен скрывать живые USD (20.12.2026) ---
await check("client displayBalance: CNY 0.00 + USD 21.96 → показывает USD, не ноль", async () => {
	const vm = await import("node:vm");
	let captured;
	const sandbox = {
		window: { __ModuleLoader__: { load: (m) => { captured = m; } } },
		fetch: async () => ({ ok: false }),
		console,
		setTimeout,
		clearTimeout
	};
	vm.runInNewContext(fs.readFileSync(path.join(root, "lib", "client.js"), "utf8"), sandbox);
	const stub = () => ({});
	const mod = captured.factory((name) => {
		if (name === "react/jsx-runtime") return { jsx: stub, jsxs: stub };
		if (name === "react-dom") return { createPortal: stub };
		if (name === "react") return { useState: () => [null, () => {}] };
		return {};
	});
	const chosen = mod.__displayBalance([
		{ currency: "CNY", total_balance: "0.00", granted_balance: "0.00", topped_up_balance: "0.00" },
		{ currency: "USD", total_balance: "21.96", granted_balance: "0.00", topped_up_balance: "21.96" }
	]);
	assert.equal(chosen.currency, "USD");
	assert.equal(chosen.total, 21.96);
	const zero = mod.__displayBalance([
		{ currency: "USD", total_balance: "0.00" },
		{ currency: "CNY", total_balance: "0.00" }
	]);
	assert.equal(zero.currency, "CNY");
});

// --- 27.12.2026: нижняя панель не подменяет юани долларами ---
await check("client formatBalanceFooter/daysLeftLabel: CNY считается по курсу CNY, USD — по курсу USD", async () => {
	const vm = await import("node:vm");
	let captured;
	const sandbox = {
		window: { __ModuleLoader__: { load: (m) => { captured = m; } } },
		fetch: async () => ({ ok: false }),
		console,
		setTimeout,
		clearTimeout
	};
	vm.runInNewContext(fs.readFileSync(path.join(root, "lib", "client.js"), "utf8"), sandbox);
	const stub = () => ({});
	const mod = captured.factory((name) => {
		if (name === "react/jsx-runtime") return { jsx: stub, jsxs: stub };
		if (name === "react-dom") return { createPortal: stub };
		if (name === "react") return { useState: () => [null, () => {}] };
		return {};
	});
	const rub = (n) => Math.round(n).toLocaleString("ru-RU") + " ₽";
	const cny = mod.__displayBalance([{ currency: "CNY", total_balance: "100.00" }]);
	const usd = mod.__displayBalance([{ currency: "USD", total_balance: "10.00" }]);
	assert.equal(mod.__formatBalanceFooter(cny), "¥100 ≈ " + rub(1216));
	assert.equal(mod.__formatBalanceFooter(usd), "$10 ≈ " + rub(813));
	assert.ok(!mod.__formatBalanceFooter(cny).includes("$"), "CNY не должен печататься как доллар");
	const noon = new Date(2026, 11, 27, 12, 0, 0);
	assert.equal(mod.__daysLeftLabel(cny, 1, noon), "хватит ~50 дн");
	assert.equal(mod.__daysLeftLabel(usd, 1, noon), "хватит ~33 дн");
	assert.equal(mod.__daysLeftLabel(cny, 0, noon), "");
});

// --- T329 (25.12.2026): строка Qwen показывает долг (debt), а не счёт за месяц (bill) ---
await check("qwenMoneyFromData: отдаёт debt.usd/debt.rub и отдельно bill; клиент qwenMain показывает долг", async () => {
	const qd = qwenMoneyFromData({
		generatedAtMsk: "25.12.2026, 16:39",
		bill: { month: "2026-12", usd: 50.047, rub: 4106 },
		debt: { usd: 61.01, rub: 5006, source: "balance" },
		todayBill: { rub: 491, usd: 5.987, since: "2026-12-24 23:34" },
		balance: { availableUsd: -61.01 }
	});
	assert.equal(qd.debtUsd, 61.01);
	assert.equal(qd.debtRub, 5006);
	assert.equal(qd.debtSource, "balance");
	assert.equal(qd.billUsd, 50.047);
	assert.equal(qd.billRub, 4106);

	const vm = await import("node:vm");
	let captured;
	const sandbox = {
		window: { __ModuleLoader__: { load: (m) => { captured = m; } } },
		fetch: async () => ({ ok: false }),
		console,
		setTimeout,
		clearTimeout
	};
	vm.runInNewContext(fs.readFileSync(path.join(root, "lib", "client.js"), "utf8"), sandbox);
	const stub = () => ({});
	const mod = captured.factory((name) => {
		if (name === "react/jsx-runtime") return { jsx: stub, jsxs: stub };
		if (name === "react-dom") return { createPortal: stub };
		if (name === "react") return { useState: () => [null, () => {}] };
		return {};
	});
	const rub = (n) => Math.round(n).toLocaleString("ru-RU") + " ₽";
	assert.equal(mod.__qwenMain({ ...qd, at: "25.12.2026, 16:39" }), "−61.01 $ ≈ " + rub(5006), "долг из debt, не bill 50.05");
	assert.ok(!mod.__qwenMain({ ...qd }).includes("50.05"), "счёт за месяц не подставляется вместо долга");
	assert.equal(mod.__qwenMain({ debtUsd: 0, debtRub: 0, billUsd: 50.047, billRub: 4106 }), "долг 0 $");
	assert.equal(mod.__qwenMain({ billUsd: 40.811, billRub: 3399 }), "−40.81 $ ≈ " + rub(3399), "старые данные без debt.usd — прежний fallback на счёт");
	assert.equal(mod.__qwenMain(null), "—");
	const title = mod.__qwenTitle({ ...qd, at: "25.12.2026, 16:39", since: "2026-12-24 23:34" });
	assert.ok(title.includes("долг: −$61.01"), "в подсказке — долг: " + title);
	assert.ok(title.includes("минус баланса Alibaba, BSS"), "balance — прежняя подпись: " + title);
	const titleOut = mod.__qwenTitle({ ...qd, debtSource: "outstanding" });
	assert.ok(titleOut.includes("остаток к оплате по счёту Alibaba"), "outstanding — новая подпись: " + titleOut);
	assert.ok(!titleOut.includes("минус баланса Alibaba"), "outstanding не подписывается как минус баланса");
	assert.ok(title.includes("счёт Alibaba за 2026-12: $50.05"), "в подсказке — счёт за месяц: " + title);
	assert.ok(title.includes("потребление за месяц, не остаток к оплате"), "счёт подписан как потребление");
});

// --- T620/T621 (01.01.2027): цвет метки Qwen по статусу доступа balance.access ---
await check("qwenMoneyFromData: access из balance.access; клиент: красный/зелёный/серый + подсказка", async () => {
	const acc = { ok: false, status: 400, message: "Access denied", at: "2027-01-01T17:18:13.743Z" };
	assert.deepEqual(qwenMoneyFromData({ balance: { access: acc } }).access, acc);
	assert.equal(qwenMoneyFromData({ balance: { access: { ok: true } } }).access.ok, true);
	assert.equal(qwenMoneyFromData({ balance: { access: {} } }).access.ok, null, "access без ok → null (серый)");
	assert.equal(qwenMoneyFromData({}).access ?? null, null, "нет balance → access null");
	assert.equal(qwenMoneyFromData({ balance: { available: 0 } }).access ?? null, null, "нет access → null");
	const vm = await import("node:vm");
	let captured;
	const sandbox = {
		window: { __ModuleLoader__: { load: (m) => { captured = m; } } },
		fetch: async () => ({ ok: false }),
		console,
		setTimeout,
		clearTimeout
	};
	vm.runInNewContext(fs.readFileSync(path.join(root, "lib", "client.js"), "utf8"), sandbox);
	const stub = () => ({});
	const mod = captured.factory((name) => {
		if (name === "react/jsx-runtime") return { jsx: stub, jsxs: stub };
		if (name === "react-dom") return { createPortal: stub };
		if (name === "react") return { useState: () => [null, () => {}] };
		return {};
	});
	assert.equal(mod.__qwenAccessColor({ access: { ok: false } }), "#f87171", "доступ закрыт — красный");
	assert.equal(mod.__qwenAccessColor({ access: { ok: true } }), "#4ade80", "доступ есть — зелёный");
	assert.equal(mod.__qwenAccessColor({ access: { ok: null } }), "var(--dsw-alias-label-tertiary)", "ok=null — серый");
	assert.equal(mod.__qwenAccessColor({ access: {} }), "var(--dsw-alias-label-tertiary)", "старые данные без ok — серый");
	assert.equal(mod.__qwenAccessColor({ access: null, accessOk: true }), "var(--dsw-alias-label-tertiary)", "нет access — серый (даже если есть устаревшее поле)");
	assert.equal(mod.__qwenAccessColor(null), "var(--dsw-alias-label-tertiary)", "qwen=null — серый");
	const tClosed = mod.__qwenTitle({ access: acc });
	assert.ok(tClosed.includes("доступ к Qwen закрыт (400), проверка 01.01, 20:18"), "подсказка: закрыт/статус/время: " + tClosed);
	const tOpen = mod.__qwenTitle({ access: { ok: true, status: 200, at: "2027-01-01T17:18:13.743Z" } });
	assert.ok(tOpen.includes("доступ к Qwen есть (200), проверка 01.01, 20:18"), "подсказка: есть/статус/время: " + tOpen);
	assert.ok(!mod.__qwenTitle({ access: null }).includes("доступ к Qwen"), "без статуса подсказка без доступа");
	assert.ok(!mod.__qwenTitle({ access: { ok: null } }).includes("доступ к Qwen"), "ok=null — подсказка без доступа");
});

// --- поставляемый индексатор: локальный spend.sqlite на любой машине ---
await check("scripts/spend-index.mjs: zstd-лог → usage v2 (deepseek+qwen, provider из source)", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dshbw-index-"));
	try {
		const sessions = path.join(dir, "sessions");
		const sessDir = path.join(sessions, "--proj--", "session-abc");
		fs.mkdirSync(sessDir, { recursive: true });
		const log = path.join(sessDir, "session.v4.jsonl.zstd");
		const now = Date.now();
		const line1 = JSON.stringify({ type: "assistant/message", seq: 1, time: now - 1000, data: { usage: { inputTokens: 100, cacheReadTokens: 20, cacheWriteTokens: 5, outputTokens: 30 }, message: { source: { provider: "deepseek-account", model: "deepseek-flash" } } } });
		const line2 = JSON.stringify({ type: "assistant/message", seq: 2, time: now, data: { usage: { inputTokens: 50, cacheReadTokens: 0, outputTokens: 10 }, message: { source: { provider: "qwen", model: "qwen3.8-flash" } } } });
		fs.writeFileSync(log, Buffer.concat([zlib.zstdCompressSync(Buffer.from(line1 + "\n")), zlib.zstdCompressSync(Buffer.from(line2 + "\n"))]));
		const dbPath = path.join(dir, "spend.sqlite");
		const script = path.join(root, "scripts", "spend-index.mjs");
		const run = () => {
			const r = spawnSync(process.execPath, [script, "--sessions", sessions, "--db", dbPath], { encoding: "utf8" });
			assert.equal(r.status, 0, r.stderr || r.stdout);
			return JSON.parse(r.stdout.trim().split("\n").pop());
		};
		const first = run();
		assert.equal(first.ok, true);
		assert.equal(first.files, 1);
		assert.equal(first.rows, 2);
		const db = new DatabaseSync(dbPath, { readOnly: true });
		assert.equal(db.prepare("PRAGMA user_version").get().user_version, 2);
		const rows = db.prepare("select session, model, provider, input, output from usage order by seq").all();
		assert.equal(rows.length, 2);
		assert.equal(rows[0].model, "deepseek-flash");
		assert.equal(rows[0].provider, "deepseek-account");
		assert.equal(rows[1].model, "qwen3.8-flash");
		assert.equal(rows[1].provider, "qwen");
		assert.equal(rows[1].session, "session-abc");
		db.close();
		const second = run();
		assert.equal(second.ok, true);
		assert.equal(second.skipped, 1);
		assert.equal(second.rows, 0);
	} finally {
		try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* */ }
	}
});

// --- итог ---
console.log("");
console.log("итого: " + passed.length + " ok, " + failed.length + " fail");
if (failed.length) {
	console.log("провалились: " + failed.join("; "));
	process.exit(1);
}
