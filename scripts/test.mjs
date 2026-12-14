#!/usr/bin/env node
/**
 * Тесты dsh-balance-widget-fx — без DSH, без сети, без профиля.
 *
 *   node scripts/test.mjs
 *
 * Проверяем то, что легко сломать при переносе на другую машину:
 *   - маршруты API не переименованы (клиент ходит по строкам);
 *   - конфиг собирается с дефолтами, а qwenDataFile доходит до хоста как есть;
 *   - пустой qwenDataFile выключает блок Qwen и не ломает карточку;
 *   - разбор файла сторожа устойчив к мусору и отсутствию полей;
 *   - версия в package.json совпадает с версией в README.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { API, Config, inject, name, readQwenMoney } from "../lib/index.js";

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
	assert.equal(v.qwenDataFile, "");
	assert.equal(v.lowThreshold, 5);
	assert.equal(v.criticalThreshold, 1);
	assert.equal(v.balanceBaseURL, "https://api.deepseek.com");
});

await check("конфиг: qwenDataFile доходит до хоста без искажений", () => {
	const value = "D:\\Work\\expenses\\qwen\\data.json";
	assert.equal(Config["~standard"].validate({ qwenDataFile: value }).value.qwenDataFile, value);
});

await check("конфиг: пустой qwenDataFile не подменяется на чужой путь", () => {
	assert.equal(Config["~standard"].validate({ qwenDataFile: "" }).value.qwenDataFile, "");
});

// --- разбор данных сторожа ---
await check("readQwenMoney: пустой путь = блок выключен", async () => {
	assert.equal(await readQwenMoney(""), null);
	assert.equal(await readQwenMoney(undefined), null);
});

await check("readQwenMoney: читает счёт, долг и сутки", async () => {
	const file = path.join(os.tmpdir(), "dshbw-test-" + process.pid + ".json");
	fs.writeFileSync(file, JSON.stringify({
		generatedAtMsk: "11.12.2026, 20:21",
		bill: { month: "2026-12", usd: 20.037, rub: 1658 },
		debt: { rub: 0 },
		todayBill: { rub: 233, usd: 2.809, since: "2026-12-10 23:51" },
		yesterdayBill: { rub: 400, usd: 4.861 },
	}), "utf8");
	try {
		const q = await readQwenMoney(file);
		assert.equal(q.month, "2026-12");
		assert.equal(q.billUsd, 20.037);
		assert.equal(q.billRub, 1658);
		assert.equal(q.debtRub, 0);
		assert.equal(q.todayRub, 233);
		assert.equal(q.yesterdayRub, 400);
		assert.equal(q.yesterdayUsd, 4.861);
		assert.equal(q.since, "2026-12-10 23:51");
		assert.equal(q.at, "11.12.2026, 20:21");
	} finally {
		fs.unlinkSync(file);
	}
});

await check("readQwenMoney: битый файл не роняет карточку", async () => {
	const file = path.join(os.tmpdir(), "dshbw-broken-" + process.pid + ".json");
	fs.writeFileSync(file, "{ это не json", "utf8");
	try {
		assert.equal(await readQwenMoney(file), null);
	} finally {
		fs.unlinkSync(file);
	}
	assert.equal(await readQwenMoney(path.join(os.tmpdir(), "нет-такого-файла.json")), null);
});

await check("readQwenMoney: файл без полей отдаёт null-поля, а не падает", async () => {
	const file = path.join(os.tmpdir(), "dshbw-empty-" + process.pid + ".json");
	fs.writeFileSync(file, "{}", "utf8");
	try {
		const q = await readQwenMoney(file);
		assert.equal(q.billRub, null);
		assert.equal(q.debtRub, null);
		assert.equal(q.todayRub, null);
	} finally {
		fs.unlinkSync(file);
	}
});

// --- версия ---
await check("версия в package.json и README совпадает", () => {
	const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
	const readme = fs.readFileSync(path.join(root, "README.md"), "utf8");
	const m = readme.match(/Версия:\s*([0-9]+\.[0-9]+\.[0-9]+)/);
	assert.ok(m, "в README нет строки «Версия: x.y.z»");
	assert.equal(m[1], pkg.version);
});

// --- итог ---
console.log("");
console.log("итого: " + passed.length + " ok, " + failed.length + " fail");
if (failed.length) {
	console.log("провалились: " + failed.join("; "));
	process.exit(1);
}
