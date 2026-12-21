#!/usr/bin/env bash
# Lints and renders the vlm-kp-adaptor Helm chart and checks the rules it must keep:
#   1. helm lint --strict passes with the default values and with the production example
#   2. the pod runs as non-root with a read-only root filesystem, no privilege escalation, every
#      capability dropped, the RuntimeDefault seccomp profile and no Kubernetes API token
#   3. EPISTEME_API_KEY comes from a secretKeyRef on secrets.name; ADAPTER_TOKEN too, optional
#   4. readiness is /ready and liveness is /health, on the named port
#   5. no render and no values file holds a Secret, a secret-named variable with a literal value
#      or a secret-looking string
#   6. an unset, empty or placeholder image tag fails the render, and so does an empty or non-https
#      episteme.base (the API key travels on every Episteme call); an HTTPS:// base in upper case renders
#   7. the optional parts: off by default; the production example renders the ExternalSecret and the
#      NetworkPolicy; an enabled NetworkPolicy without ingress peers, or an enabled ExternalSecret
#      without a store, fails the render
#   8. the request limits reach the pod as BUDGET_MS, BUILD_LIFETIME_MS, MAX_BUILDS,
#      EPISTEME_MAX_QUEUED and MAX_RESPONSE_BYTES, whole numbers
#   9. the trust bundle: off by default (no NODE_EXTRA_CA_CERTS, no trust volume or mount); with
#      trustBundle.configMapName set, the ConfigMap volume, a read-only mount at
#      /etc/vlm-kp-adaptor/trust and NODE_EXTRA_CA_CERTS pointing at its key, the hardening unchanged
#  10. two replicas by default, each with EPISTEME_CONCURRENCY 1, and no store, read by YAML structure: the
#      Deployment's own spec.replicas and the env of its vlm-kp-adaptor container. Self-tests show that a
#      forged annotation, a renamed or removed entry, a sidecar's entry, a second Deployment and stray text
#      fail it
# Needs helm on PATH: run it through devbox (devbox run -- scripts/check-chart.sh) or in the CI Helm
# image. Stops at the first failure with a non-zero exit.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CHART="${ROOT}/helm/vlm-kp-adaptor"
PROD_EXAMPLE="${CHART}/values-prod.example.yaml"
RELEASE="vlm-kp-adaptor"
NAMESPACE="vlm-kp-adaptor"
SECRET_NAME="vlm-kp-adaptor-secrets"
TEST_TAG="0.0.0-chart-check"
TEST_BASE="https://episteme.example.test/api/v1/knowledge"
TRUST_DIR="/etc/vlm-kp-adaptor/trust"
TRUST_CONFIGMAP="vlm-kp-adaptor-trust"
# Secret-looking strings: long hex or base64 runs, PEM private keys, AWS access key ids, bearer values.
SECRET_PATTERN='[0-9a-fA-F]{32,}|[A-Za-z0-9+/]{40,}={0,2}|-----BEGIN|AKIA[0-9A-Z]{16}|[Bb]earer [A-Za-z0-9._~+/-]{16,}'

fail() {
  echo "CHART CHECK FAILED: $1" >&2
  exit 1
}
ok() { echo "ok - $1"; }

command -v helm >/dev/null 2>&1 || fail "helm is not on PATH (run: devbox run -- scripts/check-chart.sh)"

WORK="$(mktemp -d)"
trap 'rm -rf "${WORK}"' EXIT

# render <name> <helm args...>: renders into ${WORK}/<name>.yaml, errors into ${WORK}/<name>.err.
render() {
  local name="$1"
  shift
  helm template "${RELEASE}" "${CHART}" --namespace "${NAMESPACE}" "$@" \
    >"${WORK}/${name}.yaml" 2>"${WORK}/${name}.err"
}

# expect_text <file> <fixed text> <label>
expect_text() {
  grep -qF -- "$2" "$1" || fail "$3: '$2' is not in the render"
}

# env_entry <file> <variable>: the container env entry of <variable>, from its "- name:" line to the
# next line at the same or a shallower depth.
env_entry() {
  awk -v name="$2" '
    $0 ~ ("^ *- name: " name "$") { found = 1; depth = index($0, "-"); print; next }
    found { first = match($0, /[^ ]/); if (first <= depth) exit; print }
  ' "$1"
}

