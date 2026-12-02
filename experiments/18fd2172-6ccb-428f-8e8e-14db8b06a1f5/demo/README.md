# Локальное HTTP-демо подтверждаемого FastMCP

Этот каталог — автономный эксперимент. Fake — **ручные фикстуры ответов**, live — отдельный backend-вызов модели. Опубликованного URL и свидетельства живого вывода плана пока нет. Полный метод и ограничения: [PROTOTYPE.md](../PROTOTYPE.md).

## Автоматические проверки

Из корня репозитория:

```sh
docker build --file experiments/18fd2172-6ccb-428f-8e8e-14db8b06a1f5/demo/Dockerfile.check --tag confirmed-shop-experiment-check experiments/18fd2172-6ccb-428f-8e8e-14db8b06a1f5 && docker run --rm --init --network none confirmed-shop-experiment-check
```

Это точная команда `reproduce-http-mcp-experiment` из manifest. Внешнему runner нужны только Docker CLI и работающий daemon, при холодной сборке — сеть. Не нужны host Python, Node.js, curl или wget. `Dockerfile.check` содержит Python 3.12.12, uv 0.9.13 и все тестовые/HTTP/MCP-зависимости из `uv.lock`; установка выполняется при сборке через `uv sync --frozen`. `check.sh` запускает установленный Python внутри образа, без bootstrap и загрузок. Ошибки сборки и pytest не подавляются.

Проверка идёт как UID 10001, без внешней сети, volumes и ключей. Реальные HTTP/MCP-серверы используют loopback внутри контейнера и останавливаются автоматически. Образ проверки отличается от публикуемого HTTP-образа `Dockerfile`: обязательная команда заканчивается, не оставляя сервер. Результат см. в [PROTOTYPE.md](../PROTOTYPE.md).

## Необязательный локальный запуск

Для необязательного host-запуска с отдельно установленным uv 0.9.13 и Python 3.12.12 (из корня):

```sh
DEMO=experiments/18fd2172-6ccb-428f-8e8e-14db8b06a1f5/demo
uv sync --project "$DEMO" --python 3.12.12 --frozen
"$DEMO/.venv/bin/uvicorn" --app-dir "$DEMO" app:app --host 0.0.0.0 --port 8080 --no-access-log
```

Открыть `http://localhost:8080`. Завершить Ctrl+C. Ровно один worker; дополнительная БД или volume не нужны. Окружение `EXPERIMENT_TEST_CONTROLS` не задавать: оно включает маршруты инъекции неисправностей только для тестов.

Для Docker (не выполнялось в этом прогоне):

```sh
DEMO=experiments/18fd2172-6ccb-428f-8e8e-14db8b06a1f5/demo
docker build -t confirmed-shop-experiment "$DEMO"
docker run --rm --name confirmed-shop-experiment -p 127.0.0.1:8080:8080 confirmed-shop-experiment
```

Отдельно остановить `docker stop confirmed-shop-experiment`. Образ содержит uvicorn, слушает **0.0.0.0:8080**, UID:GID **10001:10001**, health **GET /health → 200**. Без дополнительных сервисов, persistent volumes и обязательных секретов. Демо содержит публичную консоль интегратора и синтетические данные; производственная авторизация не реализована.

Все данные в памяти, а не долговременной БД: при перезапуске пропадают сессии, заказы, резервы, лимиты генерации, планы и журналы. Перед остановкой можно скачать оригиналы планов/отчёт. В основном продукте предполагается PostgreSQL, который здесь не нужен.

## Ручной сценарий

1. Выбрать A и Fake, нажать «Подготовить план». Прочитать предлагаемые соответствия, поля, предупреждения и digest. Статус остаётся без активной версии.
2. Нажать «Подтвердить эту версию». Найти пиццу, выбрать Маргариту regular × 1. Найти квас, выбрать хлебный regular × 1.
3. Подготовить заказ. Сервер возвращает **57000 копеек / 570.00 RUB**, статус reserved, позиции резерва. Прочитать заказ. Отменить; статус cancelled, остаток восстановлен. «Повторить последний вызов» использует тот же идентификатор.
4. Выбрать B, подготовить новый план: старая активная версия остаётся активной до подтверждения B. В B показать два шага `calculate_estimate` → `allocate_estimate` и ссылку estimate_key. После подтверждения повторить сценарий.
5. Скачать подтверждённую конфигурацию и отчёт. В журнале UI канал demo_http; отдельные автоматические MCP-запуски используют mcp_http. В HTTP-демо журнал MCP пуст, пока настоящий MCP-клиент не обращался к серверу.
6. Для проверки владения открыть приватное окно: это другая покупательская сессия; чужой order_id не принимается инструментом get_order/cancel_order, экспорт результатов ограничен текущим покупателем.

