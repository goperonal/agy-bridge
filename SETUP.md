# Panduan Setup `agy-bridge` di Server Baru

Panduan lengkap untuk memasang dan menjalankan **Antigravity CLI (`agy`) Chat Bridge** di server Linux baru dengan aman dan rapi.

---

## 1. Prasyarat Server
- **Linux** (Ubuntu / Debian) dengan user non-root (disarankan, mis. `ubuntu` atau `deploy`).
- **Node.js v22.5+** (diperlukan untuk built-in `node:sqlite` tanpa native compile).
- **PM2** (`npm install -g pm2`) untuk menjaga proses tetap hidup & auto-start saat reboot.
- **Antigravity CLI (`agy`)** sudah terpasang dan login di server:
  ```bash
  which agy
  agy -p "/usage" --output-format text
  ```
- **Bot Telegram** (buat via `@BotFather` → `/newbot`) dan **Telegram User ID** kamu (cek via `@userinfobot`).

---

## 2. Clone, Install, Build & Test
```bash
mkdir -p /opt/tools
cd /opt/tools
git clone https://github.com/goperonal/agy-bridge.git
cd agy-bridge

npm ci
npm run build
npm test
```
Pastikan seluruh unit test lulus (`fail 0`).

---

## 3. Konfigurasi `.env`
Salin template konfigurasi dan kunci izin filenya (`chmod 600`):
```bash
cp .env.example .env
chmod 600 .env
nano .env
```

Isi minimal variabel wajib berikut:
```env
# --- Telegram ---
TELEGRAM_BOT_TOKEN=1234567890:YOUR_BOT_TOKEN_HERE
TELEGRAM_ALLOWED_USER_IDS=YOUR_NUMERIC_TELEGRAM_ID
TELEGRAM_ALLOW_GROUPS=false

# --- Antigravity CLI ---
AGY_BIN=/home/youruser/.local/bin/agy
AGY_WORKDIR=/
AGY_EFFORT=medium
AGY_MODEL=
# Opsional: batasi direktori yang boleh diakses lewat /cwd (pisahkan koma)
AGY_ALLOWED_CWDS=
AGY_SANDBOX=true
AGY_SKIP_PERMISSIONS=false
AGY_TIMEOUT=600
AGY_IDLE_TIMEOUT=900

# --- Storage ---
BRIDGE_DATA_DIR=/opt/tools/agy-bridge/data
BRIDGE_INBOX_DIR=/opt/tools/agy-bridge/inbox
```

> **Catatan Keamanan:**
> - **Jangan pernah** mengosongkan `TELEGRAM_ALLOWED_USER_IDS` (bridge akan menolak start demi keamanan).
> - Biarkan `AGY_SANDBOX=true` dan `AGY_SKIP_PERMISSIONS=false` kecuali di lingkungan terisolasi khusus.

---

## 4. Jalankan dengan PM2
Salin template PM2 dan sesuaikan `HOME` / `PATH` user Linux kamu:
```bash
cp ecosystem.config.example.cjs ecosystem.config.cjs
nano ecosystem.config.cjs
```
Pastikan `PATH` di `ecosystem.config.cjs` mencakup folder lokasi `agy` (misalnya `/home/<user>/.local/bin`):
```js
env: {
  NODE_ENV: "production",
  BRIDGE_ENV_FILE: `${__dirname}/.env`,
  HOME: "/home/youruser",
  PATH: "/home/youruser/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
},
```

Lalu jalankan dan simpan ke PM2 startup:
```bash
mkdir -p data inbox
pm2 start ecosystem.config.cjs
pm2 save
pm2 startup   # ikuti perintah sudo yang muncul agar auto-start saat reboot
```

Verifikasi log startup:
```bash
pm2 list
tail -n 20 data/pm2-out.log
```
Kamu harus melihat:
```text
[Telegram] Starting grammY polling as @your_bot (id=..., allowed_users=...)
[Bridge] Ready.
```

---

## 5. Menjalankan Multi-Bot / Multi-Persona (Opsional)
Satu folder `agy-bridge` bisa menjalankan beberapa bot Telegram terpisah dengan persona, workspace (`GEMINI.md`), database, dan cron masing-masing:

