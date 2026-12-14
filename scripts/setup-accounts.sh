#!/usr/bin/env bash
set -euo pipefail

# Idempotent setup for AGY Multi-Account Symlink Switcher.
# Usage:
#   bash scripts/setup-accounts.sh                  # defaults to: akun1 akun2 akun3
#   bash scripts/setup-accounts.sh personal work    # custom profile names

GEMINI_DIR="${HOME}/.gemini"
LINK_PATH="${GEMINI_DIR}/antigravity-cli"
PREFIX="antigravity-cli-"
PM2_APP="${AGY_PM2_APP:-agy-chat-bridge}"

if [ "$#" -gt 0 ]; then
  PROFILES=("$@")
else
  PROFILES=("akun1" "akun2" "akun3")
fi

for name in "${PROFILES[@]}"; do
  if ! [[ "$name" =~ ^[a-zA-Z0-9][a-zA-Z0-9._-]*$ ]]; then
    echo "❌ Nama profil tidak valid: '${name}' (hanya huruf, angka, ., _, -)" >&2
    exit 1
  fi
done

mkdir -p "$GEMINI_DIR"

PRIMARY="${PROFILES[0]}"
PRIMARY_DIR="${GEMINI_DIR}/${PREFIX}${PRIMARY}"

pm2_was_online=0
stop_pm2_if_running() {
  if [ "$pm2_was_online" -eq 0 ] && command -v pm2 >/dev/null 2>&1; then
    if pm2 status "$PM2_APP" 2>/dev/null | grep -q 'online'; then
      pm2_was_online=1
      echo "⏸️  Menghentikan PM2 (${PM2_APP}) sementara untuk migrasi aman..."
      pm2 stop "$PM2_APP" >/dev/null
    fi
  fi
}

restart_pm2_if_stopped() {
  if [ "$pm2_was_online" -eq 1 ]; then
    echo "▶️  Menyalakan kembali PM2 (${PM2_APP})..."
    pm2 start "$PM2_APP" >/dev/null
  fi
}
trap restart_pm2_if_stopped EXIT

# 1. Migrate existing real directory to primary profile & create symlink
if [ -L "$LINK_PATH" ]; then
  echo "✅ Symlink sudah aktif: ${LINK_PATH} -> $(readlink -f "$LINK_PATH")"
elif [ -d "$LINK_PATH" ]; then
  if [ -e "$PRIMARY_DIR" ]; then
    echo "❌ ${PRIMARY_DIR} sudah ada, padahal ${LINK_PATH} masih folder asli. Rapikan manual agar tidak ada data tertimpa." >&2
    exit 1
  fi
  stop_pm2_if_running
  echo "📦 Memindahkan ${LINK_PATH} -> ${PRIMARY_DIR}..."
  mv "$LINK_PATH" "$PRIMARY_DIR"
  ln -s "$PRIMARY_DIR" "$LINK_PATH"
  echo "✅ Symlink dibuat: ${LINK_PATH} -> ${PRIMARY_DIR}"
elif [ ! -e "$LINK_PATH" ]; then
  mkdir -p "$PRIMARY_DIR"
  ln -s "$PRIMARY_DIR" "$LINK_PATH"
  echo "✅ Profil awal & symlink dibuat: ${LINK_PATH} -> ${PRIMARY_DIR}"
else
  echo "❌ ${LINK_PATH} bukan folder atau symlink. Hentikan demi keamanan." >&2
  exit 1
fi

# 2. Ensure all requested profile directories exist & seed settings.json
TEMPLATE_SETTINGS=""
if [ -f "${LINK_PATH}/settings.json" ]; then
  TEMPLATE_SETTINGS="${LINK_PATH}/settings.json"
elif [ -f "${PRIMARY_DIR}/settings.json" ]; then
  TEMPLATE_SETTINGS="${PRIMARY_DIR}/settings.json"
fi

for name in "${PROFILES[@]}"; do
  dir="${GEMINI_DIR}/${PREFIX}${name}"
  if [ ! -d "$dir" ]; then
    mkdir -p "$dir"
    echo "📁 Membuat folder profil: ${dir}"
  else
    echo "✅ Folder profil siap: ${dir}"
  fi
  if [ -n "$TEMPLATE_SETTINGS" ] && [ ! -f "${dir}/settings.json" ]; then
    cp "$TEMPLATE_SETTINGS" "${dir}/settings.json"
    chmod 600 "${dir}/settings.json"
    echo "⚙️  Menyalin settings.json ke ${dir}"
  fi
