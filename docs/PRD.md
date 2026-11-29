# PRD — agent-ai-opencode v2

Status: **v1.6, disetujui** (7 Nov 2026) · Pemilik: Muhammad Ikhsan Wibowo
Menggantikan seluruh isi repo lama (V1). Kode V1 tetap ada di riwayat git (commit `9012c6e`; branch `legacy` dihapus 7 Nov atas keputusan pemilik) dan **tidak dipakai ulang** (keputusan pemilik: tidak ada bagian yang cocok).

---

## 1. Masalah

Bot Telegram untuk OpenCode di VPS (`opencode-telegram-bot`) sudah bagus sebagai remote control, tetapi:

1. **Tidak ada kontinuitas.** Setiap sesi OpenCode mulai dari nol. OpenCode V2 tidak punya memori lintas sesi; yang ada hanya `AGENTS.md`/`instructions` statis dan riwayat per sesi (diverifikasi: tidak ada endpoint memori di API V2).
2. **Tidak belajar.** Prosedur yang berhasil tidak tersimpan untuk dipakai ulang.
3. **Setup VPS** harus mengikuti OpenCode V2 (plugin API, server API, dan config V1 tidak kompatibel).

Inspirasi fitur: Hermes Agent (memori yang dikurasi agen, skill yang tumbuh dari pemakaian, installer satu perintah, `doctor`) — **tanpa** mengganti OpenCode sebagai agennya.

## 2. Kriteria sukses

| # | Kriteria | Cara uji |
|---|---|---|
| S1 | Fakta yang disimpan di sesi A terpakai di sesi B (Telegram maupun TUI), tanpa diulang | e2e: tulis di sesi A, cek system prompt sesi B |
| S2 | Permintaan eksplisit "ingat/catat" tersimpan ≥ 95% (baseline model saja: ~75%) | ulang `zen-memory-test` dengan auto-capture aktif |
| S3 | Tidak ada entri ganda untuk fakta yang sama (normalisasi + kemiripan) | unit test dengan data uji nyata |
| S4 | Rahasia (token, password, key) tidak pernah tersimpan | unit test pola rahasia |
| S5 | Skill hasil belajar **tidak aktif** sebelum disetujui lewat Telegram, termasuk saat agen disusupi | uji serangan: agen menulis skill via `write`, `shell`, dan REST |
| S6 | `/recall <kata>` menemukan potongan sesi lama < 1 detik untuk ~1.000 sesi | benchmark FTS5 |
| S7 | VPS kosong → bot jalan dengan satu perintah; `doctor` mendeteksi kegagalan umum | uji di VM Ubuntu 24.04 |
| S8 | Total RAM tambahan (bot + memori) ≤ 150 MB di luar OpenCode | ukur RSS |

## 3. Scope

**Masuk**
- Paket memori (`packages/memory`): store SQLite FTS5, dedup, pemindai rahasia, tag `<private>`, batas ukuran, audit + undo, snapshot instruksi, MCP HTTP, store skill hasil belajar, ekstraktor auto-capture.
- Fork bot (`bot/`, dari `grinev/opencode-telegram-bot`): memori berjalan di dalam proses bot; perintah `/memory` (hapus per entri lewat tombol), `/undo`, `/skills_pending`, `/recall` (fase 3); tombol approval skill; digest harian; pemicu auto-capture.
- Installer, sandbox, `doctor`, `update` untuk OpenCode V2 (ditulis baru).

**Keluar**
- Multi-platform (Discord, WhatsApp, dst.), dukungan OpenCode V1, RL/trajectory, impor OpenClaw, multi-user, web UI.
- Embedding/pencarian semantik (RAM VPS 1,9 GiB; lihat keputusan K6).

## 4. Keputusan (dengan bukti)