На запуск можно сделать **три новых запроса генерации суммарно**. Повтор идентичного запроса возвращает сохранённый результат. Для чистого прогона перезапустить процесс; это удаляет всё состояние. Fake A + Fake B оставляют одно место для Live. Ошибки тоже кэшируются и расходуют лимит.

## Живая LLM — только явное действие оператора

Установить на backend `LLM_API_KEY`, `LLM_BASE_URL`, `LLM_MODEL`. Допустимый альтернативный источник ключа — **DEEPSEEK_API_KEY**, если LLM_API_KEY отсутствует. По умолчанию URL `https://api.deepseek.com/v1`, модель `deepseek-chat`; поддерживается совместимый POST `/chat/completions`, JSON response_format. Не помещать ключ в браузер или URL и не сохранять его в репозитории. Ошибки провайдера возвращаются без тел/заголовков; usage содержит только известные числовые счётчики.

Локальный процесс наследует серверное окружение. Для контейнера при уже заданных переменных окружения:

```sh
docker run --rm --name confirmed-shop-experiment -p 127.0.0.1:8080:8080 \
  --env LLM_API_KEY --env LLM_BASE_URL --env LLM_MODEL confirmed-shop-experiment
```

Для альтернативного ключа заменить `--env LLM_API_KEY` на `--env DEEPSEEK_API_KEY`. Никаких значений ключей в командах нет. После запуска оператор выбирает **Live** в UI и нажимает «Подготовить план». Сервер не обращается к модели при запуске. Просмотреть вывод, подтвердить конкретную версию, выполнить сценарий, скачать отчёт. Без ключа ожидается явная ошибка **422**, не fake-fallback.

На URL демо, предоставленном оператором публикации, HTTP-проверку можно сделать так (пример использует локальный адрес; заменить только DEMO_URL):

```sh
DEMO_URL=http://localhost:8080
curl --fail --max-time 10 "$DEMO_URL/health"
curl --fail --max-time 10 -c /tmp/confirmed-demo.cookies \
  -H 'X-Demo-Action: 1' -X POST "$DEMO_URL/sessions/integrator"
curl --fail --max-time 10 -b /tmp/confirmed-demo.cookies -c /tmp/confirmed-demo.cookies \
  -X POST "$DEMO_URL/sessions/buyer"
curl --fail --max-time 75 -b /tmp/confirmed-demo.cookies \
  -H 'X-Demo-Action: 1' -H 'Content-Type: application/json' \
  -d '{"variant":"B","mode":"live"}' "$DEMO_URL/integrations/generate"
curl --fail --max-time 10 -b /tmp/confirmed-demo.cookies \
  "$DEMO_URL/exports/report" -o /tmp/confirmed-demo-report.json
```

Ответ генерации — предложение, не активация. Подтверждение требует POST `/integrations/{id}/confirm` с ровно `plan_digest` и `openapi_hash` просмотренной версии и интеграторской cookie/заголовком. Не заменять просмотр слепым подтверждением в скрипте. После подтверждения доступен `/exports/configuration`. Удалить cookie-файл по окончании: `rm -f /tmp/confirmed-demo.cookies`. Выданный mcp_bearer — покупательский токен сессии, не ключ модели; передавать его только MCP-клиенту через Authorization: Bearer по `/mcp/`.

Отчёт указывает mode/model, ID и hashes, mapping, условия, неподдержанные возможности, числовой usage, ошибки/длительность/число HTTP-попыток, протокольные tools/list и tools/call и HTTP-шаги исполнителя. `live_executed` означает, что адаптер получил completion от провайдера; успешность схемы отдельно определяется errors/plan_digest. Отказ до completion остаётся live_executed=false; http_attempts показывает, обращался ли адаптер к провайдеру. Автоматические provider-моки в тестах не являются живой моделью.

Мы не публиковали демо, не запускали реальную модель и не выполняли реальные платежи/возвраты. Браузерная визуальная/клавиатурная проверка также не выполнялась. При source review не делать из этого положительный результат C01/C06.