# expect_secret_ref <file> <variable> <optional: true|false>
expect_secret_ref() {
  local file="$1" var="$2" optional="$3" entry count
  count="$(grep -cE "^ *- name: ${var}\$" "${file}" || true)"
  [[ "${count}" == "1" ]] || fail "${var} is set ${count} times in the render; expected exactly once"
  entry="$(env_entry "${file}" "${var}")"
  grep -qE '^ *secretKeyRef:$' <<<"${entry}" || fail "${var} does not come from a secretKeyRef: ${entry}"
  grep -qE "^ *name: \"?${SECRET_NAME}\"?\$" <<<"${entry}" || fail "${var} does not read the Secret ${SECRET_NAME}: ${entry}"
  grep -qE "^ *key: ${var}\$" <<<"${entry}" || fail "${var} does not read the key ${var}: ${entry}"
  if grep -qE '^ *value:' <<<"${entry}"; then fail "${var} has a literal value: ${entry}"; fi
  if [[ "${optional}" == "true" ]]; then
    grep -qE '^ *optional: true$' <<<"${entry}" || fail "${var} must be optional: ${entry}"
  elif grep -qE '^ *optional:' <<<"${entry}"; then
    fail "${var} must not be optional: ${entry}"
  fi
}

# expect_no_secret_literal <file> <label>
expect_no_secret_literal() {
  local file="$1" label="$2" var entry
  if grep -qE '^kind: Secret$' "${file}"; then fail "${label}: the chart renders a Secret; it must only read one"; fi
  while read -r var; do
    entry="$(env_entry "${file}" "${var}")"
    if grep -qE '^ *value:' <<<"${entry}"; then fail "${label}: ${var} has a literal value"; fi
    grep -qE '^ *secretKeyRef:$' <<<"${entry}" || fail "${label}: ${var} does not come from a secretKeyRef"
  done < <(grep -oE '^ *- name: [A-Z0-9_]*(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)[A-Z0-9_]*$' "${file}" | awk '{print $3}')
  if grep -nE -- "${SECRET_PATTERN}" "${file}" >&2; then fail "${label}: secret-looking text (lines above)"; fi
}

# expect_render_fails <label> <message fragment> <helm args...>
expect_render_fails() {
  local label="$1" message="$2"
  shift 2
  if render refused "$@"; then fail "${label}: the chart rendered; it must fail"; fi
  grep -qF -- "${message}" "${WORK}/refused.err" \
    || fail "${label}: the render failed without the expected message '${message}': $(cat "${WORK}/refused.err")"
  ok "${label} fails the render"
}

base_args=(--set-string "image.tag=${TEST_TAG}" --set-string "episteme.base=${TEST_BASE}")

# 1. Lint.
helm lint --strict "${CHART}" "${base_args[@]}" >"${WORK}/lint.out" 2>&1 \
  || fail "helm lint, default values: $(cat "${WORK}/lint.out")"
ok "helm lint --strict, default values"
helm lint --strict "${CHART}" -f "${PROD_EXAMPLE}" --set-string "image.tag=${TEST_TAG}" >"${WORK}/lint-prod.out" 2>&1 \
  || fail "helm lint, production example: $(cat "${WORK}/lint-prod.out")"
ok "helm lint --strict, production example"

# 2 to 5. The default render.
render default "${base_args[@]}" || fail "default render: $(cat "${WORK}/default.err")"
D="${WORK}/default.yaml"
expect_text "${D}" "image: \"vlm-kp-adaptor:${TEST_TAG}\"" "image"
expect_text "${D}" "runAsNonRoot: true" "pod securityContext"
expect_text "${D}" "runAsUser: 1000" "pod securityContext"
expect_text "${D}" "fsGroup: 1000" "pod securityContext"
expect_text "${D}" "type: RuntimeDefault" "seccomp profile"
expect_text "${D}" "readOnlyRootFilesystem: true" "container securityContext"
expect_text "${D}" "allowPrivilegeEscalation: false" "container securityContext"
grep -A2 -E '^ *capabilities:$' "${D}" | grep -qE '^ *- ALL$' || fail "container securityContext: capabilities do not drop ALL"
[[ "$(grep -cE '^ *automountServiceAccountToken: false$' "${D}" || true)" == "2" ]] \
  || fail "automountServiceAccountToken: false must be set on both the ServiceAccount and the pod"