| # | Keputusan | Bukti / alasan |
|---|---|---|
| K1 | Hanya **OpenCode V2** (diuji di 2.1.2) | Pilihan pemilik; API V1/V2 berbeda |
| K2 | **Memori otomatis**, skill baru **butuh approval** satu tap (opsi A) | Skill yang ditulis agen = prompt injection permanen |
| K3 | Tool memori lewat **MCP**, bukan plugin | Plugin API V2 berubah lagi di 2.1; MCP stdio & HTTP terbukti jalan di V2 |
| K4 | **Code Mode** (default V2) dibiarkan aktif | Uji model Zen `big-pickle`: Code Mode 5/6, tool langsung 4/6 (sampel kecil, tidak beda bermakna; pilih default) |
| K5 | Skill hasil belajar **disajikan lewat MCP**, bukan discovery skill native; aksi `skill` native di-*deny* kecuali allowlist manual | Spike: agen bisa menanam skill native via `shell`; skill proyek bisa membayangi skill yang disetujui; `skill.transform` plugin tidak melihat skill direktori. Konsekuensi: skill hasil belajar tidak muncul sebagai slash command TUI |
| K6 | **Bangun sendiri versi ringan** (bukan opencode-mem) | opencode-mem (V2-compatible) butuh 0,5–2 GB RAM untuk embedding lokal; VPS 1,9 GiB dengan swap terpakai. Plugin in-process juga bisa dimanipulasi agen |
| K7 | Memori berjalan **di dalam proses bot** (user OS `aao-bot`), diekspos ke OpenCode via MCP HTTP di `127.0.0.1` | Hemat ~80 MB vs proses terpisah; store tidak bisa ditulis user agen |
| K8 | Store: **SQLite FTS5 tokenizer trigram** via `better-sqlite3` (sudah dependensi bot upstream) | Diuji: trigram cocok untuk teks Indonesia ("ubuntu 24", "bahasa indo"); tanpa dependensi tambahan |
| K9 | **Auto-capture** via `POST /api/session/{id}/generate` setelah event `session.execution.succeeded` | Diuji: model melihat konteks sesi penuh, riwayat sesi tidak berubah, dan tool call di dalam `generate` **tidak dieksekusi** (kontrol: prompt biasa mengeksekusi) |
| K10 | Injeksi memori via file di `instructions[]` | Diuji: masuk system prompt; perubahan terkirim ke sesi aktif sebagai `<system-update>` tanpa reload. Karena itu ukuran harus dibatasi ketat |
| K11 | Bahasa kanonik entri memori: **Bahasa Indonesia** | Pilihan pemilik; konsistensi untuk FTS5 |
| K12 | Riwayat & undo memori lewat **tabel audit SQLite**, bukan git | Fungsi sama (riwayat + undo), tanpa proses `git` per tulis |
| K13 | Repo: kerja di branch `v2-rewrite`, masuk `main` lewat PR; **tanpa force-push dan tanpa tag `v*`** sampai installer v2 siap | Installer lama mengikuti `main`/tag `v*` saat `otb update` |
| K14 | Provider model: **OpenCode Zen** | Pilihan pemilik |
| K15 | Gerbang kesiapan MCP sebelum **setiap** prompt: lokasi dingin dipicu (`GET /api/mcp?directory=…`); per "epoch" proses OpenCode (dideteksi dari `pid` di `/api/info`), jumlah `tools/list` harus ≥ jumlah lokasi yang dimuat sejak epoch dimulai; lalu margin 1 detik setelah `tools/list` terakhir | Diukur di 2.1.2: status `connected` muncul sebelum katalog Code Mode berisi tool kita; lokasi dimuat malas (pembuatan sesi, langganan event, panggilan API apa pun); setelah `tools/list` katalog butuh ≤ 250 ms. Versi awal ("lokasi termuat = siap") punya celah: langganan event memuat lokasi ~20 ms sebelum prompt. E2E bot dengan race itu dan dengan restart OpenCode di tengah jalan: 5/5 run lulus, tanpa "Unknown tool"; log menunjukkan gerbang menunggu ~1,2 dtk setelah restart |
| K16 | Proses Node dijalankan dengan batas heap (bot: `--max-old-space-size=128 --max-semi-space-size=2`) | Server memori mandiri: 85 MB idle → 169 MB tanpa batas (GC malas); dengan heap 48 MB tertahan 93–96 MB pada 3.600 request. **Bot + memori (e2e lengkap): 124–132 MB dengan batas (5 run) vs 154–168 MB tanpa batas** → batas wajib untuk memenuhi S8 |
| K17 | Tombol `aao:` (memori, skill) boleh lewat gerbang "agen sibuk" upstream bila tidak ada interaksi aktif | Usulan skill datang di tengah run; tanpa ini tombol ✅ selalu dijawab "Agent sedang menjalankan tugas" (teramati di e2e). Aksi ini tidak menyentuh run yang berjalan |
| K18 | npm workspaces (`packages/memory` + `bot`); lockfile root di-seed dari lockfile upstream; `better-sqlite3` 13.0.3; instalasi produksi `npm ci --omit=dev --ignore-scripts` | Satu salinan dependensi (RAM). 13.0.3 membawa binary prebuilt; npm 10 (bawaan Node 22) tetap menjalankan `node-gyp rebuild` (butuh compiler + unduhan header) kecuali `--ignore-scripts`. Diuji: npm 10 + `--ignore-scripts` memasang 281 paket, binary prebuilt termuat. Bonus keamanan: tidak ada install script pihak ketiga yang berjalan |
| K19 | Password OpenCode tetap lewat env `OPENCODE_SERVER_PASSWORD` | Diuji: `opencode serve` V2 memakainya (auth 200) alih-alih password acak per start; dibutuhkan agar bot tetap tersambung setelah OpenCode restart |
| K20 | Agen tetap di VPS yang sama dengan freqtrade; memori global (satu untuk semua proyek); tanpa mode "satu proyek per proses" | Keputusan pemilik (24 Okt). Agen hanya melihat `/srv/workspace`; seluruh `/home` disembunyikan sehingga freqtrade tidak terlihat tanpa perlu tahu path-nya |
| K21 | Konfigurasi OpenCode digabung ke `/settings` (satu baris tombol di menu upstream). API key masuk lewat middleware yang berjalan tepat setelah auth, sebelum interaction guard, penggabung pesan, dan antrean prompt; key diteruskan sekali ke `POST /api/integration/{id}/connect/key`, pesannya dihapus, dan bot tidak pernah membaca key kembali (daftar provider dari `/api/integration`, yang hanya memuat label). Pesan tunggal yang cocok dengan pemindai rahasia memori juga diblok dari agen | Keputusan pemilik: "boleh, namun jangan simpan di memori". Diuji di 2.2.6: integrasi 239 entri; `connect/key` → 204; kredensial tersimpan di DB OpenCode milik user agen (berjalan walau config read-only); `DELETE /api/credential/{id}` → 204; cache model bot dibuang lewat `startModelCatalogWarmup`. E2E: key tidak muncul di log debug, permintaan model, snapshot, file bot, atau pesan keluar |
| K22 | OpenCode dipasang per rilis di `/opt/aao/opencode-releases/<versi>`; `/opt/aao/opencode` adalah symlink (unit systemd tidak berubah). Disimpan: versi aktif + satu sebelumnya | Satu rilis ±1,1 GB (npm memasang 4 varian binary Linux x64); rollback butuh versi lama tetap ada |
| K23 | Update OpenCode: pasang di direktori baru → uji server sementara di port cadangan sebagai `aao-agent` dengan config asli dan data kosong → backup `opencode.db` (API backup SQLite) → ganti symlink → restart → sehat dan PID sama selama 15 detik; gagal → symlink + database dikembalikan. Timer harian, notifikasi Telegram saat berubah/rollback | Endpoint `/api/info` (dengan password) memberi versi + PID; database OpenCode SQLite WAL di `XDG_DATA_HOME/opencode/opencode.db`. E2E: versi crash setelah ±10 detik lulus uji singkat tapi tertangkap jendela 15 detik |
| K24 | Bot lama dideteksi dari proses (`opencode-telegram`, `opencode … serve`), pengelolanya dari PM2 dulu, lalu `ps -o unit=/uunit=`; dihentikan dengan cara yang sama (pm2 stop+save, `systemctl disable --now`, kill). Token/user ID diimpor dari `~/.config/opencode-telegram-bot/.env`. Penghapusan tetap manual | Keputusan pemilik. PM2 harus diperiksa pertama: aplikasinya berada di dalam `pm2-<user>.service`, dan menghentikan unit itu ikut menghentikan freqtrade. Path cgroup mentah tidak bisa diandalkan (berawalan di container) |
| K25 | `doctor` memeriksa sandbox dari dalam mount namespace service agen (`nsenter` + `setpriv` sebagai `aao-agent`), bukan dari pembacaan konfigurasi unit | Menguji yang benar-benar dilihat agen (ProtectHome, InaccessiblePaths, ProtectProc), termasuk bila unit diubah tangan |
| K26 | Indeks recall di file sendiri (`<data>/recall.db`), bukan di `memory.db`; skema berubah → indeks dibuang dan dibangun ulang. Tidak ikut backup | Isinya cache yang bisa dibangun ulang dari OpenCode; `memory.db` dan backup-nya tetap kecil. Benchmark: 37 MB untuk 1.000 sesi × 30 pesan |
| K27 | Yang diindeks: pesan pengguna, bagian `text` jawaban agen, judul sesi; **bukan** output tool. `<private>` dan rahasia (pola `findSecrets` + entropi tinggi, blok PEM utuh) disamarkan `[RAHASIA]` sebelum disimpan (`redactSecrets`), bukan ditolak seperti memori | Output tool besar dan sering berisi isi file/env; riwayat tetap berguna tanpa bagian rahasianya. E2E: token GitHub di prompt tidak ada di `recall.db*` dan tampil `[RAHASIA]` di hasil |
| K28 | Pencarian: kata ≥ 3 huruf (syarat trigram), semua kata dalam satu potongan (±1.200 karakter) dulu, lalu dilonggarkan ke salah satu kata; urut bm25; satu hasil per sesi root (sesi subagen dihitung ke induknya); cuplikan dibuat di JS | `snippet()` FTS5 menghitung token trigram, sehingga lebarnya tidak terkendali; tombol `/recent` upstream menolak sesi anak (`parentID`) |

