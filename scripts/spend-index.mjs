#!/usr/bin/env node
/**
 * spend-index.mjs — локальный SQLite-индекс расхода DeepSeek для dsh-balance-widget-fx.
 *
 * Поставляется вместе с плагином, чтобы на любой машине (не только AORUS) можно было
 * завести свой spend.sqlite. Логи сессий локальные у каждой машины — индекс тоже
 * локальный; AORUS-индекс другим машинам не подходит.
 *
 * Что делает: читает ТОЛЬКО локальные логи DSH (~/.dsh/sessions/**.session.v4.jsonl.zstd
 * и .jsonl), берёт события assistant/message с usage и пишет в SQLite таблицу usage
 * схемы v2 (file, seq, session, time, model, provider, input, cache_read, cache_write,
 * output; PRAGMA user_version=2). Модель/провайдер — из data.message.source.
 * Инкрементально: по каждому zstd-логу помнит size/mtime/offset и разбирает только новые
 * кадры; переписанный лог пересобирает. Модель не вызывает, токенов 0, в host-потоке
 * DSH не работает — запускается по таймеру (5–10 минут) или вручную.
 *
 * Использование:
 *   node scripts/spend-index.mjs [--db <путь к spend.sqlite>] [--sessions <папка логов>]
 *   node scripts/spend-index.mjs --help
 * По умолчанию: логи $DSH_HOME/sessions (или ~/.dsh/sessions), база $DSH_HOME/spend.sqlite
 * (или ~/.dsh/spend.sqlite). Можно задать окружением: DSH_HOME, DSH_SESSIONS_DIR, SPEND_DB.
 *
 * Важно: для другой машины в профиле DSH (cordis.patch.yml) укажите тот же путь в
 * balance-widget-fx.config.spendDbPath. Проверка: GET /api/dsh-balance/today-cost
 * должен отвечать 200 и содержать all.cost > 0. Скрипт использует node:sqlite и
 * встроенный zstd из Node (>=22.15 / >=24), внешние пакеты не нужны.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';

const INDEX_VERSION = 2;
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

function arg(name) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 && process.argv[i + 1] && !String(process.argv[i + 1]).startsWith('--') ? process.argv[i + 1] : undefined;
}
if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log('node scripts/spend-index.mjs [--db <spend.sqlite>] [--sessions <папка логов DSH>]');
  console.log('По умолчанию: $DSH_HOME/sessions → $DSH_HOME/spend.sqlite ($DSH_HOME, иначе ~/.dsh).');
  process.exit(0);
}

const HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const SESSIONS = path.resolve(arg('sessions') || process.env.DSH_SESSIONS_DIR || path.join(HOME, 'sessions'));
const DB_PATH = path.resolve(arg('db') || process.env.SPEND_DB || path.join(HOME, 'spend.sqlite'));

function openDb() {
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  const db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 10000');
  db.exec(`
    CREATE TABLE IF NOT EXISTS usage (
      file TEXT NOT NULL,
      seq INTEGER NOT NULL,
      session TEXT NOT NULL,
      time INTEGER NOT NULL,
      model TEXT NOT NULL,
      provider TEXT NOT NULL DEFAULT '',
      input INTEGER NOT NULL,
      cache_read INTEGER NOT NULL,
      cache_write INTEGER NOT NULL,
      output INTEGER NOT NULL,
      PRIMARY KEY (file, seq)
    );
    CREATE INDEX IF NOT EXISTS idx_usage_time ON usage(time);
    CREATE INDEX IF NOT EXISTS idx_usage_session ON usage(session);
    CREATE TABLE IF NOT EXISTS spend_files (
      file TEXT PRIMARY KEY,
      size INTEGER NOT NULL,
      mtime_ms INTEGER NOT NULL,
      offset INTEGER NOT NULL
    );
  `);
  // Старый индекс без provider (все model='default') нельзя починить на месте — пересеваем usage.
  const cols = db.prepare('PRAGMA table_info(usage)').all().map((c) => c.name);
  if (!cols.includes('provider')) {
    db.exec('DROP TABLE usage');
    db.exec(`CREATE TABLE usage (
      file TEXT NOT NULL, seq INTEGER NOT NULL, session TEXT NOT NULL, time INTEGER NOT NULL,
      model TEXT NOT NULL, provider TEXT NOT NULL DEFAULT '',
      input INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL, output INTEGER NOT NULL,
      PRIMARY KEY (file, seq)
    )`);
    db.exec('CREATE INDEX IF NOT EXISTS idx_usage_time ON usage(time)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_usage_session ON usage(session)');
    db.exec('DELETE FROM spend_files');
  }
  db.exec(`PRAGMA user_version = ${INDEX_VERSION}`);
  return db;
}

function parseEvent(o, events) {
  if (!o || o.type !== 'assistant/message' || !o.time) return;
  const u = o.data && o.data.usage;
  if (!u) return;
  const message = (o.data && o.data.message) || {};
  const source = message.source || {};
  events.push({
    seq: Number.isFinite(o.seq) ? o.seq : -1,
    time: o.time,
    model: String(source.model || (o.data && o.data.model) || 'default'),
    provider: String(source.provider || ''),
    input: Number(u.inputTokens || 0),
    cacheRead: Number(u.cacheReadTokens || 0),
    cacheWrite: Number(u.cacheWriteTokens || 0),
    output: Number(u.outputTokens || 0),
  });
}

/** Разобрать буфер с zstd-кадрами с начала; вернуть события и смещение после целого кадра. */
function parseFrames(buf) {
  const events = [];
  let p = 0;
  let end = 0;
  while (p <= buf.length - 4) {
    const s = buf.indexOf(MAGIC, p);
    if (s < 0) break;
    let e = buf.indexOf(MAGIC, s + 4);
    let consumed = false;
    while (true) {
      const stop = e < 0 ? buf.length : e;
      let text;
      try {
        text = zlib.zstdDecompressSync(buf.subarray(s, stop)).toString('utf8');
      } catch {
        if (e < 0) break; // недописанный хвост — дочитаем в следующий запуск
        e = buf.indexOf(MAGIC, e + 4);
        continue;
      }
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        let o;
        try { o = JSON.parse(line); } catch { continue; }
        parseEvent(o, events);
      }
      end = stop;
      consumed = true;
      break;
    }
    if (!consumed) break;
    p = end;
  }
  return { events, end };
}

