#!/usr/bin/env bash
# Local fixture for review-browser-env.mjs: a fake java serves the ports of the
# generated server.conf and a fake vite proxies like `vite preview`, so no
# QuestDB jar, build or shared slot budget is used.
set -euo pipefail
TOOL=$(cd "$(dirname "$0")" && pwd)/review-browser-env.mjs
TMP=$(mktemp -d)
LISTENER=
cleanup() {
  for state in "$TMP"/env-*; do
    if [[ -d $state ]]; then node "$TOOL" stop --dir "$state" > /dev/null 2>&1 || true; fi
  done
  if [[ -n $LISTENER ]]; then
    kill "$LISTENER" 2> /dev/null || true
    wait "$LISTENER" 2> /dev/null || true
  fi
  rm -rf "$TMP"
}
trap cleanup EXIT
fail() {
  echo "review-browser-env.test.sh: $*" >&2
  exit 1
}
export QDB_SLOTS_DIR="$TMP/slots" QDB_PORTS_DIR="$TMP/ports" QDB_JAR="$TMP/questdb.jar" QDB_JAVA="$TMP/java"
unset QDB_HTTP_USER QDB_HTTP_PASSWORD
touch "$QDB_JAR"
APP="$TMP/app"
mkdir -p "$APP/dist" "$APP/node_modules/.bin"
git init -q --template= "$APP"
touch "$APP/dist/index.html"
echo 'const proxySettings = { "/exec": { target: "" }, "/settings": { target: "" } }' > "$APP/vite.config.mts"

cat > "$QDB_JAVA" << 'EOF'
#!/usr/bin/env node
const fs = require("node:fs"), http = require("node:http"), net = require("node:net")
const args = process.argv.slice(2)
if (args.includes("-version")) {
  console.error('openjdk version "25" fixture')
  process.exit(0)
}
const conf = fs.readFileSync(`${args[args.indexOf("-d") + 1]}/conf/server.conf`, "utf8")
const user = process.env.QDB_HTTP_USER
// FIXTURE_HTTP_PASSWORD makes the server refuse the password start sends.
const password = process.env.FIXTURE_HTTP_PASSWORD ?? process.env.QDB_HTTP_PASSWORD
const expected = user && `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`
for (const [, key, port] of conf.matchAll(/^([\w.]+)=127\.0\.0\.1:(\d+)$/gm)) {
  const server =
    key === "http.bind.to"
      ? http.createServer((req, res) => {
          res.writeHead(expected && req.headers.authorization !== expected ? 401 : 200)
          res.end()
        })
      : net.createServer((socket) => socket.destroy())
  server.listen({ host: "127.0.0.1", port: Number(port) })
}
EOF
cat > "$APP/node_modules/.bin/vite" << 'EOF'
#!/usr/bin/env node
const http = require("node:http")
const args = process.argv.slice(2)
if (args[0] === "--version") {
  console.log("vite/fixture")
  process.exit(0)
}
import(args[args.indexOf("--config") + 1]).then(({ default: { preview } }) => {
  http
    .createServer((req, res) => {
      const route = Object.keys(preview.proxy).find((p) => req.url.startsWith(p))
      if (!route) return res.end("index")
      const upstream = http.request(new URL(req.url, preview.proxy[route].target), {
        method: req.method,
        headers: req.headers,
      })
      upstream.on("response", (r) => {
        res.writeHead(r.statusCode, r.headers)
        r.pipe(res)
      })
      upstream.on("error", () => res.writeHead(502).end())
      req.pipe(upstream)
    })
    .listen(preview.port, preview.host)
})
EOF
chmod +x "$QDB_JAVA" "$APP/node_modules/.bin/vite"