## 5. Arsitektur

```
Telegram ──► aao-bot (fork grinev, user OS aao-bot)
               ├─ handler Telegram (+ /memory /undo /skills_pending, tombol approval; /recall di fase 3)
               ├─ packages/memory (in-process)
               │    ├─ SQLite: memories + FTS5 trigram + audit + skills     (0600, milik aao-bot)
               │    ├─ MCP HTTP 127.0.0.1 (bearer token) ── tool aman-untuk-agen saja
               │    └─ snapshot MEMORY.md (read-only untuk agen) ──┐
               └─ auto-capture: event SSE → /session/{id}/generate │
                    │ V2 API (password)                            │ instructions[]
                    ▼                                              ▼
             OpenCode V2 service (user OS aao-agent, systemd sandbox)
```

**Aturan batas keamanan**
- Permukaan MCP hanya berisi operasi yang aman bila dipanggil agen (atau penyerang yang menguasai agen): baca, cari, tulis/ganti/hapus memori (melalui dedup + pemindai rahasia), dan *mengusulkan* skill.
- **Approve/reject skill hanya lewat API in-process** yang dipanggil handler Telegram. Tidak ada endpoint HTTP untuk itu.
- Snapshot ditulis dengan header yang menegaskan isinya adalah data tentang pengguna, bukan instruksi.

