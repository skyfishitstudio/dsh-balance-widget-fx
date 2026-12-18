# dsh-balance-widget-fx

Виджет баланса и расходов DeepSeek для DeepSeek Harness (DSH): карточка в подвале
левого сайдбара. Суммы в трёх валютах — **¥, $ и ₽**; видно остаток и сколько
потрачено за сегодня.

Версия: 0.12.0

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

Строка Qwen: `−39.07 $ ≈ 3 271 ₽` (месячный счёт Alibaba, знак «минус» — деньги к оплате) ·
`сегодня 18 ₽` · `вчера 908 ₽` — суммы BSS/сторожа, не оценки по логам. Если нет ни
локального файла, ни ответа портала — строка показывает «—», карточка DeepSeek работает.

## Индекс расхода (`spend.sqlite`)

Ведёт сторож (tools `spend-index.mjs`); таблица `usage(file, seq, session, time,
model, provider, input, cache_read, cache_write, output)`. `model`/`provider`
берутся из `data.message.source` события `assistant/message`. Индексируются все
`session.v4.jsonl.zstd`, в том числе в папках сессий без префикса `session-`
(просто UUID); при поиске по сессии учитываются оба имени каталога. Виджет
открывает базу только на чтение (`node:sqlite`, нужен Node ≥ 22.15 в рантайме
хоста) и считает цену строк тем же прайсом с пик/непик, что и раньше. Если файла
нет или путь пуст — маршруты стоимости отвечают ошибкой, карточка показывает «—».

## Маршруты (только loopback)

| маршрут | что отдаёт |
|---|---|
| `GET /api/dsh-balance/balance` | баланс аккаунта, `fx`, пороги |
| `GET /api/dsh-balance/last-cost` | стоимость последнего usage-ответа |
| `GET /api/dsh-balance/today-cost` | «сегодня» по рабочей области и по всем |
| `GET /api/dsh-balance/active-cost` | последний ответ, сегодня по сессии, пик/непик |
| `GET /api/dsh-balance/cost` | заглушка (legacy) |

## Требования

- DSH `>=0.1.2-rc.1 <0.4.0`
- Node `^22.19.0 || >=24.0.0` (нужен встроенный `node:sqlite`)

## Установка

```bash
dsh plugin --profile desktop add link:/путь/к/dsh-balance-widget-fx
```

После установки перезапустить DSH: клиентский бандл подхватывается только при старте.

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