1. Buat file env terpisah (mis. `.env.assistant`, `chmod 600 .env.assistant`) dengan:
   - `TELEGRAM_BOT_TOKEN` berbeda
   - `AGY_WORKDIR=/path/ke/workspace-assistant` (taruh file `GEMINI.md` berisi persona & aturan bot tersebut di folder itu)
   - `AGY_ALLOWED_CWDS=/path/ke/workspace-assistant`
   - `BRIDGE_DATA_DIR=/opt/tools/agy-bridge/data-assistant`
   - `BRIDGE_INBOX_DIR=/opt/tools/agy-bridge/inbox-assistant`
2. Tambahkan blok app baru di `ecosystem.config.cjs` dengan `BRIDGE_ENV_FILE: "${__dirname}/.env.assistant"`.
3. Jalankan:
   ```bash
   mkdir -p data-assistant inbox-assistant
   pm2 start ecosystem.config.cjs
   pm2 save
   ```

---

## 6. Multi-Account AGY Switcher (`/account`) (Opsional)
Fitur ini memungkinkan kamu berpindah antar beberapa akun Google / Antigravity CLI langsung dari Telegram (`/account`) atau SSH (`agy-switch`) tanpa mengubah atau mengekstrak OAuth token.

**Cara kerja:**
- `agy` selalu membaca profil aktif dari `~/.gemini/antigravity-cli`.
- Folder asli dipindahkan menjadi `~/.gemini/antigravity-cli-<nama>` (mis. `akun1`, `akun2`), lalu `~/.gemini/antigravity-cli` dijadikan **symlink** yang menunjuk ke profil aktif.
- Saat kamu memilih profil via `/account` di Telegram, `agy-bridge` menunggu proses `agy` berhenti bersih, memindahkan symlink secara atomik, mengosongkan cache `/model`, dan **otomatis melanjutkan (`resume`) percakapan terakhir masing-masing akun** tanpa perlu restart PM2.

### Cara Cepat (1 Perintah — Direkomendasikan)
Jalankan script idempoten bawaan repo untuk migrasi symlink, membuat folder profil, dan memasang helper `agy-who` & `agy-switch` ke `~/.bashrc` (atau `~/.zshrc`):
```bash
bash scripts/setup-accounts.sh            # default: akun1 & akun2
# atau dengan nama profil custom:
bash scripts/setup-accounts.sh personal work

source ~/.bashrc
```
Lalu lanjut langsung ke **Langkah 3 (Login OAuth Sekali untuk Akun Kedua)** di bawah.

### Cara Manual (Jika Ingin Langkah per Langkah)
#### Langkah 1 — Migrasi Profil Pertama ke Symlink
Hentikan `agy-bridge` sejenak agar tidak ada proses `agy` yang menulis ke `~/.gemini/antigravity-cli`, lalu migrasikan folder yang ada ke `akun1`:
```bash
pm2 stop agy-chat-bridge   # lewati jika PM2 belum jalan

mv ~/.gemini/antigravity-cli ~/.gemini/antigravity-cli-akun1
ln -s "$HOME/.gemini/antigravity-cli-akun1" ~/.gemini/antigravity-cli

# Buat folder untuk akun kedua (bisa tambah akun3, kerja, personal, dll.)
mkdir -p ~/.gemini/antigravity-cli-akun2

# Verifikasi symlink
ls -la ~/.gemini/antigravity-cli*
```

### Langkah 2 — Tambahkan Helper Shell (`agy-who` & `agy-switch`)
Tambahkan fungsi berikut ke `~/.bashrc` (atau `~/.zshrc`) agar mudah dipakai via SSH/Termius untuk login awal akun baru:
```bash
cat <<'EOF' >> ~/.bashrc

# >>> AGY MULTI-ACCOUNT SWITCHER >>>
agy-who() {
  local link="$HOME/.gemini/antigravity-cli"
  if [ -L "$link" ]; then
    local target
    target="$(readlink -f "$link")"
    local name="${target##*antigravity-cli-}"
    local auth="belum login"
    [ -f "$target/antigravity-oauth-token" ] && auth="logged in ✅"
    echo "Active AGY profile: ${name} (${auth}) -> ${target}"
  else
    echo "Active AGY profile: default (non-symlink: ${link})"
  fi
}

agy-switch() {
  local name="${1:-}"
  local target="$HOME/.gemini/antigravity-cli-${name}"
  local link="$HOME/.gemini/antigravity-cli"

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
  if command -v pm2 >/dev/null 2>&1 && pm2 status agy-chat-bridge 2>/dev/null | grep -q 'online'; then
    pm2_was_online=1
    pm2 stop agy-chat-bridge >/dev/null
  fi

  ln -sfn "$target" "$link"

  if [ "$pm2_was_online" -eq 1 ]; then
    pm2 start agy-chat-bridge >/dev/null
  fi

  echo "✅ Berhasil switch ke AGY profil: ${name}"
  agy-who
}
# <<< AGY MULTI-ACCOUNT SWITCHER <<<
EOF

source ~/.bashrc
```

