# Адресная проверка origin в MCP-демо

## Метод и причина

Orchestra опубликовала `prototype/f4a2a2aa-ffbe-40ea-ae3b-d3b9c2a79472` с исходным SHA `62b88b390750a11b303a39e37b212899a5005397`. Ветка публикации `demo/demo-51ae5c556c4d5626b9a9205c6237ea35` на SHA `5425b3faf3749cc1b68860a81471e33e3c92d195` добавила Deployment, Service и HTTPRoute. Deployment указывает на образ с digest `sha256:d8037dd78715ad07edf5bd524c236f05530a7cce7b357c0d8de64a3786fdff34`. SHA-256 публичного `app.js` совпал с исходником публикации.

Публичный `GET /health` вернул 200 через Envoy. `POST /sessions/buyer` с `Origin: https://demo-51ae5c556c4d5626b9a9205c6237ea35.demo.faberge-eggs.ru` вернул 403 и `{"detail":"cross-origin mutation rejected"}`. Контрольный запрос по тому же HTTPS URL с `Origin: http://demo-51ae5c556c4d5626b9a9205c6237ea35.demo.faberge-eggs.ru` вернул 200. Эти ответы подтверждают, что middleware использовало HTTP-схему и публичный Host. Точные значения сырых `Forwarded` и `X-Forwarded-*` в Pod не измерены.

Frontend отправляет POST на относительный `/sessions/buyer`. Создание buyer-сессии не требует входа или cookie. Запрос отклонялся раньше обработчика, в middleware `boundaries`. Dockerfile запускает Uvicorn с `--no-proxy-headers`, а у опубликованного Deployment отсутствовал `PUBLIC_ORIGIN`. Поэтому проверка сравнивала внешний HTTPS Origin с внутренним HTTP `request.base_url`.

Kustomize берёт `spec.hostnames[0]` из HTTPRoute и подставляет его в `PUBLIC_ORIGIN=https://<hostname>` в Deployment. Проверка мутаций использует этот origin. Buyer cookie получает `Secure`, `HttpOnly` и `SameSite=Strict`. Повторный POST с действующей cookie возвращает тот же buyer bearer. При отсутствии cookie или после сброса состояния процессом выдаётся новая сессия. Операторские операции требуют отдельной авторизации. Uvicorn игнорирует forwarded-заголовки.

## Воспроизведение

Предпосылки: Docker CLI и daemon с доступом к базовым образам и зависимостям при сборке. Python и Node.js на хосте не требуются: обе проверки запускаются в контейнерах без внешней сети. Команды из корня:

```sh
docker build --file experiments/a55b24c6-d3c8-4267-8632-a1417dce171b/demo/Dockerfile.check --tag origin-repair-check experiments/a55b24c6-d3c8-4267-8632-a1417dce171b && docker run --rm --init --network none origin-repair-check
docker build --file experiments/a55b24c6-d3c8-4267-8632-a1417dce171b/demo/Dockerfile.ui --tag origin-repair-ui-check experiments/a55b24c6-d3c8-4267-8632-a1417dce171b && docker run --rm --init --network none origin-repair-ui-check
```

Python-тест также запускает локальный TLS reverse proxy с временным самоподписанным сертификатом и реальный HTTP backend; другой тест моделирует HTTP backend и заголовки прокси на ASGI-границе, проверяет 200 и buyer cookie, чужой origin, поддельные заголовки, права и некорректную конфигурацию. Исходные HTTP/MCP-тесты проверяют в том числе изоляцию заказов и права оператора. Node-тест исполняет настоящий frontend с моделями DOM/fetch, включая ошибку и повтор. Это не проверка публичного TLS Gateway и не реальный браузер.

Предыдущая локальная проверка: Docker-проверка — 73 passed, 3 предупреждения устаревших библиотек; Node-проверка на хосте — PASS. Отдельно образ демо собран и проверен: UID 10001, `/health` возвращает 200. Новые тесты добавлены после исправления; предварительный RED не проводился.

В попытке 1 обязательная UI-команда завершилась с `node: not found` в среде независимого воспроизведения. Это ошибка окружения проверки, а не отрицательный результат гипотезы. В попытке 2 тот же JavaScript-тест перенесён в `Dockerfile.ui` с Node.js 24.11.1, закреплённым digest образа. Контейнер работает от UID 10001, не запускает сервер и завершается после проверки; установка npm-зависимостей не нужна.

Локальные результаты попытки 2: обе обязательные команды выше завершились с кодом 0. Python-регрессии: **73 passed, 3 warnings** за 60,20 с, включая HTTP/MCP, локальный TLS proxy, origin и права покупателей. UI: **UI initialization failure and retry: PASS**. Дополнительно UI-команда повторена с PATH хоста, содержащим только Docker, без доступного `node`: PASS. Проверены структура YAML, однократное покрытие C01–C06 и уникальность имён команд. Контейнеры проверок завершены; сервер не оставлен работающим. Это результаты автора, а не независимого запуска Conductor.