ok "non-root, read-only root filesystem, no escalation, no capabilities, RuntimeDefault, no API token"

expect_secret_ref "${D}" EPISTEME_API_KEY false
expect_secret_ref "${D}" ADAPTER_TOKEN true
ok "EPISTEME_API_KEY and the optional ADAPTER_TOKEN come from secretKeyRef on ${SECRET_NAME}"

grep -A2 -E '^ *readinessProbe:$' "${D}" | grep -qE '^ *path: /ready$' || fail "readinessProbe is not GET /ready"
grep -A2 -E '^ *livenessProbe:$' "${D}" | grep -qE '^ *path: /health$' || fail "livenessProbe is not GET /health"
[[ "$(grep -cE '^ *port: http$' "${D}" || true)" == "2" ]] || fail "both probes must use the named port http"
ok "readiness /ready and liveness /health on the named port"

if grep -qE '^kind: (NetworkPolicy|ExternalSecret)$' "${D}"; then fail "NetworkPolicy and ExternalSecret must be off by default"; fi
ok "NetworkPolicy and ExternalSecret are off by default"

expect_no_secret_literal "${D}" "default render"
ok "default render holds no secret value"

# 8. The request limits, as whole numbers (a large number must not render in float notation).
for pair in BUDGET_MS=9000 BUILD_LIFETIME_MS=30000 MAX_BUILDS=8 EPISTEME_MAX_QUEUED=32 MAX_RESPONSE_BYTES=4194304; do
  var="${pair%%=*}"
  want="${pair#*=}"
  entry="$(env_entry "${D}" "${var}")"
  grep -qE "^ *value: \"${want}\"\$" <<<"${entry}" || fail "${var} must default to \"${want}\": ${entry}"
done
ok "BUDGET_MS 9000, BUILD_LIFETIME_MS 30000, MAX_BUILDS 8, EPISTEME_MAX_QUEUED 32 and MAX_RESPONSE_BYTES 4194304 by default"