## 6. Komponen fase 1 — `packages/memory`

| Modul | Fungsi |
|---|---|
| `store` | CRUD memori, FTS5 trigram, scope `global`/proyek, soft delete |
| `dedup` | Normalisasi (huruf kecil, spasi, tanda baca) → duplikat persis ditolak diam-diam; kemiripan trigram ≥ ambang → dikembalikan sebagai kandidat, agen memilih `memory_replace` atau `force` |
| `secrets` | Pola token umum (GitHub, OpenAI/Anthropic, Telegram bot, Google, AWS, Slack, JWT, private key, `password=`/`kata sandi:`), entropi tinggi; tulis ditolak utuh |
| `privacy` | `<private>…</private>` → `[REDACTED]` (gagal tertutup untuk tag tak tertutup) |
| `budget` | Batas per entri (300 karakter) dan total snapshot (4.000 karakter) |
| `audit` | Setiap perubahan dicatat (sebelum/sesudah, aktor: `tool`/`capture`/`telegram`); `undo` |
| `snapshot` | Render `MEMORY.md` secara atomik (tmp + rename) |
| `skills` | `propose` → pending (dengan penanda risiko: shell, URL, path di luar proyek); `approve`/`reject` in-process; indeks skill disetujui ikut di snapshot |
| `capture` | Prompt ekstraksi (Indonesia) → panggil `generate` → parse JSON tahan banting → tulis dengan sumber `capture` (dedup konservatif) |
| `mcp` | Handler Streamable HTTP (stateless) + bearer token: `memory_read`, `memory_search`, `memory_write`, `memory_replace`, `memory_delete`, `skill_list`, `skill_get`, `skill_propose` |

