#!/usr/bin/env bash
# E2E for install.sh and `aao` in an Ubuntu 24.04 container with systemd as PID 1.
# Needs Docker (privileged containers) and network access to the npm registry.
# The container stands in for the shared VPS: an old bot (systemd unit), an old OpenCode (PM2 app),
# a stray old OpenCode process, and a "freqtrade" PM2 app with secrets in /home that must survive.
# Telegram is faked (scripts/fake-telegram.mjs). Usage: scripts/e2e-install.sh
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
WORK=$(mktemp -d /tmp/aao-e2e-install.XXXXXX)
C=aao-e2e-install
TG_PORT=18999
CTL_PORT=18998
OLD_TOKEN=123456789:AAtesttokentesttokentesttokentest12
USER_ID=777001
PASS=0
FAIL=0

log() { printf '\n== %s\n' "$*"; }
check() { # check <label> <shell run inside the container>
  if docker exec "$C" bash -c "$2" >"$WORK/last.out" 2>&1; then PASS=$((PASS + 1)); printf '  LULUS  %s\n' "$1"
  else FAIL=$((FAIL + 1)); printf '  GAGAL  %s\n' "$1"; show_failure; fi
}
# doctor's failed checks (✗ + hint) first, then the last lines of the output.
show_failure() { { grep -A1 '✗' "$WORK/last.out"; tail -n 12 "$WORK/last.out"; } | sed 's/^/         /'; }
run() { docker exec "$C" bash -c "$1"; }
hcheck() { # hcheck <label> <shell run on the host>
  if bash -c "$2" >"$WORK/last.out" 2>&1; then PASS=$((PASS + 1)); printf '  LULUS  %s\n' "$1"
  else FAIL=$((FAIL + 1)); printf '  GAGAL  %s\n' "$1"; show_failure; fi
}
tg() { curl -fsS "http://127.0.0.1:$CTL_PORT/$1"; }

cleanup() {
  docker rm -f "$C" >/dev/null 2>&1 || true
  [ -n "${TG_PID:-}" ] && kill "$TG_PID" 2>/dev/null || true
  rm -rf "$WORK"
}
trap cleanup EXIT

log "Snapshot kode (termasuk perubahan yang belum di-commit) sebagai branch e2e"
git clone -q "$ROOT" "$WORK/src"
(cd "$ROOT" && git ls-files -co --exclude-standard -z | tar --null -T - -cf -) | tar -C "$WORK/src" -xf -
git -C "$WORK/src" checkout -q -b e2e
git -C "$WORK/src" add -A
git -C "$WORK/src" -c user.name=e2e -c user.email=e2e@localhost commit -q -m snapshot --allow-empty

log "Helper uji"
mkdir -p "$WORK/tools"
# pm2s: "name:status" per PM2 app (matching raw `pm2 jlist` JSON with grep can mix up apps).
cat >"$WORK/tools/pm2s" <<'EOF'
#!/bin/sh
pm2 jlist | node -e 'let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => console.log(JSON.parse(s).map((a) => `${a.name}:${a.pm2_env.status}`).join(" ")))'
EOF
# tg-replied <since ms>: exit 0 if the fake Telegram saw a sendMessage at/after <since>.
cat >"$WORK/tools/tg-replied" <<EOF
#!/bin/sh
curl -fsS http://127.0.0.1:$CTL_PORT/calls | node -e 'let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => process.exit(JSON.parse(s).some((c) => c.method === "sendMessage" && c.at >= Number(process.argv[1])) ? 0 : 1))' "\$1"
EOF
chmod +x "$WORK/tools/"*

