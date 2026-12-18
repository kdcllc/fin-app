#!/usr/bin/env bash
# Regenerate the ten site screenshots (site/screenshots/*.png) from a FICTITIOUS demo book.
#
#   scripts/site-screenshots/capture.sh [--book <path>] [--rebuild] [--keep]
#
# What it does, all inside one fresh temp dir it creates (mktemp -d):
#   1. Starts a private Xvfb display and isolated HOME / XDG_* dirs.
#   2. Launches the real app once so the app itself creates and migrates the book, then stops it.
#   3. Seeds the book through the core layer (seed.ts: accounts, ~3 months of transactions,
#      a split, check numbers, a finished and an in-progress reconciliation, a CSV statement
#      import, a business with purpose-sorted categories, customers and invoices in mixed
#      states, and one saved Ask chat). Integer cents throughout.
#   4. Starts ollama-stub.mjs on 127.0.0.1:11434 (metadata only, one demo model, never a chat
#      answer) so Ask shows its ready state; it fails if that port is already taken.
#   5. Relaunches the app under tauri-driver + WebKitWebDriver at 1600x1000, light theme,
#      visits each page and saves the PNGs, then copies them to site/screenshots/ only when
#      all ten were captured (a failure leaves site/screenshots/ untouched).
#
# Options:
#   --book <path>  Book file to create. Relative paths are taken inside the temp dir; any
#                  path that resolves outside the temp dir this run created is refused
#                  (exit 2) before anything is touched. Default: <tempdir>/book/demo.db.
#   --rebuild      Rebuild the debug app first (default: build only when the binary is missing).
#   --keep         Keep the temp dir (book, logs, raw captures) for inspection.
#
# Safety: never reads or writes a real book (the app's settings in the isolated XDG dir point
# at the temp book), blocks outbound HTTP(S) from the app via a dead proxy (the app's Ollama
# client talks to loopback only, and only the stub answers there), and only ever stops the
# process groups it started itself.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HERE="$REPO/scripts/site-screenshots"
APP_BIN="$REPO/src-tauri/target/debug/fin-app"
OUT_DIR="$REPO/site/screenshots"
SHOTS=(accounts register reconcile search reports import invoices business-reports manage-entities ask)

BOOK_ARG=""
REBUILD=0
KEEP=0
while [ $# -gt 0 ]; do
  case "$1" in
    --book) [ $# -ge 2 ] || { echo "--book needs a path" >&2; exit 2; }; BOOK_ARG="$2"; shift 2 ;;
    --book=*) BOOK_ARG="${1#--book=}"; shift ;;
    --rebuild) REBUILD=1; shift ;;
    --keep) KEEP=1; shift ;;
    -h|--help) sed -n '2,29p' "$0"; exit 0 ;;
    *) echo "unknown option: $1 (see --help)" >&2; exit 2 ;;
  esac
done

log() { printf '[site-screenshots] %s\n' "$*"; }
die() { printf '[site-screenshots] error: %s\n' "$*" >&2; exit 1; }

# ---------------------------------------------------------------- temp dir + book guard
WORK="$(mktemp -d "${TMPDIR:-/tmp}/fin-app-site-shots.XXXXXX")"
WORK="$(cd "$WORK" && pwd -P)"
PGIDS=()