/** Разобрать обычный (несжатый) JSONL-лог целиком. */
function parsePlain(text) {
  const events = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    parseEvent(o, events);
  }
  return events;
}

function walk(dir, depth = 0, out = []) {
  if (depth > 8) return out;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, depth + 1, out);
    else if (/^session\..*\.jsonl(\.zstd)?$/.test(e.name)) out.push(full);
  }
  return out;
}

function main() {
  if (typeof zlib.zstdDecompressSync !== 'function') {
    throw new Error('Node без встроенного zstd — нужен Node >=22.15 или >=24');
  }
  const db = openDb();
  const getMeta = db.prepare('SELECT size, mtime_ms, offset FROM spend_files WHERE file = ?');
  const putMeta = db.prepare('INSERT INTO spend_files (file, size, mtime_ms, offset) VALUES (?, ?, ?, ?) ON CONFLICT(file) DO UPDATE SET size=excluded.size, mtime_ms=excluded.mtime_ms, offset=excluded.offset');
  const delMeta = db.prepare('DELETE FROM spend_files WHERE file = ?');
  const delUsage = db.prepare('DELETE FROM usage WHERE file = ?');
  const ins = db.prepare('INSERT OR IGNORE INTO usage (file, seq, session, time, model, provider, input, cache_read, cache_write, output) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const stats = { ok: true, db: DB_PATH, sessions: SESSIONS, files: 0, skipped: 0, appended: 0, rebuilt: 0, rows: 0 };
  const seen = new Set();
  for (const file of walk(SESSIONS)) {
    stats.files++;
    const session = path.basename(path.dirname(file));
    let st;
    try { st = fs.statSync(file); } catch { continue; }
    const mtime = Math.trunc(st.mtimeMs);
    const prev = getMeta.get(file);
    const isZstd = file.endsWith('.zstd');
    seen.add(file);
    if (prev && prev.size === st.size && prev.mtime_ms === mtime) { stats.skipped++; continue; }

    let events = [];
    let nextOffset = 0;
    try {
      if (isZstd) {
        let start = 0;
        if (prev && prev.offset <= st.size && st.size >= prev.size) {
          start = prev.offset;
          if (start > 0) stats.appended++;
        } else if (prev) {
          delUsage.run(file);
          stats.rebuilt++;
        }
        const len = st.size - start;
        const buf = Buffer.alloc(len);
        const fd = fs.openSync(file, 'r');
        try { fs.readSync(fd, buf, 0, len, start); } finally { fs.closeSync(fd); }
        const parsed = parseFrames(buf);
        events = parsed.events;
        nextOffset = start + parsed.end;
      } else {
        // Обычный .jsonl читаем целиком и заменяем строки этого файла.
        if (prev) delUsage.run(file);
        events = parsePlain(fs.readFileSync(file, 'utf8'));
        nextOffset = st.size;
      }
    } catch {
      // файл мог дописываться/переписываться в момент чтения — попробуем на следующем запуске
      continue;
    }

    let added = 0;
    db.exec('BEGIN');
    try {
      if (isZstd && prev && !(prev.offset <= st.size && st.size >= prev.size)) { /* уже очищено выше */ }
      for (const ev of events) {
        if (ev.seq < 0) continue;
        const r = ins.run(file, ev.seq, session, ev.time, ev.model, ev.provider, ev.input, ev.cacheRead, ev.cacheWrite, ev.output);
        if (r.changes) added++;
      }
      putMeta.run(file, st.size, mtime, nextOffset);
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* */ }
      continue;
    }
    stats.rows += added;
    seen.add(file);
  }
  for (const row of db.prepare('SELECT file FROM spend_files').all()) {
    if (!seen.has(row.file)) { delUsage.run(row.file); delMeta.run(row.file); }
  }
  stats.totalUsageRows = db.prepare('SELECT COUNT(*) AS n FROM usage').get().n;
  db.close();
  console.log(JSON.stringify(stats));
}

try {
  main();
} catch (e) {
  console.log(JSON.stringify({ ok: false, db: DB_PATH, sessions: SESSIONS, error: String((e && e.message) || e) }));
  process.exit(1);
}