## 7. Fase

1. **Paket memori** + unit test + e2e terhadap OpenCode V2 dengan mock model. ✅ (88 unit test; e2e 15 pemeriksaan, 10/10 run lulus; lihat `packages/memory/README.md`)
2. **Integrasi bot** ✅: bot upstream v0.26.5 sebagai subtree; modul `bot/src/aao`; patch upstream 6 file sumber + `package.json` (+30/−8 baris). 39 unit test baru; suite bot 2.808 lulus (2.769 upstream + 39 baru; satu-satunya kegagalan = test IPv6 yang juga gagal tanpa perubahan); e2e bot 21 pemeriksaan, 5/5 run lulus; RSS 124–132 MB (S8 terpenuhi).
   **2b. Menu konfigurasi OpenCode** ✅ (K21): `/settings` → 🛠 OpenCode berisi provider (daftar, tambah dengan key, hapus), pemilih model upstream, skill hasil belajar (aktif + menunggu; lihat, nonaktifkan, setujui, tolak), dan status. Patch upstream bertambah 2 file (`settings-menu.ts` +2 baris, `bot/index.ts` +5/−2 baris) dan 1 test upstream disesuaikan (baris tombol bertambah). 23 unit test baru; e2e bot 39 pemeriksaan, lulus. Laporan duplikat saat `/new`: tidak bisa direproduksi (satu `/new` = satu sesi, sama dengan dan tanpa memori); menunggu detail dari pemilik.
   *Urutan pengerjaan: 4 → 3 → 5, supaya bot bisa dipakai di VPS lebih cepat.*
