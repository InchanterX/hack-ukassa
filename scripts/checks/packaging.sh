#!/bin/sh
# Independent packaging evidence. No payment evidence, registry push or e2e suite.
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
cd "$root"
temporary=$(mktemp -d)
project="ukassa-packaging-$(basename "$temporary" | tr '[:upper:].' '[:lower:]-')"
phase=configuration
started=false
compose() { docker compose --project-directory "$root" -p "$project" -f "$root/compose.yaml" -f "$temporary/compose.yaml" "$@"; }
cleanup() {
  result=$?
  trap - EXIT
  if [ "$result" -ne 0 ]; then
    echo "Packaging failed in phase: $phase" >&2
    compose ps -a >&2 || :
  fi
  if [ "$started" = true ]; then
    if ! compose --profile check down --volumes --remove-orphans --timeout 30; then
      [ "$result" -ne 0 ] || result=1
    fi
  fi
  if docker container inspect "$project-scan" >/dev/null 2>&1; then
    if ! docker rm -f "$project-scan" >/dev/null; then
      [ "$result" -ne 0 ] || result=1
    fi
  fi
  rm -rf "$temporary"
  exit "$result"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
revision=$(git rev-parse HEAD)
app="ukassa-app:source-$revision"
fixtures="ukassa-fixtures:source-$revision"
cat > "$temporary/compose.yaml" <<EOF
services:
  app:
    image: $app
  migrations:
    image: $app
  store-a:
    image: $fixtures
  store-b:
    image: $fixtures
  model:
    image: $fixtures
  payment-mcp:
    image: $fixtures
  proxy:
    ports: !reset []
  checks:
    volumes: !override [packaging_node_modules:/workspace/node_modules]
  e2e:
    volumes: !override [public_ca:/ca:ro]
    tmpfs: [/workspace:exec]
volumes:
  packaging_node_modules:
EOF
compose --profile check config --quiet
tar --exclude=.git --exclude=.orchestra --exclude=node_modules --exclude=dist --exclude='.env*' --exclude=HANDOFF.md --exclude=coverage --exclude=playwright-report --exclude=test-results -cf "$temporary/source.tar" .
phase=static-contracts
started=true
compose --profile check run -T --rm --no-deps --entrypoint sh checks -ec '
  tar -xf - -C /workspace
  npm ci
  npm run generate
  exec npx --no-install vitest run dev/checks
' < "$temporary/source.tar"
phase=chart-kustomize-strict-schema
sh scripts/checks/render.sh
phase=clean-image-builds
compose build --no-cache --build-arg "SOURCE_REVISION=$revision" app store-a
phase=packaged-imports-and-secret-scan
sh scripts/checks/image-imports.sh "$app"
for image in "$app" "$fixtures"; do
  [ "$(docker image inspect --format '{{.Config.User}}' "$image")" = node ]
  docker run --rm --entrypoint node "$image" -e 'if(process.getuid()===0)process.exit(1)'
  docker run --rm --entrypoint node "$image" -e 'for(const [key,value] of Object.entries(process.env))if(/(?:PASSWORD|TOKEN|SECRET|API_KEY)$/.test(key)&&value)throw new Error(`Credential-bearing image environment: ${key}`)'
  [ "$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$image")" = "$revision" ]
  docker image inspect --format '{{json .Config.ExposedPorts}}' "$image" | grep -q '8080/tcp'
  docker image save "$image" > "$temporary/image.tar"
  docker run --rm -i --name "$project-scan" --memory 1g --entrypoint node "$app" -e "$(cat dev/checks/scan-image.cjs)" < "$temporary/image.tar"
done
phase=clean-compose-health-and-migrations
compose up -d --wait --wait-timeout 180 app proxy
# Reapplying the same-image migrations must be safe with the existing schema.
compose run -T --rm --no-deps migrations
phase=ui-api-mcp-and-fixtures
compose exec -T app node --input-type=module < dev/checks/runtime-packaging.mjs
phase=verified-node-and-browser-tls
compose --profile check run -T --rm --no-deps --entrypoint sh e2e -ec '
  tar -xf - -C /workspace
  exec sh dev/checks/browser-packaging.sh
' < "$temporary/source.tar"
phase=graceful-app-shutdown
container=$(compose ps -q app)
compose stop --timeout 30 app
[ "$(docker inspect --format '{{.State.ExitCode}}' "$container")" -eq 0 ]
echo "Packaging passed for source $revision; local images only. Integration e2e, release publication and rollout remain with their pipeline owners."
