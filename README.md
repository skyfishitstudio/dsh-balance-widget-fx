# dsh-balance-widget-fx

Виджет баланса и расходов DeepSeek для DeepSeek Harness (DSH): карточка в подвале
левого сайдбара. Суммы в трёх валютах — **¥, $ и ₽**; видно остаток и сколько
потрачено за сегодня.

Версия: 0.13.5

Одна карточка в подвале сайдбара — две строки: DeepSeek и Qwen (счёт Alibaba).
Блок Qwen возвращён в этот же плагин (0.12.0); отдельный `dsh-qwen-widget`
упразднён — на машинах, где он ещё включён, его нужно выключить.

Форк [dsh-balance-widget](https://github.com/LL-cmyk-so/dsh-balance-widget) 0.6.4
(лицензия MIT, автор оригинала — LL-cmyk-so). Исходники форка живут в `lib/*.js`
и правятся руками — сборки нет.

## Что отличается от оригинала

1. **Три валюты** — баланс, последний ответ, «сегодня», узкий футер сайдбара.
2. **Русский формат чисел** — десятичная запятая, разряды, отброшенные нули.
3. **Живые курсы** — раз в 6 часов с `open.er-api.com`; без сети — последний снимок.
4. **Стоимость — из SQLite-индекса расхода** (`spend.sqlite`), который ведёт
   сторож расхода. Виджет читает строки `usage` запросом и не распаковывает
   логи сессий (раньше один `/today-cost` разворачивал сотни мегабайт zstd и
   вешал хост). Учёт: строки `assistant/message` (API-вызовы); оценки
   web-поиска и компакции в индекс не входят. «Последний запрос» = цена
   последнего usage-ответа сессии (границ ходов в индексе нет).
   **Считается только DeepSeek:** строки с `provider` qwen/ollama/bitrix24 идут
   мимо. Нужен индекс версии 2 (колонка `provider`, `PRAGMA user_version = 2`);
   старый индекс плагин не читает — маршруты отвечают «spend index is outdated».
5. **Цвет уровня** (зелёный/жёлтый/красный) считается на клиенте по порогам
   `lowThreshold`/`criticalThreshold` от суммы баланса.
6. **Баланс** берётся у хостового сервиса `deepseekAccount` (тот же, что за
   «Настройки → Аккаунт»), а без него — с `api.deepseek.com/user/balance` по
   API-ключу из credentials/окружения.

## Конфиг

| ключ | тип | по умолчанию | что значит |
|---|---|---|---|
| `balanceBaseURL` | string | `https://api.deepseek.com` | база официального API баланса |
| `balanceApiKeyEnv` | string | `DEEPSEEK_API_KEY` | имя переменной/креденшела с ключом |
| `requestTimeoutMs` | number | `5000` | таймаут запроса баланса |
| `modelId` | string | `deepseek-v4-flash` | модель, по чьей цене считается стоимость |
| `lowThreshold` | number | `5` | ниже — предупреждение (жёлтый) |
| `criticalThreshold` | number | `1` | ниже — тревога (красный) |
| `spendDbPath` | string | `""` | путь к SQLite-индексу расхода (`spend.sqlite`); пусто — цифры стоимости недоступны |
| `qwenDataFile` | string | `""` | локальный JSON сторожа Qwen (AORUS: `D:\Work\expenses\qwen\data.json`); пусто — берётся URL |
| `qwenDataUrl` | string | `https://aorus.skyfish.ru/expenses/qwen/data.json` | общий JSON Qwen с портала, если локального файла нет (так работают офис и сервер без своего сторожа) |

Пример записи в `cordis.patch.yml` профиля:

```yaml
- id: balance-widget-fx
  name: "dsh-balance-widget-fx"
  config:
    spendDbPath: 'C:\Users\79222\Documents\deepseek-harness\default-workspace\projects\watchers\state\spend.sqlite'
    qwenDataFile: 'D:\Work\expenses\qwen\data.json'
```

Строка Qwen: `−17.36 $ ≈ 1 424 ₽` — текущий долг (неоплаченный остаток счёта Alibaba,
`debt.usd`/`debt.rub`: сторож берёт `Σ OutstandingAmount` из `QueryBillOverview`, при просрочке —
больший из `−AvailableAmount` и остатка; если `debt.usd` в данных нет — запасной вариант, счёт
за месяц) · `сегодня 491 ₽` · `вчера 53 ₽` — суммы BSS/сторожа, не оценки по логам. Счёт за месяц
(`bill.usd` — начислено за месяц) и время замера — в подсказке строки Qwen. Если нет ни
локального файла, ни ответа портала — строка показывает «—», карточка DeepSeek работает.
Метка «Qwen» окрашена по доступности (`data.json → balance.access.ok`): зелёная — модели
отвечают (`true`), красная — доступ закрыт (`false`), серая — статуса в данных нет (старая
версия data.json). `qwenMoneyFromData` пробрасывает `access: {ok, status, message, at}`;
в подсказке — «доступ к Qwen есть/закрыт (статус), проверка ДД.ММ, ЧЧ:ММ».

## Индекс расхода (`spend.sqlite`)

Ведёт сторож (tools `spend-index.mjs`); таблица `usage(file, seq, session, time,
model, provider, input, cache_read, cache_write, output)`. `model`/`provider`
берутся из `data.message.source` события `assistant/message`. Индексируются все
`session.v4.jsonl.zstd`, в том числе в папках сессий без префикса `session-`
(просто UUID); при поиске по сессии учитываются оба имени каталога. Виджет
открывает базу только на чтение (`node:sqlite`, нужен Node ≥ 22.15 в рантайме
хоста) и считает цену строк тем же прайсом с пик/непик, что и раньше. Если файла
нет или путь пуст — маршруты стоимости отвечают ошибкой, карточка показывает «—».

Для других машин в пакет входит локальный `scripts/spend-index.mjs` (см. раздел
«Локальный индекс на не-AORUS машине»): он пишет ту же схему v2 из локальных
логов `~/.dsh/sessions` этой машины.

## Маршруты (только loopback)

| маршрут | что отдаёт |
|---|---|
| `GET /api/dsh-balance/balance` | баланс аккаунта, `fx`, пороги |
| `GET /api/dsh-balance/last-cost` | стоимость последнего usage-ответа |
| `GET /api/dsh-balance/today-cost` | «сегодня» по рабочей области и по всем |
| `GET /api/dsh-balance/active-cost` | последний ответ, сегодня по сессии, пик/непик |
| `GET /api/dsh-balance/cost` | заглушка (legacy) |

## Требования

- DSH `>=0.1.2-rc.1 <0.4.0 || >=0.4.0-rc.1` — для 0.4.0-rc.1 и новее верхняя граница снята (0.13.3); совместимость с 0.4.0-rc.1 проверена на стенде
- Node `^22.19.0 || >=24.0.0` (нужен встроенный `node:sqlite`)

## Установка

```bash
dsh plugin --profile desktop add link:/путь/к/dsh-balance-widget-fx
```

На машинах из реестра — установка/обновление через plugin-updates (Verdaccio, тег
`next`). После установки/обновления перезагрузить плагин тумблером в «Плагинах»
(`plugin_manager set_plugin enabled:false → true`); перезапуск всего DSH не нужен.
Плагин `dsh-qwen-widget` с 0.12.0 упразднён — Qwen входит в эту же карточку;
если он ещё включён на машине, выключите его.

## Локальный индекс на не-AORUS машине (сервер, офис, отдельный ПК)

Логи сессий у каждой машины свои, поэтому AORUS-индекс другим не подходит — покажет
чужой расход. На каждой машине свой `spend.sqlite` из её логов. В пакете —
`scripts/spend-index.mjs`: модель не вызывает, токенов 0, в host-потоке DSH не
работает (запуск по таймеру/вручную), читает `assistant/message.data.usage`, модель
и провайдера берёт из `data.message.source`.

1. Первый запуск (по умолчанию логи `~/.dsh/sessions`, база `~/.dsh/spend.sqlite`;
   на Windows `%USERPROFILE%\.dsh\...`):

   ```bash
   node node_modules/dsh-balance-widget-fx/scripts/spend-index.mjs
   # или явно пути:
   node scripts/spend-index.mjs --sessions "$HOME/.dsh/sessions" --db "$HOME/.dsh/spend.sqlite"
   ```

   Скрипт печатает JSON `{ok,db,files,skipped,appended,rebuilt,rows,totalUsageRows}`.
   Поддерживаются `session.*.jsonl.zstd` и `session.*.jsonl`; zstd-логи читаются
   инкрементально (только новые кадры, переписанный лог пересобирается). Нужен Node
   `>=22.15` или `>=24` (встроенные zstd и `node:sqlite`). Переменные окружения
   `DSH_HOME`, `DSH_SESSIONS_DIR`, `SPEND_DB` поддерживаются, флаги `--db`,
   `--sessions` приоритетнее.
2. Пропишите тот же путь в профиле (`cordis.patch.yml` или панель настроек плагина),
   запись `id: balance-widget-fx`:

   ```yaml
   - id: balance-widget-fx
     name: "dsh-balance-widget-fx"
     config:
       spendDbPath: '/home/<user>/.dsh/spend.sqlite'   # Windows: 'C:\Users\<user>\.dsh\spend.sqlite'
   ```

   `qwenDataFile` задавать не обязательно: если его нет, строка Qwen берёт общий
   JSON с портала (`qwenDataUrl`). Если `spendDbPath` пуст или файла нет,
   `/api/dsh-balance/today-cost` отвечает 502 с подсказкой запустить
   `scripts/spend-index.mjs`, карточка показывает «—».
3. Таймер на 5 минут (вне host-потока DSH).

   **Linux, systemd --user:** скопируйте скрипт в `~/.dsh/bin/spend-index.mjs`.
   `~/.config/systemd/user/spend-index.service`:

   ```ini
   [Unit]
   Description=DSH spend index (local spend.sqlite)
   [Service]
   Type=oneshot
   ExecStart=/usr/bin/env node %h/.dsh/bin/spend-index.mjs --sessions %h/.dsh/sessions --db %h/.dsh/spend.sqlite
   Nice=19
   IOSchedulingClass=idle
   ```

   `~/.config/systemd/user/spend-index.timer`:

   ```ini
   [Unit]
   Description=Refresh DSH spend index every 5 min
   [Timer]
   OnCalendar=*:0/5
   Persistent=true
   [Install]
   WantedBy=timers.target
   ```

   Затем: `systemctl --user daemon-reload && systemctl --user enable --now spend-index.timer`.

   **Windows, Планировщик заданий (от имени пользователя):**

   ```powershell
   $node = (Get-Command node).Source
   $script = "C:\путь\к\dsh-balance-widget-fx\scripts\spend-index.mjs"
   $action = New-ScheduledTaskAction -Execute $node -Argument "`"$script`"" -WorkingDirectory (Split-Path $script)
   $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5)
   Register-ScheduledTask -TaskName "DSH spend index" -Action $action -Trigger $trigger -User $env:USERNAME
   ```

4. Проверка после настройки: `node scripts/spend-index.mjs` → `ok:true`,
   `totalUsageRows > 0`; `GET /api/dsh-balance/today-cost?session=<id>` → 200,
   `all.cost > 0` (и `workspace.cost` для текущей сессии); после правки
   `spendDbPath` перезагрузите плагин. Индекс хоста-сборщика (AORUS) для других
   машин не копировать.

## Проверка

```bash
node scripts/test.mjs          # без DSH и без сети
curl -s http://127.0.0.1:<порт>/api/dsh-balance/today-cost
```

Живой ответ должен содержать `workspace.cost` и `all.cost`.

## Ограничения

- Курсы берутся с публичного API, без ключа; при блокировке домена работают резервные
  константы, рублёвые суммы становятся приблизительными.
- Валюта отображения не настраивается: показываются все три сразу.
- «Хватит ~N дн» — оценка по сегодняшнему темпу (сегодня ÷ прошедшие часы), не прогноз.
- Стоимость считается по прайсу модели из `modelId`; при смене тарифа нужна правка.

## Лицензия

MIT. Текст лицензии и атрибуция оригинала — в `LICENSE` и `NOTICE`.

## Надёжность

Плагин не должен блокировать загрузку DSH: host-обработчики только читают готовый SQLite-индекс и JSON (с таймаутами), тяжёлую работу делает сторож вне GUI-потока; ошибки уходят в ответ маршрута и «—», а не исключением. Профиль править штатным `plugin_manager` (JSON без BOM). Разбор инцидентов 14.12.2026 и правила — `D:\Memory\knowledge\balance-widget-crash-analysis.md`.
