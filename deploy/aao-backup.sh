#!/usr/bin/env bash
# Backup of the bot's data (/var/lib/aao-bot) while the bot keeps running.
# memory.db is SQLite in WAL mode: a plain `cp` can produce a corrupt copy, so it is copied
# with SQLite's online backup API. MEMORY.md is not backed up: the bot rebuilds it on start.
# Run as root: sudo /opt/aao/src/deploy/aao-backup.sh   (keeps the last 14 days)
set -euo pipefail

SRC=/var/lib/aao-bot
ROOT=/var/backups/aao
SQLITE=/opt/aao/src/node_modules/better-sqlite3
KEEP_DAYS=14

dest="$ROOT/$(date +%Y%m%d-%H%M%S)"
umask 077
install -d -m 0700 "$ROOT" "$dest"

node -e '
const Database = require(process.argv[1]);
const db = new Database(process.argv[2], { readonly: true, fileMustExist: true });
db.backup(process.argv[3])
  .then(() => {
    db.close();
    // One self-contained file (no -wal/-shm); the bot switches it back to WAL when it opens it.
    const copy = new Database(process.argv[3]);
    copy.pragma("journal_mode = DELETE");
    const check = copy.pragma("integrity_check", { simple: true });
    copy.close();
    if (check !== "ok") throw new Error(`integrity_check: ${check}`);
  })
  .catch((err) => { console.error(err.message); process.exit(1); });
' "$SQLITE" "$SRC/aao/memory.db" "$dest/memory.db"

# Remaining small files (settings.json, digest state, MCP token). Logs and the /recall index
# (recall.db, a cache rebuilt from OpenCode's history) are left out.
tar -C "$SRC" --exclude=./logs --exclude='./aao/memory.db*' --exclude='./aao/recall.db*' --exclude=./aao/export -czf "$dest/bot-files.tar.gz" .

find "$ROOT" -mindepth 1 -maxdepth 1 -type d -mtime +"$KEEP_DAYS" -exec rm -rf {} +
echo "backup: $dest"