### Langkah 3 — Login OAuth Sekali untuk Akun Kedua
Login OAuth cukup dilakukan sekali per akun lewat SSH:
```bash
agy-switch akun2
agy
```
Ikuti proses login Google di terminal. Setelah selesai masuk ke prompt `agy`, ketik `/exit`, lalu verifikasi dan kembalikan ke `akun1` (atau tetap di `akun2`) serta nyalakan PM2:
```bash
agy-who
agy-switch akun1
pm2 start agy-chat-bridge
```

### Langkah 4 — Switch Kapan Saja dari Telegram
Di chat Telegram bot:
- Ketik `/account` (atau `/akun`) → muncul tombol inline semua profil di `~/.gemini/antigravity-cli-*` lengkap dengan tanda aktif (`✅`) dan status login.
- Atau langsung ketik `/account akun2`.
- Ketik `/status` atau `/usage` untuk memastikan akun aktif yang sedang digunakan.
- *(Opsional)* Tambahkan label singkat agar mudah diingat di tombol Telegram:
  ```bash
  echo "personal" > ~/.gemini/antigravity-cli-akun1/.label
  echo "kantor"   > ~/.gemini/antigravity-cli-akun2/.label
  ```

> **Catatan Keamanan & Aturan Nama Profil:**
> - Nama profil harus cocok dengan pola `^[a-z0-9][a-z0-9._-]*$` (mis. `akun1`, `akun2`, `work`, `personal`).
> - `agy-bridge` memiliki safety guard: jika `~/.gemini/antigravity-cli` masih berupa folder asli (bukan symlink), switch akan ditolak agar data akun eksisting tidak tertimpa.
> - Setiap profil terisolasi penuh (OAuth token, history, dan kuota masing-masing), dan `agy-bridge` menyimpan `conversation_id` per akun sehingga bolak-balik `akun1 ↔ akun2` tidak kehilangan konteks chat.

---

## 7. Jadwal Proaktif (`/cron`) & Mode 0-Token (`script:`)
Dari chat Telegram, kamu bisa langsung mengelola jadwal:
- **Mode `script:` (0 token — direkomendasikan untuk audit/monitoring/reminder deterministik):**
  ```text
  /cron add 30 7 * * * | script: python3 /path/ke/audit.py
  ```
  Jika script mencetak `[SILENT]`, bot tidak mengirim pesan ke Telegram (anti-spam).
- **Mode `agent` (memakai `agy` untuk tugas analisis/bahasa alami):**
  ```text
  /cron add in 30m | Ingatkan saya cek deployment
  /cron add every 6h | Ringkas error terbaru di log aplikasi
  ```
- Kelola jadwal: `/cron`, `/cron toggle <id>`, `/cron del <id>`.

---

## 8. Checklist Hardening Keamanan
Setelah bot berjalan normal, pastikan izin file sensitif terkunci:
```bash
chmod 600 /opt/tools/agy-bridge/.env*
chmod 600 /opt/tools/agy-bridge/data*/bridge.sqlite
```
- Gunakan **mode `script:`** untuk cron rutin agar tidak memicu panggilan LLM otomatis berulang di jam tetap.
- Jangan jalankan reverse-proxy OAuth unofficial untuk Antigravity di server yang sama.

---

## 9. Update di Masa Depan
```bash
cd /opt/tools/agy-bridge
git pull origin main
npm ci
npm run build
npm test
pm2 restart all
```