# deployment_facts <file>: one line about the Deployments of a render, read by YAML structure, not by text:
#   deployments=<count> replicas=<spec.replicas> adapters=<containers named vlm-kp-adaptor under
#   spec.template.spec.containers> entries=<that container's own EPISTEME_CONCURRENCY env entries> value=<its value>
# Each line's place is tracked by its indentation from the top of its document; a block scalar's lines (an
# annotation written with | or >) are skipped whole, and comments are ignored, so no text inside a value can pose
# as a container, an env entry or the replica count. POSIX awk only: the chart-lint image has helm, bash and awk.
deployment_facts() {
  awk -v container="vlm-kp-adaptor" -v variable="EPISTEME_CONCURRENCY" '
    function reset() {
      depth = 0; skipcol = -1; kind = ""; reps = ""; nreps = 0; ci = 0; current = 0; ei = 0
      split("", cname); split("", eowner); split("", ename); split("", evalue); split("", nvalue)
    }
    function path(   p, k) { p = ""; for (k = 1; k <= depth; k++) p = p (k > 1 ? "." : "") label[k]; return p }
    function unquote(s) { if (s ~ /^".*"$/ || s ~ /^\047.*\047$/) s = substr(s, 2, length(s) - 2); return s }
    function finish(   c, e, found) {
      if (kind != "Deployment") return
      deployments++; replicas = (nreps == 1 ? reps : "unset"); adapters = 0; entries = 0; value = ""
      for (c = 1; c <= ci; c++) if (cname[c] == container) { adapters++; found = c }
      if (adapters != 1) return
      for (e = 1; e <= ei; e++) if (eowner[e] == found && ename[e] == variable) { entries++; value = (nvalue[e] == 1 ? evalue[e] : "unset") }
    }
    BEGIN { reset() }
    /^---/ { finish(); reset(); next }
    {
      indent = match($0, /[^ ]/) - 1
      if (indent < 0) next
      if (skipcol >= 0) { if (indent > skipcol) next; skipcol = -1 }
      rest = substr($0, indent + 1)
      if (rest ~ /^#/) next
      col = indent
      if (rest ~ /^-( |$)/) {
        while (depth > 0 && (cols[depth] > indent || (cols[depth] == indent && label[depth] == "[]"))) depth--
        parent = path(); depth++; cols[depth] = indent; label[depth] = "[]"
        if (parent == "spec.template.spec.containers") { ci++; current = ci }
        if (parent == "spec.template.spec.containers.[].env") { ei++; eowner[ei] = current }
        rest = substr(rest, 3); sub(/^ +/, "", rest); col = indent + 2
        if (rest == "") next
      }
      if (rest !~ /^[^ #:][^:]*:( |$)/) next
      key = rest; sub(/:( .*)?$/, "", key)
      val = substr(rest, length(key) + 2); sub(/^ +/, "", val); sub(/ +#.*$/, "", val); sub(/ +$/, "", val)
      while (depth > 0 && cols[depth] >= col) depth--
      depth++; cols[depth] = col; label[depth] = key
      if (val ~ /^[|>][-+0-9]*$/) { skipcol = col; next }
      p = path()
      if (p == "kind") kind = val
      else if (p == "spec.replicas") { reps = val; nreps++ }
      else if (p == "spec.template.spec.containers.[].name") cname[current] = unquote(val)
      else if (p == "spec.template.spec.containers.[].env.[].name") ename[ei] = unquote(val)
      else if (p == "spec.template.spec.containers.[].env.[].value") { evalue[ei] = val; nvalue[ei]++ }
    }
    END {
      finish()
      print "deployments=" deployments + 0 " replicas=" replicas " adapters=" adapters + 0 " entries=" entries + 0 " value=" value
    }
  ' "$1"
}

# The facts of a render that meets rule 10: one Deployment of two replicas whose adapter container sets
# EPISTEME_CONCURRENCY to "1" exactly once.
RULE10_FACTS='deployments=1 replicas=2 adapters=1 entries=1 value="1"'

# expect_rule10 <file> <label>
expect_rule10() {
  local facts
  facts="$(deployment_facts "$1")"
  [[ "${facts}" == "${RULE10_FACTS}" ]] || fail "$2: rule 10 needs '${RULE10_FACTS}', the render has '${facts}'"
}

# expect_rule10_fails <file> <marker> <label>: a self-test render, which must hold <marker>, fails rule 10.
expect_rule10_fails() {
  grep -qF -- "$2" "$1" || fail "rule 10 self-test, $3: the render does not hold '$2'"
  if (expect_rule10 "$1" "$3") >/dev/null 2>&1; then fail "rule 10 self-test, $3: the check passed it; it must fail"; fi
}

# 10. Two replicas, each allowed one Episteme call at once, and no store of their own.
expect_rule10 "${D}" "default render"
kinds="$(grep -E '^kind: ' "${D}" | sort | tr '\n' ' ')"
[[ "${kinds}" == "kind: Deployment kind: Service kind: ServiceAccount " ]] \
  || fail "the default render must hold only a Deployment, a Service and a ServiceAccount: ${kinds}"
ok "two replicas by default, each with EPISTEME_CONCURRENCY 1, and no store"

# 10. The rule itself. A forged annotation, a values file holding the YAML of a container and its env entry, leaves
# the real reading intact; with the real entry renamed or removed, with the entry only on a sidecar, with a second
# Deployment, or with one replica beside the text 'replicas: 2', the rule must fail. The edits of a render act only
# after its containers: line, so the annotation stays as rendered.
printf '%s\n' 'podAnnotations:' '  forged: |' '    - name: vlm-kp-adaptor' '      env:' \
  '      - name: EPISTEME_CONCURRENCY' '        value: "1"' >"${WORK}/forged-values.yaml"
render forged "${base_args[@]}" -f "${WORK}/forged-values.yaml" || fail "rule 10 self-test render: $(cat "${WORK}/forged.err")"
F="${WORK}/forged.yaml"
grep -qF 'forged: |' "${F}" || fail "rule 10 self-test: the forged annotation is not in the render"
expect_rule10 "${F}" "rule 10 self-test, the forged annotation beside the real entry"
awk '/^      containers:$/ { c = 1 } c && !done && /^ *- name: EPISTEME_CONCURRENCY$/ { sub(/EPISTEME_CONCURRENCY/, "WRONG_CONCURRENCY"); done = 1 } { print }' \
  "${F}" >"${WORK}/renamed.yaml"
awk '/^      containers:$/ { c = 1 } c && !done && /^ *- name: EPISTEME_CONCURRENCY$/ { done = 1; skip = 1; next } skip { skip = 0; next } { print }' \
  "${F}" >"${WORK}/absent.yaml"
awk '/^      containers:$/ { print; print "        - name: sidecar"; print "          env:"; print "            - name: EPISTEME_CONCURRENCY"; print "              value: \"1\""; next } { print }' \
  "${WORK}/absent.yaml" >"${WORK}/sidecar.yaml"
cat "${D}" "${D}" >"${WORK}/second.yaml"
render misleading "${base_args[@]}" --set replicaCount=1 --set-string 'podAnnotations.note=replicas: 2' \
  || fail "rule 10 self-test render: $(cat "${WORK}/misleading.err")"
expect_rule10_fails "${WORK}/renamed.yaml" "WRONG_CONCURRENCY" "the forged annotation, the real entry renamed"
expect_rule10_fails "${WORK}/absent.yaml" "forged: |" "the forged annotation, the real entry removed"
expect_rule10_fails "${WORK}/sidecar.yaml" "- name: sidecar" "the entry on a sidecar only"
expect_rule10_fails "${WORK}/second.yaml" "kind: Deployment" "a second Deployment"
expect_rule10_fails "${WORK}/misleading.yaml" "replicas: 2" "one replica beside the text 'replicas: 2'"
ok "rule 10 holds against a forged annotation, a renamed or removed entry, a sidecar's entry, a second Deployment and stray text"

# 9. The trust bundle: off by default.
if grep -qE '^ *- name: NODE_EXTRA_CA_CERTS$' "${D}"; then fail "default render: NODE_EXTRA_CA_CERTS must be off by default"; fi
if grep -qE '^ *(volumes|volumeMounts):' "${D}"; then fail "default render: no volume or mount without a trust bundle"; fi
if grep -qF -- "${TRUST_DIR}" "${D}"; then fail "default render: ${TRUST_DIR} must not appear without a trust bundle"; fi
ok "trust bundle off by default: no NODE_EXTRA_CA_CERTS, no trust volume or mount"

# 9. The trust bundle: on.
render trust "${base_args[@]}" --set-string "trustBundle.configMapName=${TRUST_CONFIGMAP}" \
  || fail "trust bundle render: $(cat "${WORK}/trust.err")"
T="${WORK}/trust.yaml"
entry="$(env_entry "${T}" NODE_EXTRA_CA_CERTS)"
grep -qE "^ *value: \"${TRUST_DIR}/ca.pem\"\$" <<<"${entry}" || fail "trust bundle: NODE_EXTRA_CA_CERTS is not ${TRUST_DIR}/ca.pem: ${entry}"
mount="$(grep -A3 -E '^ *volumeMounts:$' "${T}" || true)"
grep -qE '^ *- name: trust-bundle$' <<<"${mount}" || fail "trust bundle: no trust-bundle volumeMount: ${mount}"
grep -qE "^ *mountPath: ${TRUST_DIR}\$" <<<"${mount}" || fail "trust bundle: not mounted at ${TRUST_DIR}: ${mount}"
grep -qE '^ *readOnly: true$' <<<"${mount}" || fail "trust bundle: the mount is not read-only: ${mount}"
volume="$(sed -n '/^      volumes:$/,$p' "${T}")"
grep -qE '^ *- name: trust-bundle$' <<<"${volume}" || fail "trust bundle: no trust-bundle volume: ${volume}"
grep -qE '^ *configMap:$' <<<"${volume}" || fail "trust bundle: the volume is not a ConfigMap: ${volume}"
grep -qE "^ *name: \"?${TRUST_CONFIGMAP}\"?\$" <<<"${volume}" || fail "trust bundle: the volume does not use ${TRUST_CONFIGMAP}: ${volume}"
grep -qE '^ *- key: "?ca\.pem"?$' <<<"${volume}" || fail "trust bundle: the volume does not project the key ca.pem: ${volume}"
if grep -qE '^kind: (ConfigMap|Secret)$' "${T}"; then fail "trust bundle: the chart must only read the ConfigMap, never render one"; fi
expect_text "${T}" "readOnlyRootFilesystem: true" "trust bundle: container securityContext"
expect_text "${T}" "runAsNonRoot: true" "trust bundle: pod securityContext"
expect_text "${T}" "allowPrivilegeEscalation: false" "trust bundle: container securityContext"
expect_no_secret_literal "${T}" "trust bundle render"
ok "trust bundle on: ConfigMap volume, read-only mount at ${TRUST_DIR}, NODE_EXTRA_CA_CERTS, hardening unchanged"

# 7. The production example.
render prod -f "${PROD_EXAMPLE}" --set-string "image.tag=${TEST_TAG}" || fail "production example render: $(cat "${WORK}/prod.err")"
P="${WORK}/prod.yaml"
expect_text "${P}" "replicas: 2" "production example"
expect_text "${P}" "apiVersion: external-secrets.io/v1" "production example ExternalSecret"
expect_text "${P}" "kind: ExternalSecret" "production example ExternalSecret"
grep -A1 -E '^  target:$' "${P}" | grep -qE "^ *name: \"?${SECRET_NAME}\"?\$" \
  || fail "production example: the ExternalSecret does not target ${SECRET_NAME}"
expect_text "${P}" "kind: NetworkPolicy" "production example NetworkPolicy"
expect_no_secret_literal "${P}" "production example render"
facts="$(deployment_facts "${P}")"
[[ "${facts}" == "deployments=1 replicas="*" adapters=1 entries=1 value=\"1\"" ]] \
  || fail "production example: the adapter container must set EPISTEME_CONCURRENCY to \"1\" once: ${facts}"
ok "production example renders 2 replicas, each with EPISTEME_CONCURRENCY 1, the ExternalSecret and the NetworkPolicy, and no secret value"

# 5. The chart's own files, values included.
if grep -rnE -- "${SECRET_PATTERN}" "${CHART}" >&2; then fail "chart files: secret-looking text (lines above)"; fi
ok "chart files hold no secret-looking text"

# 6 and 7. Renders that must fail.
expect_render_fails "the placeholder image tag" "image.tag must be set" \
  --set-string "episteme.base=${TEST_BASE}"
expect_render_fails "an empty image tag" "image.tag must be set" \
  --set-string "image.tag=" --set-string "episteme.base=${TEST_BASE}"
expect_render_fails "an empty episteme.base" "episteme.base must be" \
  --set-string "image.tag=${TEST_TAG}"
for scheme_base in "http://episteme.example.test/api/v1/knowledge" "HTTP://episteme.example.test/api/v1/knowledge" \
  "ftp://episteme.example.test/api/v1/knowledge" "episteme.example.test/api/v1/knowledge"; do
  expect_render_fails "the non-https episteme.base ${scheme_base}" "must use https://" \
    --set-string "image.tag=${TEST_TAG}" --set-string "episteme.base=${scheme_base}"
done
render upper_https --set-string "image.tag=${TEST_TAG}" --set-string "episteme.base=HTTPS://episteme.example.test/api/v1/knowledge" \
  || fail "an upper-case HTTPS:// episteme.base must render: $(cat "${WORK}/upper_https.err")"
ok "an upper-case HTTPS:// episteme.base renders"
expect_render_fails "a NetworkPolicy without ingress peers" "networkPolicy.ingressFrom must list" \
  "${base_args[@]}" --set networkPolicy.enabled=true
expect_render_fails "an ExternalSecret without a store" "externalSecret.secretStoreRef.name is required" \
  "${base_args[@]}" --set externalSecret.enabled=true --set-string externalSecret.episteme.key=example/key

echo "chart checks passed"