done

# 3. Install/update portable agy-who & agy-switch helpers in shell rc
RC_FILE="${HOME}/.bashrc"
if [ -n "${ZSH_VERSION:-}" ] || [[ "${SHELL:-}" == *"zsh" ]]; then
  RC_FILE="${HOME}/.zshrc"
fi
touch "$RC_FILE"

START_MARK="# >>> AGY MULTI-ACCOUNT SWITCHER >>>"
END_MARK="# <<< AGY MULTI-ACCOUNT SWITCHER <<<"

if grep -qF "$START_MARK" "$RC_FILE"; then
  tmp_rc="$(mktemp)"
  awk -v s="$START_MARK" -v e="$END_MARK" '
    $0 == s { skip = 1; next }
    $0 == e { skip = 0; next }
    !skip { print }
  ' "$RC_FILE" > "$tmp_rc"
  mv "$tmp_rc" "$RC_FILE"
fi

cat <<'EOF' >> "$RC_FILE"

# >>> AGY MULTI-ACCOUNT SWITCHER >>>
agy-who() {
  local link="$HOME/.gemini/antigravity-cli"
  if [ -L "$link" ]; then
    local target
    target="$(readlink -f "$link")"
    local name="${target##*antigravity-cli-}"
    local display="${name^}"
    local auth="belum login"
    local email=""
    if [ -f "$target/antigravity-oauth-token" ]; then
      auth="logged in ✅"
      email="$(sed -n 's/.*"id_token_email"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$target/antigravity-oauth-token" | head -n 1)"
    fi
    if [ -n "$email" ]; then
      display="${display}(${email})"
    elif [ -f "$target/.label" ]; then
      local lbl
      lbl="$(head -n 1 "$target/.label" | tr -d '\r')"
      [ -n "$lbl" ] && display="${display}(${lbl})"
    fi
    echo "Active AGY profile: ${display} (${auth}) -> ${target}"
  else
    echo "Active AGY profile: default (non-symlink: ${link})"
  fi
}

agy-switch() {
  local name="${1:-}"
  local target="$HOME/.gemini/antigravity-cli-${name}"
  local link="$HOME/.gemini/antigravity-cli"
  local pm2_app="${AGY_PM2_APP:-agy-chat-bridge}"

  if [ -z "$name" ] || [ ! -d "$target" ]; then
    echo "Error: Profil '${name}' tidak ditemukan (${target})"
    echo "Profil tersedia:"
    ls -d "$HOME"/.gemini/antigravity-cli-* 2>/dev/null | sed 's/.*antigravity-cli-/  - /'
    return 1
  fi
  if [ -e "$link" ] && [ ! -L "$link" ]; then
    echo "Error: ${link} bukan symlink. Hentikan untuk melindungi data."
    return 1
  fi

  local pm2_was_online=0
  if command -v pm2 >/dev/null 2>&1 && pm2 status "$pm2_app" 2>/dev/null | grep -q 'online'; then
    pm2_was_online=1
    pm2 stop "$pm2_app" >/dev/null
  fi

  ln -sfn "$target" "$link"

  if [ "$pm2_was_online" -eq 1 ]; then
    pm2 start "$pm2_app" >/dev/null
  fi

  echo "✅ Berhasil switch ke AGY profil: ${name}"
  agy-who
}
# <<< AGY MULTI-ACCOUNT SWITCHER <<<
EOF

echo "✅ Helper agy-who & agy-switch terpasang di ${RC_FILE}"
echo ""
echo "Langkah berikutnya:"
echo "  1. Muat ulang shell:  source ${RC_FILE}"
if [ "${#PROFILES[@]}" -ge 2 ]; then
  echo "  2. Login akun kedua:  agy-switch ${PROFILES[1]} && agy"
  echo "     (setelah login selesai ketik /exit, lalu kembali ke ${PRIMARY}: agy-switch ${PRIMARY})"
fi
echo "  3. Dari Telegram:     ketik /account untuk switch kapan saja!"
