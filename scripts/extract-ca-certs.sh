#!/usr/bin/env bash
# Writes only the public CERTIFICATE blocks of a PEM file to stdout, in order, so that a trust bundle
# published in a ConfigMap never carries anything but certificates.
#
#   scripts/extract-ca-certs.sh <in.pem> >ca.pem
#
# Text between the blocks is dropped. Every block is checked to parse as an X.509 certificate.
# The script exits non-zero, with a message on stderr and nothing on stdout, when the file holds any
# other PEM block (a private key of any kind, a request, a CRL), a malformed or unparsable certificate
# block, or no certificate at all; and when it is empty, not PEM, unreadable or not named. A line
# between blocks that looks like a PEM marker (BEGIN or END, in any case, next to any number of
# dashes) but is not exactly -----BEGIN CERTIFICATE----- is rejected too, not dropped. Messages
# give line numbers and block labels only, never a block's contents. Needs awk and openssl on PATH.
set -euo pipefail
# Never trace: until it is rejected, the file may hold key material.
set +x

fail() {
  echo "extract-ca-certs: $1" >&2
  exit 1
}

[[ $# -eq 1 ]] || fail "usage: scripts/extract-ca-certs.sh <in.pem>"
IN="$1"
[[ -f "${IN}" && -r "${IN}" ]] || fail "${IN} is not a readable file"
command -v openssl >/dev/null 2>&1 || fail "openssl is not on PATH, so the certificates cannot be checked"

# The scan: copies each CERTIFICATE block, marker lines and base64 lines only, and stops at the first
# line that opens any other block, holds a stray or malformed marker, or breaks a certificate block.
# On success it prints the blocks; on failure it prints one message to stderr and nothing to stdout.
scan() {
  awk '
    function label_of(line,    l) {
      if (match(line, /-----(BEGIN|END) [A-Z0-9 ]+-----/)) {
        l = substr(line, RSTART + 5, RLENGTH - 10)
        sub(/^(BEGIN|END) /, "", l)
        if (length(l) <= 40) return l
      }
      return ""
    }
    function reject(message) {
      if (!problem) problem = "line " NR ": " message
    }
    problem { next }
    { sub(/[ \t\r]+$/, "") }
    # A line that looks like a PEM marker: the word BEGIN or END, in any case, next to a run of dashes
    # on either side, with spaces allowed between. Two or more dashes need no word boundary, so
    # "-----BEGINX" counts; a single dash needs one, so "pre-endorsed" does not.
    function marker_like(line,    t) {
      t = " " tolower(line) " "
      return t ~ /--+[ \t]*(begin|end)/ || t ~ /-[ \t]*(begin|end)[^a-z0-9]/ || t ~ /[^a-z0-9](begin|end)[ \t][a-z0-9 \t]*-/
    }
    !open && $0 == "-----BEGIN CERTIFICATE-----" { open = 1; start = NR; lines = 0; block = $0; next }
    !open && marker_like($0) {
      label = label_of($0)
      if ($0 ~ /^-----BEGIN [A-Z0-9 ]+-----$/ && label != "")
        reject("a " label " block; only CERTIFICATE blocks may be published")
      else
        reject("a line that looks like a PEM marker but is not an exact CERTIFICATE marker" (label != "" ? " (" label ")" : ""))
      next
    }
    !open { next }
    $0 == "-----END CERTIFICATE-----" {
      if (lines == 0) { reject("the CERTIFICATE block opened on line " start " is empty"); next }
      out = out block "\n" $0 "\n"
      certs++
      open = 0
      next
    }
    /^[A-Za-z0-9+\/=]+$/ { block = block "\n" $0; lines++; next }
    { reject("the CERTIFICATE block opened on line " start " holds a line that is not base64") }
    END {
      if (!problem && open) problem = "the CERTIFICATE block opened on line " start " has no END line"
      if (!problem && certs == 0) problem = "no CERTIFICATE block found"
      if (problem) { print "extract-ca-certs: " problem > "/dev/stderr"; exit 1 }
      printf "%s", out
    }
  ' "${IN}"
}

if ! CERTS="$(scan)"; then
  exit 1
fi

# Each block must parse as a certificate, so that no other material can pass under a CERTIFICATE label.
BLOCK=""
COUNT=0
while IFS= read -r line; do
  BLOCK+="${line}"$'\n'
  if [[ "${line}" == "-----END CERTIFICATE-----" ]]; then
    COUNT=$((COUNT + 1))
    printf '%s' "${BLOCK}" | openssl x509 -noout >/dev/null 2>&1 \
      || fail "certificate block ${COUNT} in ${IN} does not parse as an X.509 certificate"
    BLOCK=""
  fi
done <<<"${CERTS}"

printf '%s\n' "${CERTS}"