log "Image Ubuntu 24.04 + systemd"
mkdir -p "$WORK/img"
cat >"$WORK/img/Dockerfile" <<'EOF'
FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends systemd systemd-sysv dbus ca-certificates curl git openssl sudo procps && rm -rf /var/lib/apt/lists/*
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
EOF
docker build -q -t aao-e2e-vm "$WORK/img" >/dev/null

log "Telegram tiruan di 127.0.0.1:$TG_PORT"
cat >"$WORK/tg.mjs" <<EOF
import http from "node:http";
import { startFakeTelegram } from "$ROOT/scripts/fake-telegram.mjs";
const tg = await startFakeTelegram({ userId: $USER_ID });
const proxy = http.createServer((req, res) => {
  const up = http.request(tg.url + req.url, { method: req.method, headers: req.headers }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
  req.pipe(up);
});
proxy.listen($TG_PORT, "127.0.0.1");
http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname === "/send") tg.sendText(url.searchParams.get("text"));
  res.end(JSON.stringify(tg.calls.map((c) => ({ method: c.method, text: c.params.text ?? null, at: c.at }))));
}).listen($CTL_PORT, "127.0.0.1");
EOF
node "$WORK/tg.mjs" &
TG_PID=$!
sleep 1

log "Container (systemd PID 1)"
docker rm -f "$C" >/dev/null 2>&1 || true
docker run -d --name "$C" --privileged --cgroupns=host --network host \
  -v /sys/fs/cgroup:/sys/fs/cgroup:rw -v "$(dirname "$(dirname "$(readlink -f "$(command -v node)")")"):/mnt/node:ro" \
  -v "$WORK/src:/src" -v "$WORK/tools:/tools:ro" aao-e2e-vm >/dev/null
for _ in $(seq 1 30); do run 'systemctl is-system-running 2>/dev/null | grep -qE "running|degraded"' && break; sleep 1; done
# Node 22 in /usr/local (NodeSource is not reachable from this sandbox; on a VPS install.sh installs it).
run 'cp -a /mnt/node /usr/local/node22 && ln -sf /usr/local/node22/bin/node /usr/local/bin/node && ln -sf /usr/local/node22/bin/npm /usr/local/bin/npm && node -v'
# Behind an HTTPS proxy (CI or sandbox): trust its CA (E2E_CA_FILE) and send npm through it. The
# settings go to ~/.npmrc: the global npmrc is not read under `npm install --prefix`.
# Only the test environment needs this; the installer itself is unchanged.
if [ -n "${HTTPS_PROXY:-${https_proxy:-}}" ]; then
  docker cp "${E2E_CA_FILE:?set E2E_CA_FILE to the proxy CA bundle}" "$C:/usr/local/share/ca-certificates/e2e-proxy.crt"
  run "update-ca-certificates >/dev/null && npm config set proxy '${HTTPS_PROXY:-$https_proxy}' && npm config set https-proxy '${HTTPS_PROXY:-$https_proxy}' && npm config set cafile /etc/ssl/certs/ca-certificates.crt && npm view pm2 version"
fi

log "Instalasi lama palsu: bot (systemd), OpenCode lama (PM2), proses lepas, freqtrade (PM2)"
run "set -e
mkdir -p /root/.config/opencode-telegram-bot /usr/lib/node_modules/@grinev/opencode-telegram-bot/dist /opt/old-opencode /home/ubuntu/freqtrade
printf 'TELEGRAM_BOT_TOKEN=$OLD_TOKEN\nTELEGRAM_ALLOWED_USER_ID=$USER_ID\n' > /root/.config/opencode-telegram-bot/.env
echo 'setInterval(() => {}, 1e9);' > /usr/lib/node_modules/@grinev/opencode-telegram-bot/dist/index.js
printf '[Service]\nExecStart=/usr/local/bin/node /usr/lib/node_modules/@grinev/opencode-telegram-bot/dist/index.js\n[Install]\nWantedBy=multi-user.target\n' > /etc/systemd/system/opencode-telegram-bot.service
systemctl daemon-reload && systemctl enable --now opencode-telegram-bot.service
printf '#!/bin/sh\nsleep infinity\n' > /opt/old-opencode/opencode && chmod +x /opt/old-opencode/opencode
echo '{\"exchange\":{\"key\":\"FREQTRADE-SECRET-KEY\"}}' > /home/ubuntu/freqtrade/config.json && chmod 600 /home/ubuntu/freqtrade/config.json
npm install -g --no-audit --no-fund --loglevel=error pm2 >/dev/null; ln -sf /usr/local/node22/bin/pm2 /usr/local/bin/pm2
pm2 start /opt/old-opencode/opencode --interpreter /bin/sh --name opencode -- serve --port 4096 >/dev/null
pm2 start /bin/sleep --name freqtrade -- infinity >/dev/null
pm2 save >/dev/null && pm2 startup systemd -u root --hp /root >/dev/null && pm2 kill >/dev/null && systemctl start pm2-root
setsid /opt/old-opencode/opencode serve --port 4097 >/dev/null 2>&1 < /dev/null &
sleep 3; /tools/pm2s"

log "install.sh (seperti curl | sudo bash), OpenCode 2.4.1"
if ! run "cat /src/install.sh | AAO_REPO=/src AAO_REF=e2e AAO_YES=1 TELEGRAM_API_ROOT=http://127.0.0.1:$TG_PORT AAO_OPENCODE_SPEC=@opencode/cli@2.4.1 bash" 2>&1 | tee "$WORK/install.log"; then
  echo "install.sh gagal"; FAIL=$((FAIL + 1))
fi

log "Hasil instalasi"
check "bot lama (systemd) dihentikan dan dinonaktifkan" '! systemctl is-active --quiet opencode-telegram-bot && [ "$(systemctl is-enabled opencode-telegram-bot)" = disabled ]'
check "OpenCode lama (PM2) dihentikan" '/tools/pm2s | grep -qw opencode:stopped'
check "freqtrade (PM2) TETAP jalan" '/tools/pm2s | grep -qw freqtrade:online && systemctl is-active --quiet pm2-root'
check "proses OpenCode lepas dihentikan" '! pgrep -f "[o]pencode serve --port 4097"'
check "config bot lama tidak dihapus" 'test -f /root/.config/opencode-telegram-bot/.env'
check "token dan user ID diimpor" "grep -qx 'TELEGRAM_BOT_TOKEN=$OLD_TOKEN' /etc/aao/bot.env && grep -qx 'TELEGRAM_ALLOWED_USER_ID=$USER_ID' /etc/aao/bot.env"
check "OpenCode 2.4.1 lewat symlink rilis" '[ "$(readlink -f /opt/aao/opencode)" = /opt/aao/opencode-releases/2.4.1 ]'
check "service dan timer aktif" 'for u in aao-agent aao-bot aao-backup.timer aao-update.timer; do systemctl is-active --quiet $u || exit 1; done'
check "perintah aao terpasang" 'command -v aao && aao --help | grep -q doctor'
check "aao doctor lulus" 'aao doctor'
hcheck "bot menjawab pesan Telegram (/status)" "since=\$(date +%s%3N); curl -fsS 'http://127.0.0.1:$CTL_PORT/send?text=/status' >/dev/null; for i in \$(seq 1 30); do $WORK/tools/tg-replied \$since && exit 0; sleep 1; done; exit 1"

log "Sandbox agen (dari dalam namespace service aao-agent, sebagai user aao-agent)"
AG='nsenter -t $(systemctl show -p MainPID --value aao-agent) -m -- setpriv --reuid=aao-agent --regid=aao-agent --init-groups'
check "tidak bisa membaca rahasia freqtrade di /home" "! $AG cat /home/ubuntu/freqtrade/config.json"
check "tidak bisa membaca token bot" "! $AG cat /etc/aao/bot.env"
check "tidak bisa membaca database memori" "! $AG cat /var/lib/aao-bot/aao/memory.db"
check "tidak bisa mengubah MEMORY.md" "! $AG sh -c 'echo racun >> /var/lib/aao-shared/MEMORY.md'"
check "tidak bisa mengubah config OpenCode" "! $AG sh -c 'echo x >> /etc/aao/opencode/opencode/opencode.json'"
check "tidak bisa mengubah kode bot/aao" "! $AG sh -c 'echo x >> /opt/aao/src/deploy/aao'"
check "tidak bisa melihat proses freqtrade" "! $AG sh -c 'ps -eo args | grep -v grep | grep -q \"sleep infinity\"'"
check "bisa menulis workspace" "$AG sh -c 'touch /srv/workspace/.probe && rm /srv/workspace/.probe'"
check "tidak bisa sudo" "! $AG sudo -n true"
check "batas RAM: proses rakus di cgroup agen dibunuh, freqtrade selamat" '
  cg=$(systemctl show -p ControlGroup --value aao-agent)
  procs=/sys/fs/cgroup/memory$cg/cgroup.procs; [ -w "$procs" ] || procs=/sys/fs/cgroup$cg/cgroup.procs
  setpriv --reuid=aao-agent --regid=aao-agent --init-groups node -e "setTimeout(()=>{const a=[];for(;;)a.push(Buffer.alloc(64e6,1))},1500)" & hog=$!
  echo $hog > $procs; wait $hog; code=$?
  echo "kode keluar proses rakus: $code"; [ $code -eq 137 ] && /tools/pm2s | grep -qw freqtrade:online'

log "aao update opencode: 2.4.1 → 2.4.2 (sungguhan)"
check "update ke 2.4.2 berhasil" 'aao update opencode'
check "symlink ke 2.4.2, 2.4.1 disimpan untuk rollback" '[ "$(readlink -f /opt/aao/opencode)" = /opt/aao/opencode-releases/2.4.2 ] && test -d /opt/aao/opencode-releases/2.4.1'
check "notifikasi Telegram: diperbarui" "curl -fsS http://127.0.0.1:$CTL_PORT/calls | grep -q 'OpenCode diperbarui: 2.4.1'"
check "update kedua: sudah terbaru" 'aao update opencode | grep -q "sudah versi terbaru"'
check "doctor lulus setelah update" 'aao doctor'

log "Update gagal 1: versi baru tidak bisa start (uji server sementara gagal)"
run 'mkdir -p /tmp/fake-dead/bin && cd /tmp/fake-dead && printf "{\"name\":\"fake-dead\",\"version\":\"2.9.8\",\"bin\":{\"opencode\":\"bin/opencode\"}}" > package.json &&
  printf "#!/bin/sh\n[ \"\$1\" = --version ] && echo opencode v2.9.8 && exit 0\necho crash >&2; exit 1\n" > bin/opencode && chmod +x bin/opencode && npm pack -q >/dev/null'
check "update ditolak, tidak ada yang diubah" '! aao update opencode /tmp/fake-dead/fake-dead-2.9.8.tgz && [ "$(readlink -f /opt/aao/opencode)" = /opt/aao/opencode-releases/2.4.2 ] && aao doctor >/dev/null'
check "notifikasi Telegram: gagal diuji" "curl -fsS http://127.0.0.1:$CTL_PORT/calls | grep -q '2.9.8 gagal diuji'"

log "Update gagal 2: versi baru lulus uji singkat tapi crash setelah ±10 detik di service"
run 'mkdir -p /tmp/fake-crash/bin && cd /tmp/fake-crash && printf "{\"name\":\"fake-crash\",\"version\":\"2.9.9\",\"bin\":{\"opencode\":\"bin/opencode\"}}" > package.json &&
  cat > bin/opencode <<"EOF"
#!/usr/bin/env node
if (process.argv[2] === "--version") { console.log("opencode v2.9.9"); process.exit(0); }
const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
require("node:http").createServer((q, s) => { s.setHeader("content-type", "application/json"); s.end(JSON.stringify({ version: "2.9.9", pid: process.pid })); }).listen(port, "127.0.0.1");
setTimeout(() => process.exit(1), 10000);
EOF
  chmod +x bin/opencode && npm pack -q >/dev/null'
run 'sqlite_rows() { node -e "const D=require(\"/opt/aao/src/node_modules/better-sqlite3\");const d=new D(process.argv[1],{readonly:true});console.log(d.prepare(\"select count(*) n from sqlite_master\").get().n)" /var/lib/aao-agent/data/opencode/opencode.db; }; sqlite_rows > /tmp/oc-tables-before'
check "rollback otomatis ke 2.4.2" '! aao update opencode /tmp/fake-crash/fake-crash-2.9.9.tgz && [ "$(readlink -f /opt/aao/opencode)" = /opt/aao/opencode-releases/2.4.2 ] && ! test -e /opt/aao/opencode-releases/2.9.9'
check "database OpenCode dikembalikan dan utuh" 'node -e "const D=require(\"/opt/aao/src/node_modules/better-sqlite3\");const d=new D(process.argv[1],{readonly:true});if(d.pragma(\"integrity_check\",{simple:true})!==\"ok\")process.exit(1);process.exit(String(d.prepare(\"select count(*) n from sqlite_master\").get().n)===require(\"fs\").readFileSync(\"/tmp/oc-tables-before\",\"utf8\").trim()?0:1)" /var/lib/aao-agent/data/opencode/opencode.db'
check "notifikasi Telegram: dikembalikan" "curl -fsS http://127.0.0.1:$CTL_PORT/calls | grep -q 'dikembalikan ke 2.4.2'"
check "doctor lulus setelah rollback" 'aao doctor'

log "aao doctor mendeteksi kerusakan umum"
check "agen mati → doctor gagal" 'systemctl stop aao-agent; out=$(aao doctor 2>&1); code=$?; systemctl start aao-agent; echo "$out" | grep "aao-agent.service tidak aktif"; [ $code -ne 0 ]'
run 'for i in $(seq 1 60); do curl -fsS http://127.0.0.1:3100/health/ready >/dev/null 2>&1 && break; sleep 1; done'
check "token MCP tidak cocok → doctor gagal" 'cp /etc/aao/opencode/opencode/opencode.json /tmp/oc.json; sed -i "s/Bearer [0-9a-f]*/Bearer salah0000000000000000/" /etc/aao/opencode/opencode/opencode.json; out=$(aao doctor 2>&1); code=$?; cp /tmp/oc.json /etc/aao/opencode/opencode/opencode.json; echo "$out" | grep "tidak cocok"; [ $code -ne 0 ]'
check "password berbeda → doctor gagal" 'cp /etc/aao/bot.env /tmp/bot.env; sed -i "s/^OPENCODE_SERVER_PASSWORD=.*/OPENCODE_SERVER_PASSWORD=lain/" /etc/aao/bot.env; out=$(aao doctor 2>&1); code=$?; cp -p /tmp/bot.env /etc/aao/bot.env; echo "$out" | grep "berbeda"; [ $code -ne 0 ]'
check "bot lama hidup lagi → doctor gagal" 'systemctl start opencode-telegram-bot; out=$(aao doctor 2>&1); code=$?; systemctl stop opencode-telegram-bot; echo "$out" | grep "masih jalan"; [ $code -ne 0 ]'
check "izin bot.env salah → doctor gagal" 'chmod 644 /etc/aao/bot.env; out=$(aao doctor 2>&1); code=$?; chmod 600 /etc/aao/bot.env; echo "$out" | grep "seharusnya root:root 600"; [ $code -ne 0 ]'