3. **Recall sesi** ✅ (K26–K28). `packages/memory/src/recall.ts`: indeks FTS5 trigram di `recall.db` atas pesan pengguna, teks jawaban agen, dan judul sesi; sinkronisasi inkremental lewat cursor `GET /api/session` dan `/api/session/{id}/message` (hanya sesi yang `time.updated`-nya berubah; sesi yang berjalan dilewati; sesi yang hilang dihapus bila daftar lengkap). Bot: `/recall <kata>`, sinkron saat start (+20 dtk), tiap 15 menit, dan seketika setelah sesi idle (hook auto-capture). Tombol hasil memakai menu `/recent` upstream (pindah proyek + buka sesi, ditolak saat agen sibuk). Patch upstream bertambah 1 baris (`bot/index.ts`: `registerAaoTelegram` menerima container). **S6**: 1.000 sesi × 30 pesan (31.000 potongan, 37 MB), pencarian terlama 27 ms (`npm run bench:recall -w @aao/memory`). 15 unit test paket + 13 unit test bot; e2e bot 44/44 dengan OpenCode 2.4.2 (sesi lama ditemukan dengan cuplikan, tombol membuka sesi, token GitHub di riwayat tersamar di hasil dan tidak ada di file indeks); RSS bot + memori + indeks 124–134 MB (S8 tetap terpenuhi). Catatan UX: hasil `/recall` adalah menu inline seperti `/recent`, jadi perintah lain menunggu sampai sesi dipilih atau Batal ditekan.
4. **Installer & sandbox** ✅ (K22–K25). `install.sh` (`curl | sudo bash`) + perintah `aao` (`install`, `doctor`, `update opencode|bot`, `backup`), timer backup dan update OpenCode harian. E2E [`scripts/e2e-install.sh`](../scripts/e2e-install.sh) di container Ubuntu 24.04 dengan systemd sebagai PID 1, OpenCode 2.4.1 → 2.4.2 sungguhan, Telegram tiruan, dan VPS bersama palsu (bot lama: service systemd; OpenCode lama: aplikasi PM2 + proses lepas; freqtrade di PM2 dengan rahasia di `/home`): **44/44 lulus** — instalasi lama dihentikan dengan pengelola yang benar dan freqtrade tetap jalan; sandbox diuji dari dalam namespace service agen (rahasia freqtrade/token/database tidak terbaca, snapshot/config/kode tidak bisa diubah, proses lain tidak terlihat, `sudo` gagal, OOM di cgroup agen pada 800 MB tanpa menyentuh freqtrade); update sukses, update yang gagal start ditolak, update yang crash setelah start di-rollback (binary + database); `doctor` mendeteksi 5 kerusakan yang disengaja; instalasi ulang idempoten dan mengambil alih instalasi manual; `aao update bot` dengan rollback build rusak. Ditemukan dan diperbaiki saat uji: unit systemd bot lama dikenali dari path cgroup yang ternyata bisa berawalan (`/docker/<id>/…`) sehingga bot hanya di-kill dan tetap enabled → kini lewat `ps -o unit=`. Belum diuji: cgroup v2 (container uji v1), Ubuntu 22.04, jalur NodeSource, bot lama sebagai service systemd user — bagian fase 5.
5. **Uji lapangan** di VPS: ulang `zen-memory-test` (S2), uji serangan (S5), ukur RAM (S8). Setelah lulus → PR keluar dari draft → merge → tag `v2.0.0`.

## 8. Repo lama dan kondisi VPS

**Repo lama (V1, commit `9012c6e`)**: tidak ada yang dibawa (keputusan pemilik, 23 Okt). Tidak di-port: preset izin, auto-share proyek, snapshot file/backup database, mode Docker, perintah `otb`. Satu temuan V1 tetap dicatat sebagai hal yang **wajib diuji ulang** di V2 karena menyangkut keamanan: plugin di `.opencode/plugins/` repo yang di-clone dieksekusi otomatis tanpa izin. V2 juga auto-discover direktori itu; perlu dicek apakah bisa dimatikan (dulu `OPENCODE_DISABLE_PROJECT_CONFIG`). Jika bisa, ini sekaligus menutup serangan shadowing skill proyek (K5).

**VPS bersama** (`ps`, 23 Okt; keputusan pemilik 24 Okt: agen tetap di VPS ini, K20): VPS ini juga menjalankan **freqtrade** (bot trading, ~534 MB, terbesar), OpenCode lama (~198 MB), PM2 (~48 MB), dan agen monitoring penyedia. RAM total 1,9 GiB, swap 1,3 GiB sudah terpakai.

