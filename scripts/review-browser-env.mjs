#!/usr/bin/env node
// Starts an isolated browser environment for a review or a fix: a QuestDB
// server built from the test/e2e/questdb submodule on free ports, and
// `vite preview` of a built worktree whose proxy points at that server. It
// never touches a QuestDB or a dev server the user already runs (9000, 9999).
//
// Usage:
//   node scripts/review-browser-env.mjs start --app <worktree with dist> --dir <state dir>
//   node scripts/review-browser-env.mjs stop --dir <state dir>
//
// `start` prints, and writes to <dir>/browser-env.sh:
//   QDB_URL=http://127.0.0.1:<port>      the server (for cy.request seeding, curl)
//   PREVIEW_URL=http://127.0.0.1:<port>  pass to Cypress: --config baseUrl=$PREVIEW_URL
//
// HTTP auth, as in CI's e2e job: start with both QDB_HTTP_USER and
// QDB_HTTP_PASSWORD set, e.g.
//   QDB_HTTP_USER=admin QDB_HTTP_PASSWORD=quest node scripts/review-browser-env.mjs start ...
// The server inherits them and requires HTTP Basic auth; the readiness checks
// send the same credentials. With neither set, auth is off.
//
// The server runs under scripts/with-slots.mjs (weight 2) and holds its slots
// until `stop`. Options:
//   --base-port N   first port to try (default 19100); taken ports are skipped
//   QDB_JAR=<path>  the QuestDB jar, when the submodule build is elsewhere
//   QDB_JAVA=<path> the java binary (default: java on PATH; needs 25 or newer)
//   QDB_PORTS_DIR=<path> port reservations shared by every environment
//                   (default /tmp/qdb-ports)
//
// A port is taken while anything listens on it on 127.0.0.1, 0.0.0.0, ::1 or
// ::, or another environment reserves it. `start` reserves its ports before
// the servers bind them (QuestDB may wait minutes for slots), so environments
// started together get disjoint ports. A reservation is the file
// <QDB_PORTS_DIR>/<port>.<start PID> holding its owner's PID: the `start`
// process until the server on that port is spawned, then that server. `stop`
// removes it; one whose owner is dead is ignored.
import { spawn, spawnSync, execFileSync } from "node:child_process"
import { once } from "node:events"
import fs from "node:fs"
import net from "node:net"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const [cmd, ...rest] = process.argv.slice(2)
const opt = (name, fallback) => {
  const i = rest.indexOf(`--${name}`)
  return i >= 0 ? rest[i + 1] : fallback
}
const die = (msg) => {
  console.error(`review-browser-env: ${msg}`)
  process.exit(2)
}

const dir = opt("dir")
if (!dir) die("--dir is required")
const pidFile = (name) => path.join(dir, `${name}.pid`)
// The reservation files of this environment, one path per line.
const reservationList = path.join(dir, "port-reservations")
const releasePorts = () => {
  let files = []
  try {
    files = fs.readFileSync(reservationList, "utf8").split("\n").filter(Boolean)
  } catch (error) {
    if (error.code !== "ENOENT") throw error
  }
  for (const file of files) fs.rmSync(file, { force: true })
  fs.rmSync(reservationList, { force: true })
}

const terminateGroup = (pid) => {
  if (!Number.isSafeInteger(pid) || pid <= 1) return
  try {
    process.kill(-pid, "SIGTERM")
  } catch (error) {
    if (error.code !== "ESRCH") throw error
  }
}

const killGroup = (name) => {
  if (!fs.existsSync(pidFile(name))) return
  terminateGroup(Number(fs.readFileSync(pidFile(name), "utf8")))
  fs.rmSync(pidFile(name), { force: true })
}

if (cmd === "stop") {
  killGroup("preview")
  killGroup("questdb")
  releasePorts()
  console.log("review-browser-env: stopped")
  process.exit(0)
}
if (cmd !== "start") die("usage: start --app <worktree> --dir <dir> | stop --dir <dir>")

const app = path.resolve(opt("app") ?? die("--app is required"))
if (!fs.existsSync(path.join(app, "dist", "index.html")))
  die(`${app}/dist/index.html is missing: build the worktree first`)
fs.mkdirSync(dir, { recursive: true })
if (["preview", "questdb"].some((name) => fs.existsSync(pidFile(name))))
  die(`${dir} already has PID files; stop that environment or use a new directory`)

