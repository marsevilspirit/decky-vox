#!/usr/bin/env bash
set -euo pipefail

ZIP_PATH="${1:?ZIP path is required}"
EXTRACT_DIR="$(mktemp -d /tmp/decky-vox-zip.XXXXXX)"
trap 'rm -rf -- "${EXTRACT_DIR}"' EXIT

bsdtar -xf "${ZIP_PATH}" -C "${EXTRACT_DIR}"

binary="${EXTRACT_DIR}/decky-vox/bin/decky-vox-core"
test -x "${binary}"
file "${binary}"
readelf -h "${binary}" | grep -Eq 'Class:[[:space:]]+ELF64'
readelf -h "${binary}" | grep -Eq 'Machine:[[:space:]]+Advanced Micro Devices X86-64'

if dependencies="$(ldd "${binary}" 2>&1)"; then
  echo "${dependencies}"
  if grep -Fq 'not found' <<<"${dependencies}"; then
    exit 1
  fi
elif ! grep -Eq 'not a dynamic executable|statically linked' <<<"${dependencies}"; then
  echo "Unable to inspect dynamic dependencies:" >&2
  echo "${dependencies}" >&2
  exit 1
fi