log "aao backup"
check "backup dibuat" 'aao backup && ls /var/backups/aao/*/memory.db'

log "Instalasi ulang (idempoten) dan migrasi dari instalasi manual"
run 'sha256sum /etc/aao/agent.env /etc/aao/opencode/opencode/opencode.json > /tmp/secrets.sha'
run 'systemctl stop aao-agent && rel=$(readlink -f /opt/aao/opencode) && rm /opt/aao/opencode && mv "$rel" /opt/aao/opencode && rm -rf /opt/aao/opencode-releases'
check "install.sh ulang berhasil" "cat /src/install.sh | AAO_REPO=/src AAO_REF=e2e AAO_YES=1 bash >/tmp/reinstall.log 2>&1 || { tail -n 30 /tmp/reinstall.log; exit 1; }"
check "rahasia tidak berubah" 'sha256sum -c --quiet /tmp/secrets.sha'
check "instalasi manual dipindah ke rilis + symlink" '[ -L /opt/aao/opencode ] && [ "$(readlink -f /opt/aao/opencode)" = /opt/aao/opencode-releases/2.4.2 ]'
check "doctor lulus setelah instalasi ulang" 'aao doctor'

log "aao update bot: commit baru berhasil, commit rusak di-rollback"
echo "// e2e" >>"$WORK/src/bot/src/aao/i18n.ts"
git -C "$WORK/src" -c user.name=e2e -c user.email=e2e@localhost commit -qam "e2e: perubahan kecil"
GOOD=$(git -C "$WORK/src" rev-parse --short HEAD)
check "update ke commit baru" "aao update bot && [ \"\$(git -C /opt/aao/src rev-parse --short HEAD)\" = $GOOD ] && curl -fsS http://127.0.0.1:3100/health/live"
echo "const broken: number = 'bukan angka';" >>"$WORK/src/bot/src/aao/i18n.ts"
git -C "$WORK/src" -c user.name=e2e -c user.email=e2e@localhost commit -qam "e2e: build rusak"
check "build rusak → kembali ke commit sebelumnya, bot tetap jalan" "! aao update bot && [ \"\$(git -C /opt/aao/src rev-parse --short HEAD)\" = $GOOD ] && curl -fsS http://127.0.0.1:3100/health/live && aao doctor >/dev/null"

printf '\n%d lulus, %d gagal\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