BASE=$((20000 + RANDOM % 10000))
start() {
  local name=$1
  shift
  node "$TOOL" start --app "$APP" --dir "$TMP/env-$name" --base-port "$BASE" "$@" > /dev/null
}
# The ports an environment serves: QuestDB's four, then preview's.
ports() {
  sed -n 's/.*=127\.0\.0\.1://p' "$TMP/env-$1/qdb-root/conf/server.conf"
  sed -n 's/.*PREVIEW_URL=http:\/\/127\.0\.0\.1:\([0-9]*\).*/\1/p' "$TMP/env-$1/browser-env.sh"
}
status() { curl -s -o /dev/null -w '%{http_code}' "$@" || true; }
reservations() { ls "$QDB_PORTS_DIR" | wc -l | tr -d ' '; }
# Stops an environment; its processes and reservation files must be gone.
stop() {
  local state=$TMP/env-$1 pids files
  pids=$(cat "$state/questdb.pid" "$state/preview.pid")
  files=$(cat "$state/port-reservations")
  [[ $(echo "$files" | wc -l) -eq 5 ]] || fail "$1: reservations $files"
  node "$TOOL" stop --dir "$state" > /dev/null
  for pid in $pids; do
    for _ in $(seq 50); do
      kill -0 "$pid" 2> /dev/null || break
      sleep 0.1
    done
    if kill -0 "$pid" 2> /dev/null; then fail "$1: process $pid outlived stop"; fi
  done
  for file in $files; do [[ ! -e $file ]] || fail "$1: stop left $file"; done
  [[ ! -e $state/port-reservations ]] || fail "$1: stop left port-reservations"
}

# Without auth.
start plain
. "$TMP/env-plain/browser-env.sh"
[[ $(status "$QDB_URL/exec?query=select%201") == 200 ]] || fail "plain: server"
[[ $(status "$PREVIEW_URL/exec?query=select%201") == 200 ]] || fail "plain: preview"
stop plain
[[ $(reservations) == 0 ]] || fail "plain: reservations left"

# With auth, as in CI's e2e job: readiness authenticates, the server requires it.
QDB_HTTP_USER=admin QDB_HTTP_PASSWORD=quest start auth
. "$TMP/env-auth/browser-env.sh"
[[ $(status "$PREVIEW_URL/exec?query=select%201") == 401 ]] || fail "auth: no credentials"
[[ $(status -u admin:quest "$PREVIEW_URL/exec?query=select%201") == 200 ]] || fail "auth: credentials"
stop auth
if QDB_HTTP_USER=admin start half 2> /dev/null; then fail "half: started with a user and no password"; fi
[[ ! -e $TMP/env-half/questdb.pid && $(reservations) == 0 ]] || fail "half: left state"
# A server that refuses the credentials fails start at once, without leftovers.
if QDB_HTTP_USER=admin QDB_HTTP_PASSWORD=quest FIXTURE_HTTP_PASSWORD=other start refused 2> "$TMP/err"; then
  fail "refused: started"
fi
grep -q "questdb answered 401" "$TMP/err" || fail "refused: $(cat "$TMP/err")"
[[ ! -e $TMP/env-refused/questdb.pid && $(reservations) == 0 ]] || fail "refused: left state"

# Taken: a listener on 127.0.0.1 and a live reservation. A dead owner's is not.
node -e 'require("node:net").createServer().listen(+process.argv[1], "127.0.0.1", () => console.log("up"))' \
  "$BASE" > "$TMP/listener" &
LISTENER=$!
for _ in $(seq 50); do
  [[ -s $TMP/listener ]] && break
  sleep 0.1
done
[[ -s $TMP/listener ]] || fail "listener did not start"
echo $$ > "$QDB_PORTS_DIR/$((BASE + 1)).1"
sleep 0 &
DEAD=$!
wait "$DEAD"
echo "$DEAD" > "$QDB_PORTS_DIR/$((BASE + 2)).2"
start taken
GOT=$(ports taken | tr '\n' ' ')
[[ $GOT == "$((BASE + 2)) $((BASE + 3)) $((BASE + 4)) $((BASE + 5)) $((BASE + 6)) " ]] ||
  fail "taken: base $BASE got $GOT"
[[ ! -e $QDB_PORTS_DIR/$((BASE + 2)).2 ]] || fail "taken: dead owner's reservation kept"
stop taken
rm "$QDB_PORTS_DIR/$((BASE + 1)).1"
kill "$LISTENER"
wait "$LISTENER" 2> /dev/null || true
LISTENER=

# Two starts at once get disjoint ports.
start one &
ONE=$!
start two &
TWO=$!
wait "$ONE" || fail "one did not start"
wait "$TWO" || fail "two did not start"
[[ $( (ports one; ports two) | sort -u | wc -l) -eq 10 ]] || fail "one and two share ports"
stop one
stop two
[[ $(reservations) == 0 ]] || fail "one/two: reservations left"
echo "review-browser-env.test.sh: ok"