// The jar: QDB_JAR, else the submodule build of the app, this repository, or
// the main worktree (linked worktrees do not check the submodule out).
const git = (args, cwd) => {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8" }).trim()
  } catch {
    return ""
  }
}
const mainWorktree = (() => {
  const common = git(["rev-parse", "--path-format=absolute", "--git-common-dir"], app)
  return common ? path.dirname(common) : ""
})()
const jarIn = (root) => {
  const target = path.join(root, "test/e2e/questdb/core/target")
  if (!fs.existsSync(target)) return null
  const jar = fs
    .readdirSync(target)
    .filter((f) => /^questdb-.*\.jar$/.test(f) && !f.includes("-tests"))
    .sort()
    .pop()
  return jar ? path.join(target, jar) : null
}
const jar =
  process.env.QDB_JAR ||
  [app, path.resolve(here, ".."), mainWorktree].filter(Boolean).map(jarIn).find(Boolean)
if (!jar || !fs.existsSync(jar))
  die(
    "no QuestDB jar. In the main checkout run\n" +
      "  git submodule update --init test/e2e/questdb\n" +
      "  node scripts/with-slots.mjs 4 -- mvn clean package -f test/e2e/questdb/pom.xml -DskipTests\n" +
      "or set QDB_JAR.",
  )