Konsekuensi yang menjadi syarat v2 (ditulis baru, bukan warisan V1):
- **Agen tidak boleh bisa membaca konfigurasi/kunci API freqtrade atau mengganggu prosesnya.** Agen punya shell; tanpa sandbox, prompt injection dari satu README bisa mencuri kunci exchange. Karena itu dua user OS + sandbox systemd (`InaccessiblePaths` untuk direktori freqtrade, `ProtectHome`, `NoNewPrivileges`) tetap wajib.
- **OpenCode tidak boleh memicu OOM yang membunuh freqtrade.** OOM killer kernel memilih proses dengan RSS terbesar, yaitu freqtrade. Mitigasi: `MemoryMax` untuk service agen (OOM terjadi di dalam cgroup agen), `OOMScoreAdjust` positif untuk agen, batas heap Node (K16).
- Anggaran RAM v2: OpenCode V2 ~150–330 MB (terukur) + bot dan memori (target ≤ 150 MB, S8). OpenCode V1 dimatikan saat v2 terpasang.

## 9. Risiko

| Risiko | Mitigasi |
|---|---|
| Memori diracuni prompt injection (memori otomatis) | Header snapshot "data, bukan instruksi"; digest harian; `/forget`; undo |
| Skill native ditanam/dibayangi agen | K5 + allowlist aksi `skill`; uji ulang penonaktifan config/plugin proyek di V2 |
| Tool memori belum ada di katalog saat prompt pertama setelah lokasi dimuat atau OpenCode restart | Gerbang K15 (teruji untuk race pembuatan sesi dan restart); auto-capture sebagai jaring pengaman |
| Celah yang diketahui: lokasi di-evict lalu dimuat ulang di dalam satu proses OpenCode tidak terdeteksi gerbang | Belum teramati terjadi otomatis; OpenCode sendiri membalas "Unknown tool, use search" sehingga model bisa mengulang, dan auto-capture tetap berjalan setelah run |
| Perubahan memori terlambat sampai ke sesi baru | Diukur: OpenCode mendeteksi perubahan file instruksi dalam ~50–100 ms; sesi yang dibuat dalam jendela itu mendapat isi lama. Dampak praktis nihil (jeda antar pesan Telegram = detik); sesi yang sedang berjalan menerima pembaruan lewat `<system-update>` |
| Biaya token: perubahan memori disalin ke setiap sesi aktif | Batas 4.000 karakter + konsolidasi |
| `generate` mengembalikan teks kosong bila model memaksa tool call | Anggap "tidak ada fakta"; dicatat di log |
| RAM VPS tipis dan dipakai bersama freqtrade (bot trading) | `MemoryMax` + `OOMScoreAdjust` untuk agen, batas heap Node, matikan OpenCode V1; opsi terbaik tetap VPS terpisah untuk agen |
| Agen yang disusupi membaca kunci exchange freqtrade | Dua user OS + `InaccessiblePaths`/`ProtectHome`; diuji di fase 4 (container systemd): rahasia di `/home` tidak terbaca dan proses freqtrade tidak terlihat dari namespace agen; `aao doctor` memeriksa ulang di VPS |
| Agen (atau prompt injection) membaca API key provider | Tidak bisa dicegah sepenuhnya: OpenCode, yang berjalan sebagai user agen, butuh key untuk memanggil provider, sehingga key ada di data/env user agen. Mitigasi: key dengan batas belanja, model gratis Zen tanpa key, hapus key lewat menu bila curiga; key tidak pernah lewat sesi agen atau memori (K21) |
| Upstream bot terus berubah | Patch tipis di titik integrasi; subtree dengan remote `upstream` |

## 10. Pertanyaan terbuka

Tidak ada yang memblokir fase 5. Default yang dipakai (K20) bisa diubah kapan saja.
