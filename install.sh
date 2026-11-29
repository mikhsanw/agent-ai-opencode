#!/usr/bin/env bash
# One-command install of agent-ai-opencode on a fresh Ubuntu 22.04/24.04 VPS:
#   curl -fsSL https://raw.githubusercontent.com/mikhsanw/agent-ai-opencode/main/install.sh | sudo bash
# Fetches (or updates) the code in /opt/aao/src, then runs `aao install`, which asks for
# anything it needs on the terminal. Safe to run again: existing secrets are kept.
# Optional environment: AAO_REPO, AAO_REF (branch, default main), AAO_YES=1 (answer yes),
# TELEGRAM_BOT_TOKEN / TELEGRAM_ALLOWED_USER_ID (skip the questions),
# AAO_OPENCODE_SPEC (npm spec of OpenCode, default @opencode/cli@latest).
set -euo pipefail

main() {
  local repo=${AAO_REPO:-https://github.com/mikhsanw/agent-ai-opencode.git}
  local ref=${AAO_REF:-main}
  local dir=/opt/aao/src

  [ "$(id -u)" = 0 ] || { echo "Jalankan sebagai root: curl -fsSL ... | sudo bash" >&2; exit 1; }
  if ! command -v git >/dev/null; then
    echo "==> Memasang git"
    apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq git ca-certificates curl >/dev/null
  fi

  mkdir -p /opt/aao
  if [ -d "$dir/.git" ]; then
    echo "==> Memperbarui kode di $dir ($ref)"
    git -C "$dir" fetch -q origin "$ref"
    git -C "$dir" checkout -q "$ref" 2>/dev/null || git -C "$dir" checkout -q -b "$ref" FETCH_HEAD
    git -C "$dir" merge -q --ff-only FETCH_HEAD
  else
    echo "==> Mengambil kode ke $dir ($ref)"
    git clone -q --branch "$ref" "$repo" "$dir"
  fi

  exec "$dir/deploy/aao" install
}

# Everything runs from main(), so a download cut off halfway executes nothing.
main "$@"