cleanup() {
  local status=$?
  # Stop only the process groups this script started (each was launched with setsid).
  for pg in "${PGIDS[@]:-}"; do
    [ -n "$pg" ] || continue
    kill -TERM -- "-$pg" 2>/dev/null || true
  done
  sleep 1
  for pg in "${PGIDS[@]:-}"; do
    [ -n "$pg" ] || continue
    kill -KILL -- "-$pg" 2>/dev/null || true
  done
  if [ "$KEEP" = 1 ]; then
    log "kept temp dir: $WORK"
  else
    rm -rf -- "$WORK"
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

if [ -z "$BOOK_ARG" ]; then
  BOOK="$WORK/book/demo.db"
else
  case "$BOOK_ARG" in
    /*) candidate="$BOOK_ARG" ;;
    *) candidate="$WORK/$BOOK_ARG" ;;
  esac
  BOOK="$(realpath -m -- "$candidate")"
  case "$BOOK" in
    "$WORK"/*) ;;
    *)
      echo "[site-screenshots] refusing --book $BOOK_ARG: the book must be inside this run's temp dir ($WORK); a real book is never used" >&2
      exit 2
      ;;
  esac
fi
[ -e "$BOOK" ] && die "book $BOOK already exists; the script only seeds a fresh book"
mkdir -p "$(dirname "$BOOK")"

# ---------------------------------------------------------------- prerequisites
TAURI_DRIVER="$(command -v tauri-driver || true)"
[ -z "$TAURI_DRIVER" ] && [ -x "$HOME/.cargo/bin/tauri-driver" ] && TAURI_DRIVER="$HOME/.cargo/bin/tauri-driver"
[ -n "$TAURI_DRIVER" ] || die "tauri-driver not found (cargo install tauri-driver --locked)"
command -v WebKitWebDriver >/dev/null || die "WebKitWebDriver not found (apt install webkit2gtk-driver)"
command -v Xvfb >/dev/null || die "Xvfb not found (apt install xvfb)"
command -v node >/dev/null || die "node not found"
command -v setsid >/dev/null || die "setsid not found (util-linux)"
[ -d "$REPO/node_modules/better-sqlite3" ] || die "run npm ci first"

if [ "$REBUILD" = 1 ] || [ ! -x "$APP_BIN" ]; then
  log "building the debug app (npx tauri build --debug --no-bundle)..."
  (cd "$REPO" && npx tauri build --debug --no-bundle) > "$WORK/build.log" 2>&1 \
    || { tail -40 "$WORK/build.log" >&2; die "app build failed (log: $WORK/build.log)"; }
fi

LATEST_VERSION="$(ls "$REPO/src-tauri/migrations" | sed -n 's/^\([0-9]\{4\}\)_.*\.sql$/\1/p' | sort | tail -1)"
LATEST_VERSION=$((10#$LATEST_VERSION))

# ---------------------------------------------------------------- isolated environment
mkdir -p "$WORK/home" "$WORK/xdg/data/com.kdcllc.finapp" "$WORK/xdg/config" \
  "$WORK/xdg/cache" "$WORK/xdg/state" "$WORK/xdg/runtime" "$WORK/shots"
chmod 700 "$WORK/xdg/runtime"
node -e '
  const [file, book] = process.argv.slice(1);
  require("fs").writeFileSync(file, JSON.stringify({
    bookPath: book,
    ui: { theme: "light", density: "comfortable" },
    backups: { enabled: false, retention: 20, intervalDays: 7, lastBackupAt: null },
  }, null, 2));
' "$WORK/xdg/data/com.kdcllc.finapp/settings.json" "$BOOK"

DISPLAY_NUM=""
for n in $(seq 90 140); do
  if [ ! -e "/tmp/.X$n-lock" ] && [ ! -e "/tmp/.X11-unix/X$n" ]; then DISPLAY_NUM=$n; break; fi
done
[ -n "$DISPLAY_NUM" ] || die "no free X display number between :90 and :140"

# Start a command in its own session/process group and remember the group id.
start_group() {
  local logfile="$1"; shift
  setsid "$@" > "$logfile" 2>&1 < /dev/null &
  local pid=$!
  PGIDS+=("$pid")
  LAST_PID=$pid
}

APP_ENV=(
  env -i
  PATH="$PATH"
  HOME="$WORK/home"
  XDG_DATA_HOME="$WORK/xdg/data"
  XDG_CONFIG_HOME="$WORK/xdg/config"
  XDG_CACHE_HOME="$WORK/xdg/cache"
  XDG_STATE_HOME="$WORK/xdg/state"
  XDG_RUNTIME_DIR="$WORK/xdg/runtime"
  DISPLAY=":$DISPLAY_NUM"
  LANG=C.UTF-8
  GTK_THEME=Adwaita
  NO_AT_BRIDGE=1
  HTTP_PROXY=http://127.0.0.1:9 HTTPS_PROXY=http://127.0.0.1:9
  http_proxy=http://127.0.0.1:9 https_proxy=http://127.0.0.1:9
  NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost
)

log "work dir $WORK, display :$DISPLAY_NUM, book $BOOK"
start_group "$WORK/xvfb.log" Xvfb ":$DISPLAY_NUM" -screen 0 1920x1200x24 -nolisten tcp
for _ in $(seq 1 50); do [ -e "/tmp/.X11-unix/X$DISPLAY_NUM" ] && break; sleep 0.1; done
[ -e "/tmp/.X11-unix/X$DISPLAY_NUM" ] || die "Xvfb did not start (log: $WORK/xvfb.log)"

user_version() {
  node -e '
    const D = require("better-sqlite3");
    try { const db = new D(process.argv[1], { readonly: true, fileMustExist: true });
      console.log(db.pragma("user_version", { simple: true })); db.close(); }
    catch { console.log(-1); }
  ' "$BOOK" 2>/dev/null || echo -1
}

# ---------------------------------------------------------------- 1. app creates the book
log "1/4 launching the app once to create and migrate the book..."
start_group "$WORK/app-create.log" "${APP_ENV[@]}" "$APP_BIN"
CREATE_PID=$LAST_PID
version=-1
for _ in $(seq 1 120); do
  [ -e "$BOOK" ] && version="$(cd "$REPO" && user_version)"
  [ "$version" = "$LATEST_VERSION" ] && break
  kill -0 "$CREATE_PID" 2>/dev/null || die "app exited early (log: $WORK/app-create.log)"
  sleep 0.5
done
[ "$version" = "$LATEST_VERSION" ] || die "book not migrated to v$LATEST_VERSION (got $version; log: $WORK/app-create.log)"
sleep 1
kill -TERM -- "-$CREATE_PID" 2>/dev/null || true
for _ in $(seq 1 50); do kill -0 "$CREATE_PID" 2>/dev/null || break; sleep 0.1; done
kill -KILL -- "-$CREATE_PID" 2>/dev/null || true
log "book created by the app at schema v$version"

# ---------------------------------------------------------------- 2. seed
log "2/4 seeding fictitious demo data..."
(cd "$REPO" && npx esbuild "$HERE/seed.ts" --bundle --platform=node --format=cjs --target=node20 \
  --external:better-sqlite3 --log-level=warning --outfile="$WORK/seed.cjs")
TODAY="$(date +%F)"
(cd "$REPO" && NODE_PATH="$REPO/node_modules" node "$WORK/seed.cjs" "$BOOK" "$TODAY")

# ---------------------------------------------------------------- 3. capture
log "3/4 capturing screenshots over WebDriver..."
# Loopback-only Ollama stand-in so Ask shows its ready state; it answers metadata calls only
# (never /api/chat or /api/generate) and is stopped with the other process groups.
start_group "$WORK/ollama-stub.log" node "$HERE/ollama-stub.mjs" 11434
STUB_PID=$LAST_PID
for _ in $(seq 1 50); do
  grep -q "listening" "$WORK/ollama-stub.log" 2>/dev/null && break
  kill -0 "$STUB_PID" 2>/dev/null || break
  sleep 0.1
done
grep -q "listening" "$WORK/ollama-stub.log" 2>/dev/null \
  || die "Ollama stub did not start on 127.0.0.1:11434 (port in use? log: $WORK/ollama-stub.log)"
read -r DRIVER_PORT NATIVE_PORT < <(node -e '
  const net = require("net");
  const free = () => new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
  (async () => { const a = await free(); let b = await free(); while (b === a) b = await free(); console.log(a, b); })();
')
start_group "$WORK/tauri-driver.log" "${APP_ENV[@]}" "$TAURI_DRIVER" --port "$DRIVER_PORT" --native-port "$NATIVE_PORT"
node "$HERE/capture.mjs" "http://127.0.0.1:$DRIVER_PORT" "$APP_BIN" "$WORK/shots" \
  || die "capture failed (logs and failure.png in $WORK; rerun with --keep to inspect)"

# ---------------------------------------------------------------- 4. publish
for name in "${SHOTS[@]}"; do
  [ -s "$WORK/shots/$name.png" ] || die "missing $name.png"
done
mkdir -p "$OUT_DIR"
for name in "${SHOTS[@]}"; do
  cp "$WORK/shots/$name.png" "$OUT_DIR/$name.png"
done
log "4/4 wrote ${#SHOTS[@]} screenshots to ${OUT_DIR#"$REPO"/}/"
