#!/usr/bin/env bash
# Removes the adaptor from the local kind cluster.
#
#   scripts/teardown-local.sh [--delete-namespace]
#
# Uninstalls the Helm release. --delete-namespace also deletes the namespace, and with it the Secret
# and the PeerAuthentication.
set -euo pipefail

CONTEXT="kind-intent-local"
NAMESPACE="vlm-kp-adaptor"
RELEASE="vlm-kp-adaptor"

fail() {
  echo "teardown-local: $1" >&2
  exit 1
}
usage() {
  echo "usage: scripts/teardown-local.sh [--delete-namespace]" >&2
  exit 2
}

delete_namespace=false
[[ $# -le 1 ]] || usage
case "${1-}" in
  "") ;;
  --delete-namespace) delete_namespace=true ;;
  *) usage ;;
esac

for tool in kubectl helm; do
  command -v "${tool}" >/dev/null 2>&1 || fail "${tool} is not on PATH (run: devbox run -- scripts/teardown-local.sh)"
done
kubectl config get-contexts -o name | grep -qx "${CONTEXT}" || fail "kubeconfig has no context ${CONTEXT}"
kubectl --context "${CONTEXT}" get --raw=/readyz >/dev/null 2>&1 || fail "the cluster behind ${CONTEXT} is not reachable"

if helm status "${RELEASE}" --kube-context "${CONTEXT}" --namespace "${NAMESPACE}" >/dev/null 2>&1; then
  helm uninstall "${RELEASE}" --kube-context "${CONTEXT}" --namespace "${NAMESPACE}" --wait --timeout 120s
else
  echo "release ${RELEASE} is not installed in ${NAMESPACE}"
fi

if [[ "${delete_namespace}" == "true" ]]; then
  kubectl --context "${CONTEXT}" delete namespace "${NAMESPACE}" --ignore-not-found --wait=true
fi