Контекст сборки проверок — каталог эксперимента (без `/demo` в конце): `.dockerignore` внутри `demo` исключает `tests` для образа приложения. Изменять этот фильтр для UI-проверки не требуется.

После исправления Deployment контейнерный прогон дал **74 passed, 3 warnings**. TLS-тест проверил оба варианта запуска и повтор с действующей cookie. Проверка `ui-initialization` прошла в контейнере с Node.js 24.11.1. `kubectl kustomize` сформировал корректный origin для имени опубликованного демо и для пробного имени.

## Отдельная ручная проверка опубликованного HTTPS

Публичные запросы выше выполнены до применения исправления. Для выкладки оператору нужен Kubernetes-контекст к `orchestra-demos`. Команды из корня ветки исправления, в Bash:

```sh
ns=orchestra-demos
demo=demo-51ae5c556c4d5626b9a9205c6237ea35
manifests=.orchestra/demos/demo-51ae5c556c4d5626b9a9205c6237ea35/1
kubectl -n "$ns" get httproute "$demo"
kubectl -n "$ns" get pods -l "orchestra.io/demo=$demo" \
  -o 'jsonpath={range .items[*]}{.metadata.name}{"\t"}{.status.containerStatuses[0].imageID}{"\n"}{end}'
kubectl kustomize "$manifests"
kubectl diff -k "$manifests"
```

Проверьте, что diff добавляет `PUBLIC_ORIGIN` из HTTPRoute. Применение Deployment перезапускает Pod. Сессии и активный план хранятся в памяти. Если публикацией управляет Orchestra, внесите настройку в источник конфигурации, который она применяет. Для каждой новой публикации вычисляйте значение по её HTTPRoute. Применение манифеста из этой ветки:

```sh
kubectl apply -k "$manifests"
kubectl -n "$ns" rollout status "deployment/$demo" --timeout=120s
kubectl -n "$ns" exec "deployment/$demo" -c demo -- printenv PUBLIC_ORIGIN
```

Профиль `mcp-generator` передаёт `LLM_API_KEY` модели. Вход оператора дополнительно требует `INTEGRATOR_API_KEY` из отдельного Kubernetes Secret, настроенного через `env.valueFrom.secretKeyRef`. Для проверки buyer-сессии ключи не нужны.

После rollout выполните проверку с Bash, curl и jq. Временный каталог с cookie и ответами удаляется при выходе.

```sh
set -eu
route_host=$(kubectl -n "$ns" get httproute "$demo" -o 'jsonpath={.spec.hostnames[0]}')
origin="https://$route_host"
umask 077
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT

curl -fsS --max-time 15 "$origin/health"
curl -fsS --max-time 15 "$origin/" -o "$scratch/home.html"
buyer_post() {
  curl -sS --max-time 15 -H 'Content-Type: application/json' -H 'X-Demo-Action: 1' \
    --data '{}' "$@" "$origin/sessions/buyer"
}
test "$(buyer_post -H "Origin: $origin" -c "$scratch/cookies" -D "$scratch/headers" \
  -o "$scratch/first.json" -w '%{http_code}')" = 200
grep -Eiq '^set-cookie: buyer=.*; Secure' "$scratch/headers"
test "$(buyer_post -H "Origin: $origin" -b "$scratch/cookies" \
  -o "$scratch/repeat.json" -w '%{http_code}')" = 200
jq -es 'length == 2 and all(.[]; .role == "buyer" and (.mcp_bearer | length > 0))
  and .[0].mcp_bearer == .[1].mcp_bearer' "$scratch/first.json" "$scratch/repeat.json" >/dev/null
curl -fsS --max-time 15 -b "$scratch/cookies" "$origin/status" -o "$scratch/status.json"
test "$(buyer_post -H 'Origin: https://foreign.example' \
  -H 'Forwarded: proto=https;host=foreign.example' -H 'X-Forwarded-Proto: https' \
  -H 'X-Forwarded-Host: foreign.example' -b "$scratch/cookies" \
  -o "$scratch/foreign.json" -w '%{http_code}')" = 403
jq -e '.detail == "cross-origin mutation rejected"' "$scratch/foreign.json" >/dev/null
test "$(curl -sS --max-time 15 -b "$scratch/cookies" -H "Origin: $origin" \
  -H 'Content-Type: application/json' -H 'X-Demo-Action: 1' --data '{"variant":"A"}' \
  -o "$scratch/operator.json" -w '%{http_code}' "$origin/integrations/generate")" = 403
jq -e '.detail == "integrator console session required"' "$scratch/operator.json" >/dev/null
```

Откройте страницу в чистом профиле браузера. В Network первый `POST /sessions/buyer` должен вернуть 200 и установить `buyer` cookie, после него `GET /status` должен вернуть 200. Строка «Активная версия» должна появиться вместо «Подключение…». Перезагрузка страницы с действующей cookie должна снова завершить инициализацию.

## Ограничения

Rollout исправления и проверка браузера после него остаются за оператором. Локальный TLS-прокси использует самоподписанный сертификат. Приложение хранит состояние в одном процессе. Live-модель в этой диагностике не запускалась.
