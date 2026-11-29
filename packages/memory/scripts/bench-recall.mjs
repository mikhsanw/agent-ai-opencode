// Benchmark S6: /recall pada ~1.000 sesi harus < 1 detik. Usage: npm run build && node scripts/bench-recall.mjs [sesi] [pesan/sesi]
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RecallIndex } from "../dist/index.js";

const SESSIONS = Number(process.argv[2] ?? 1000);
const MESSAGES = Number(process.argv[3] ?? 30);
const words = (
  "saya mau pasang nginx di server staging tolong cek konfigurasi database laravel migrasi gagal karena kolom email " +
  "duplikat deploy docker compose image terlalu besar redis cache timeout postgres replika lambat cron backup harian " +
  "sertifikat ssl kedaluwarsa certbot renew firewall ufw port 8080 terbuka queue worker supervisor restart memori habis " +
  "freqtrade strategi rsi bollinger api telegram webhook polling bot token react vite build error typescript strict mode"
).split(" ");
let seed = 42;
const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
const sentence = (n) => Array.from({ length: n }, () => words[Math.floor(rand() * words.length)]).join(" ");

const dir = mkdtempSync(join(tmpdir(), "aao-bench-recall-"));
const index = new RecallIndex(join(dir, "recall.db"));
let t = performance.now();
for (let s = 0; s < SESSIONS; s++) {
  const messages = Array.from({ length: MESSAGES }, (_, m) => ({
    role: m % 2 ? "assistant" : "user",
    time: 1_700_000_000_000 + s * 1e6 + m,
    text: sentence(m % 2 ? 70 : 20),
  }));
  // A few rare words so selective queries have few hits.
  if (s % 97 === 0) messages[3].text += " kubernetes ingress kacau";
  index.replaceSession(
    { id: `ses_${s}`, title: sentence(4), directory: `/srv/workspace/app${s % 5}`, created: s, updated: s, busy: false },
    messages,
  );
}
const buildMs = performance.now() - t;
const { sessions, chunks } = index.stats();
const sizeMb = statSync(join(dir, "recall.db")).size / 1048576;

const queries = ["nginx", "migrasi laravel", "kubernetes", "kubernetes ingress", "sertifikat ssl kedaluwarsa", "tidakadakatainidimanapun", "docker redis postgres"];
const results = [];
for (const q of queries) {
  index.search(q); // warm
  const times = [];
  let hits = 0;
  for (let i = 0; i < 20; i++) {
    t = performance.now();
    hits = index.search(q).hits.length;
    times.push(performance.now() - t);
  }
  times.sort((a, b) => a - b);
  results.push({ q, hits, p50: times[10], max: times[19] });
}
index.close();
rmSync(dir, { recursive: true, force: true });

console.log(`indeks: ${sessions} sesi, ${chunks} potongan, ${sizeMb.toFixed(1)} MB, dibangun dalam ${(buildMs / 1000).toFixed(1)} dtk`);
for (const r of results) console.log(`  "${r.q}": ${r.hits} sesi, p50 ${r.p50.toFixed(1)} ms, maks ${r.max.toFixed(1)} ms`);
const worst = Math.max(...results.map((r) => r.max));
console.log(`terlama: ${worst.toFixed(1)} ms → ${worst < 1000 ? "LULUS" : "GAGAL"} (S6: < 1000 ms)`);
process.exit(worst < 1000 ? 0 : 1);