const java = process.env.QDB_JAVA || "java"
// `java -version` writes to stderr.
const javaVersion = (() => {
  const r = spawnSync(java, ["-version"], { encoding: "utf8" })
  return `${r.stdout ?? ""}${r.stderr ?? ""}`
})()
const major = Number((javaVersion.match(/version "(\d+)/) || [])[1])
if (!(major >= 25)) die(`QuestDB needs Java 25 or newer; ${java} is ${major || "missing"}. Set QDB_JAVA.`)

// QuestDB reads http.user and http.password from QDB_HTTP_USER and
// QDB_HTTP_PASSWORD in the environment it inherits, and refuses to start with
// only one of them.
const httpUser = process.env.QDB_HTTP_USER ?? ""
const httpPassword = process.env.QDB_HTTP_PASSWORD ?? ""
if (!httpUser !== !httpPassword) die("set both QDB_HTTP_USER and QDB_HTTP_PASSWORD, or neither")
const readinessHeaders = httpUser
  ? { Authorization: `Basic ${Buffer.from(`${httpUser}:${httpPassword}`).toString("base64")}` }
  : {}

// Each address is probed on its own: macOS lets 0.0.0.0 bind while another
// socket holds 127.0.0.1 (a second environment's server), and the user's
// server binds *:9000. IPv6 addresses the host lacks are skipped.
const canListen = (port, host) =>
  new Promise((resolve) => {
    const s = net.createServer()
    s.once("error", (error) =>
      resolve(host.includes(":") && ["EADDRNOTAVAIL", "EAFNOSUPPORT"].includes(error.code)),
    )
    s.listen({ port, host, exclusive: true }, () => s.close(() => resolve(true)))
  })
const isFree = async (port) => {
  for (const host of ["127.0.0.1", "0.0.0.0", "::1", "::"]) if (!(await canListen(port, host))) return false
  return true
}

const portsDir = path.resolve(process.env.QDB_PORTS_DIR ?? "/tmp/qdb-ports")
const reservationOf = (port) => path.join(portsDir, `${port}.${process.pid}`)
const isAlive = (pid) => {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === "EPERM"
  }
}
const writeAtomic = (file, text) => {
  fs.writeFileSync(`${file}.tmp`, text)
  fs.renameSync(`${file}.tmp`, file)
}
// Whether another start or environment whose owner lives reserves the port;
// reservations of dead owners are removed.
const reservedByOther = (port) =>
  fs.readdirSync(portsDir).some((name) => {
    const file = path.join(portsDir, name)
    if (!new RegExp(`^${port}\\.\\d+$`).test(name) || file === reservationOf(port)) return false
    let owner
    try {
      owner = Number(fs.readFileSync(file, "utf8"))
    } catch {
      return false
    }
    if (isAlive(owner)) return true
    try {
      fs.rmSync(file, { force: true })
    } catch {
      // Another user's file in the shared directory.
    }
    return false
  })
// A port is ours once our reservation is written and no other live one is
// seen after it. Of two environments racing for a port, the later writer sees
// the earlier one's file and yields (both may yield; neither takes it twice).
const reservePorts = async (from, count) => {
  fs.mkdirSync(portsDir, { recursive: true })
  try {
    fs.chmodSync(portsDir, 0o1777)
  } catch {
    // Another user made it; its mode is theirs to set.
  }
  const ports = []
  for (let p = from; ports.length < count && p < from + 500; p++) {
    if (reservedByOther(p) || !(await isFree(p))) continue
    writeAtomic(reservationOf(p), String(process.pid))
    if (reservedByOther(p)) {
      fs.rmSync(reservationOf(p), { force: true })
      continue
    }
    ports.push(p)
    fs.appendFileSync(reservationList, `${reservationOf(p)}\n`)
  }
  if (ports.length < count) die(`no ${count} free ports from ${from}`)
  return ports
}
const transferPorts = (ports, pid) => {
  for (const port of ports) writeAtomic(reservationOf(port), String(pid))
}
// Until start succeeds, its exit releases the ports (a killed start leaves
// reservations of a dead owner).
let keepPorts = false
process.on("exit", () => {
  if (!keepPorts) releasePorts()
})
fs.rmSync(reservationList, { force: true })
const [httpPort, minPort, pgPort, ilpPort, previewPort] = await reservePorts(
  Number(opt("base-port", "19100")),
  5,
)

const root = path.join(dir, "qdb-root")
fs.mkdirSync(path.join(root, "conf"), { recursive: true })
fs.writeFileSync(
  path.join(root, "conf/server.conf"),
  [
    `http.bind.to=127.0.0.1:${httpPort}`,
    `http.min.net.bind.to=127.0.0.1:${minPort}`,
    `pg.net.bind.to=127.0.0.1:${pgPort}`,
    `line.tcp.net.bind.to=127.0.0.1:${ilpPort}`,
    "line.udp.enabled=false",
    "telemetry.enabled=false",
    "",
  ].join("\n"),
)

const questdbArgs = [
  path.join(here, "with-slots.mjs"),
  "2",
  "--",
  java,
  "-Xmx1g",
  "-ea",
  "-Dnoebug",
  "--sun-misc-unsafe-memory-access=allow",
  "--enable-native-access=io.questdb",
  "--add-opens=java.base/java.lang=io.questdb",
  "--add-opens=java.base/java.lang.reflect=io.questdb",
  "--add-opens=java.base/java.nio=io.questdb",
  "--add-opens=java.base/java.time.zone=io.questdb",
  "--add-exports=java.base/jdk.internal.vm=io.questdb",
  ...(process.platform === "darwin" ? ["-XX:-MaxFDLimit"] : []),
  "-p",
  jar,
  "-m",
  "io.questdb/io.questdb.ServerMain",
  "-d",
  root,
]

// The preview proxies the same paths as vite.config.mts, to this server, and
// keeps an entry's `ws: true` and `changeOrigin: false`: QuestDB accepts the
// WebSocket upgrade of a QWP connection only when its Origin matches the Host.
const viteConfig = fs.readFileSync(path.join(app, "vite.config.mts"), "utf8")
const proxyBlock = viteConfig.slice(viteConfig.indexOf("proxySettings"))
// An entry's options end at the brace that closes its `{`; the `${...}` of a
// template literal in them pairs its braces.
const entryOptions = (open) => {
  let depth = 0
  for (let i = open; i < proxyBlock.length; i++) {
    if (proxyBlock[i] === "{") depth++
    else if (proxyBlock[i] === "}" && --depth === 0) return proxyBlock.slice(open, i + 1)
  }
  return proxyBlock.slice(open)
}
const proxy = Object.fromEntries(
  [...proxyBlock.matchAll(/['"](\/[A-Za-z0-9_/-]+)['"]\s*:\s*\{\s*target:/g)].map((m) => {
    const options = entryOptions(m.index + m[0].indexOf("{"))
    return [
      m[1],
      {
        target: `http://127.0.0.1:${httpPort}`,
        changeOrigin: !/\bchangeOrigin:\s*false\b/.test(options),
        ...(/\bws:\s*true\b/.test(options) && { ws: true }),
      },
    ]
  }),
)
if (!proxy["/exec"])
  die("could not find the /exec proxy in vite.config.mts")
const previewConfig = path.join(dir, "vite-preview.config.mjs")
fs.writeFileSync(
  previewConfig,
  `export default {
  root: ${JSON.stringify(app)},
  base: "./",
  build: { outDir: "dist" },
  preview: {
    host: "127.0.0.1",
    port: ${previewPort},
    strictPort: true,
    proxy: ${JSON.stringify(proxy, null, 2).replaceAll("\n", "\n    ")},
  },
}
`,
)
const vite = [path.join(app, "node_modules/.bin/vite"), path.resolve(here, "../node_modules/.bin/vite")].find(
  fs.existsSync,
)
if (!vite) die("vite not found: install or link node_modules in the worktree")
const preflight = (command, args, label) => {
  const result = spawnSync(command, args, { cwd: app, encoding: "utf8", timeout: 15_000 })
  if (result.status !== 0) die(`${label}: ${result.error?.message || result.stderr.trim()}`)
}
preflight(process.execPath, ["--check", path.resolve(previewConfig)], "invalid preview config")
preflight(vite, ["--version"], "Vite could not start")

const startup = new AbortController()
const cancel = () => startup.abort()
const signals = ["SIGINT", "SIGTERM", "SIGHUP"]
const started = []

const startDetached = async (name, command, args, opts = {}) => {
  startup.signal.throwIfAborted()
  const out = fs.openSync(path.join(dir, `${name}.log`), "a")
  let child
  try {
    child = spawn(command, args, { ...opts, detached: true, stdio: ["ignore", out, out] })
  } finally {
    fs.closeSync(out)
  }
  const exited = new Promise((resolve) => {
    child.once("exit", resolve)
    child.once("error", resolve)
  })
  started.push({ name, child, exited })
  await once(child, "spawn")
  fs.writeFileSync(pidFile(name), String(child.pid))
  return child
}

const waitFor = async (url, label, seconds, child) => {
  const start = Date.now()
  let nextNotice = 30_000
  while (Date.now() - start < seconds * 1000) {
    startup.signal.throwIfAborted()
    if (child.exitCode !== null || child.signalCode !== null)
      throw new Error(`${label} exited during startup; see ${dir}/${label}.log`)
    let response
    try {
      const signal = AbortSignal.any([startup.signal, AbortSignal.timeout(1000)])
      response = await fetch(url, { signal, headers: readinessHeaders })
    } catch {}
    if (response?.ok) return
    // A live server that refuses these credentials will not change its mind.
    if (response?.status === 401) {
      const sent = httpUser ? `user ${httpUser} from QDB_HTTP_USER` : "no credentials (QDB_HTTP_USER is unset)"
      throw new Error(`${label} answered 401 to ${url}: its HTTP auth refuses ${sent}`)
    }
    const elapsed = Date.now() - start
    if (elapsed >= nextNotice) {
      console.log(`review-browser-env: waiting for ${label} (${Math.floor(elapsed / 1000)}s; slots may be busy)`)
      nextNotice = elapsed + 30_000
    }
    await delay(1000, undefined, { signal: startup.signal })
  }
  throw new Error(`${label} did not answer ${url} within ${seconds}s; see ${dir}/${label}.log`)
}

const envFile = path.join(dir, "browser-env.sh")
const QDB_URL = `http://127.0.0.1:${httpPort}`
const PREVIEW_URL = `http://127.0.0.1:${previewPort}`
for (const signal of signals) process.on(signal, cancel)
try {
  const questdb = await startDetached("questdb", process.execPath, questdbArgs, {
    env: { ...process.env, QDB_SLOTS_HELD: "0" },
  })
  transferPorts([httpPort, minPort, pgPort, ilpPort], questdb.pid)
  await waitFor(`${QDB_URL}/exec?query=select%201`, "questdb", 900, questdb)
  const preview = await startDetached("preview", vite, ["preview", "--config", path.resolve(previewConfig)], { cwd: app })
  transferPorts([previewPort], preview.pid)
  await waitFor(`${PREVIEW_URL}/exec?query=select%201`, "preview", 120, preview)
  startup.signal.throwIfAborted()
  const env = `export QDB_URL=${QDB_URL} PREVIEW_URL=${PREVIEW_URL} QDB_JAR='${jar.replaceAll("'", "'\\''")}'\n`
  fs.writeFileSync(envFile, env)
  keepPorts = true
  for (const { child } of started) child.unref()
  console.log(env.trim().replace(/^export /, ""))
  console.log(`stop with: node ${path.relative(process.cwd(), fileURLToPath(import.meta.url))} stop --dir ${dir}`)
} catch (error) {
  // The QuestDB wrapper forwards TERM to Java and releases its slot on exit.
  for (const { child } of [...started].reverse()) terminateGroup(child.pid)
  for (const { name, exited } of started) {
    await exited
    fs.rmSync(pidFile(name), { force: true })
  }
  fs.rmSync(envFile, { force: true })
  console.error(`review-browser-env: ${error.message}`)
  process.exitCode = 2
} finally {
  for (const signal of signals) process.off(signal, cancel)
}
