#!/bin/sh
set -eu
# Versioned strict schemas pinned to a repository commit, never mutable master.
schema='https://raw.githubusercontent.com/yannh/kubernetes-json-schema/e62c03bd5a52fd34ff6ac28d083e2a300e0ae7c1/{{.NormalizedKubernetesVersion}}-standalone-strict/{{.ResourceKind}}{{.KindSuffix}}.json'
validate() {
  kubeconform -strict -summary -exit-on-error -kubernetes-version 1.32.3 -schema-location "$schema" "$1"
}
for path in deploy/base deploy/overlays/demo; do
  kubectl kustomize "/workspace/$path" > /tmp/kustomized.yaml
  kubectl kustomize "/workspace/$path" > /tmp/repeated.yaml
  cmp /tmp/kustomized.yaml /tmp/repeated.yaml
  validate /tmp/kustomized.yaml
done
# Prove that validation rejects unknown fields, wrong types and unknown kinds.
for invalid in unknown-field wrong-type unknown-kind; do
  case "$invalid" in
    unknown-field) printf 'apiVersion: v1\nkind: Service\nmetadata: {name: invalid}\nspec: {invented: true}\n' ;;
    wrong-type) printf 'apiVersion: v1\nkind: Service\nmetadata: {name: invalid}\nspec: {ports: [{port: wrong}]}\n' ;;
    unknown-kind) printf 'apiVersion: v1\nkind: Invented\nmetadata: {name: invalid}\n' ;;
  esac > /tmp/invalid.yaml
  if validate /tmp/invalid.yaml > /tmp/invalid.log 2>&1; then
    echo "Strict schema check accepted $invalid" >&2
    exit 1
  fi
  case "$invalid" in
    unknown-field) grep -q "additionalProperties.*invented" /tmp/invalid.log ;;
    wrong-type) grep -q 'expected integer' /tmp/invalid.log ;;
    unknown-kind) grep -q 'could not find schema for Invented' /tmp/invalid.log ;;
  esac
done
echo 'Kustomize, Kubernetes 1.32.3 strict schemas and validator rejection checks pass'
