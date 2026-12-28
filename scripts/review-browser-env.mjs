// Run a single browser command against its own disposable QuestDB and Vite.
import { execFile, execFileSync } from "node:child_process"
import { once } from "node:events"
import { constants, tmpdir } from "node:os"
import { parseArgs, promisify } from "node:util"
import fs from "node:fs"
import net from "node:net"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { runGroup } from "./review-process.mjs"

// Port claims are shared across concurrent invocations on this host.
const portRegistry = "/tmp/qdb-ports"
const exec = promisify(execFile)

const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8", timeout: 5000 }).trim()

// Mirror the CI fixture for committed Cypress suites. Never inherit a
// personal server's login for these disposable databases.
function configureCypress(command, env) {
  const index = command.findIndex(
    (arg) => arg === "--spec" || arg.startsWith("--spec=") || arg === "-s",
  )
  if (index < 0) return
  const spec = command[index].startsWith("--spec=")
    ? command[index].slice(7)
    : command[index + 1]
  const suites = new Set(
    (spec || "")
      .split(",")
      .map((file) => file.match(/(?:^|\/)test\/e2e\/(console|auth)\//)?.[1])
      .filter(Boolean),
  )
  if (suites.size > 1) throw new Error("run console and auth specs separately")
  if (!suites.size) return
  env.QDB_DEV_MODE_ENABLED = "true"
  if (suites.has("console")) {
    env.QDB_HTTP_USER = "admin"
    env.QDB_HTTP_PASSWORD = "quest"
  } else {
    delete env.QDB_HTTP_USER
    delete env.QDB_HTTP_PASSWORD
  }
}

function browserSpec(args, env) {
  const split = args.indexOf("--")
  if (split < 0 || !args[split + 1])
    throw new Error(
      "usage: [--app PATH] --sha SHA (--dist PATH | --dev) --jar JAR -- command ...",
    )
  const { values: options } = parseArgs({
    args: args.slice(0, split),
    options: {
      app: { type: "string", default: "." },
      sha: { type: "string" },
      dev: { type: "boolean", default: false },
      dist: { type: "string" },
      jar: { type: "string" },
    },
  })
  if (!options.sha || !options.jar) throw new Error("expected --sha and --jar")
  const command = args.slice(split + 1)
  if (command.some((arg) => path.basename(arg) === "cypress"))
    configureCypress(command, env)
  const app = fs.realpathSync(options.app)
  const sha = git(app, "rev-parse", "HEAD")
  if (options.sha !== sha)
    throw new Error(`expected ${options.sha}, found ${sha} in ${app}`)
  const dev = options.dev
  if (dev === Boolean(options.dist))
    throw new Error("choose --dev or --dist <published dist>")
  const dist = dev ? null : fs.realpathSync(options.dist)
  if (
    dist &&
    (path.basename(path.dirname(path.dirname(dist))) !== sha ||
      !fs.existsSync(path.join(dist, "index.html")))
  )
    throw new Error("preview needs the published dist for the exact app SHA")
  const qsha = git(app, "ls-tree", sha, "--", "test/e2e/questdb").match(
    /^160000 commit ([a-f0-9]+)\s/,
  )?.[1]
  const jar = fs.realpathSync(options.jar)
  const manifest = execFileSync("unzip", ["-p", jar, "META-INF/MANIFEST.MF"], {
    encoding: "utf8",
    timeout: 5000,
  })
  const fields = manifest
    .replace(/\r?\n /g, "")
    .split(/\r?\n\r?\n/)[0]
    .split(/\r?\n/)
    .filter((line) => line.startsWith("Build-Commit-Hash:"))
  if (
    !qsha ||
    fields.length !== 1 ||
    fields[0] !== `Build-Commit-Hash: ${qsha}`
  )
    throw new Error("JAR does not match the app's QuestDB gitlink")
  const java = env.QDB_JAVA || "java"
  execFileSync("unzip", ["-Z1", jar, "io/questdb/ServerMain.class"], {
    stdio: "ignore",
    timeout: 5000,
  })
  if (!env.QDB_HTTP_USER !== !env.QDB_HTTP_PASSWORD)
    throw new Error("set both QDB_HTTP_USER and QDB_HTTP_PASSWORD, or neither")
  if (env.QDB_HTTP_CONTEXT_WEB_CONSOLE)
    throw new Error(
      "context-path tests require QuestDB to serve the UI directly, not a Vite proxy",
    )
  return { app, sha, dev, dist, jar, java, command }
}

const canListen = (port, host) =>
  new Promise((resolve) => {
    const s = net.createServer()
    s.once("error", (error) =>
      resolve(
        host.includes(":") &&
          ["EADDRNOTAVAIL", "EAFNOSUPPORT"].includes(error.code),
      ),
    )
    s.listen({ port, host, exclusive: true }, () =>
      s.close(() => resolve(true)),
    )
  })

// Write a unique claim *before* the final check. Two simultaneous claimants
// may both yield, but cannot both succeed. No PID from disk is ever signalled.
async function reservePorts(dir, from, claims, signal) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const ports = []
  for (let port = from; ports.length < 5 && port < from + 500; port++) {
    signal.throwIfAborted()
    const claim = path.join(dir, `${port}.${process.pid}.${claims.id}`)
    fs.writeFileSync(claim, String(process.pid), { flag: "wx" })
    claims.files.push(claim)
    const other = fs.readdirSync(dir).some((name) => {
      const file = path.join(dir, name)
      if (!name.startsWith(`${port}.`) || file === claim) return false
      if (!/^\d+\.\d+(?:\.browser-[\w-]+)?$/.test(name)) return true
      try {
        const pid = Number(fs.readFileSync(file, "utf8"))
        if (!Number.isSafeInteger(pid) || pid <= 1) return true
        process.kill(pid, 0)
        return true
      } catch (error) {
        if (error.code === "ESRCH") fs.rmSync(file, { force: true })
        return !["ENOENT", "ESRCH"].includes(error.code)
      }
    })
    let available = !other
    for (const host of ["127.0.0.1", "0.0.0.0", "::1", "::"]) {
      if (!available) break
      available = await canListen(port, host)
    }
    if (available) ports.push(port)
    else fs.rmSync(claims.files.pop(), { force: true })
  }
  if (ports.length < 5) throw new Error("not enough free ports")
  return ports
}

async function ready(url, headers, name, signal, group) {
  const port = new URL(url).port
  for (;;) {
    signal.throwIfAborted()
    // An unrelated server can still win the bind race. Check
    // the listening group before sending even a readiness request.
    try {
      await exec(
        "lsof",
        [
          "-nP",
          "-a",
          "-g",
          String(group),
          "-iTCP:" + port,
          "-sTCP:LISTEN",
          "-t",
        ],
        { signal, timeout: 3000 },
      )
    } catch (error) {
      if (error.code !== 1) throw error
      await delay(200, undefined, { signal })
      continue
    }
    let response
    try {
      response = await fetch(`${url}/exec?query=select%201`, {
        headers,
        signal: AbortSignal.any([signal, AbortSignal.timeout(1500)]),
      })
    } catch {}
    await response?.body?.cancel()
    if (response?.ok) return
    if (response?.status === 401) throw new Error(`${name} answered 401`)
    await delay(150, undefined, { signal })
  }
}

// Import the worktree's actual config so rewrite functions, bypass handlers
// and new routes survive. Override the upstream and listen address only.
function configFor({ app, dev, dist }, port, upstream) {
  return `import load from ${JSON.stringify(path.join(app, "vite.config.mts"))}
export default async (context) => {
  const config = await (typeof load === 'function' ? load(context) : load)
  const routes = config.${dev ? "server" : "preview"}?.proxy ?? config.server?.proxy
  if (!routes?.['/exec']) throw new Error('No /exec proxy')
  const proxy = Object.fromEntries(Object.entries(routes).map(([key,value]) => [key,
    { ...(typeof value === 'string' ? {} : value), target: ${JSON.stringify(upstream)} }]))
  const server = {host: '127.0.0.1', port: ${port}, strictPort:true, open:false, proxy}
  return ${dev ? `{...config, server: {...config.server, ...server}}` : `{base:'./', build:{outDir:${JSON.stringify(dist)}}, preview:server}`}
}`
}

async function runBrowser(spec, env) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "browser-"))
  console.error(`Browser logs and artifacts: ${dir}`)
  const controller = new AbortController()
  const signal = controller.signal
  const claims = { files: [], id: path.basename(dir) }
  const processes = []
  for (const name of ["SIGINT", "SIGHUP", "SIGTERM"]) {
    process.on(name, () => {
      process.exitCode = 128 + constants.signals[name]
      controller.abort(new Error(name))
    })
  }

  function start(name, command) {
    signal.throwIfAborted()
    const log = fs.openSync(path.join(dir, `${name}.log`), "a")
    try {
      // Never let ambient QuestDB config override the private root or binds.
      const serverEnv = Object.fromEntries(
        Object.entries(env).filter(
          ([key]) =>
            !key.startsWith("QDB_") ||
            [
              "QDB_VITE_CACHE_DIR",
              "QDB_HTTP_USER",
              "QDB_HTTP_PASSWORD",
              "QDB_DEV_MODE_ENABLED",
            ].includes(key),
        ),
      )
      const child = runGroup(command, spec.app, serverEnv, log)
      processes.push(child)
      child.done.then(
        (code) =>
          controller.abort(
            new Error(`${name} exited (${code}); see ${dir}/${name}.log`),
          ),
        (error) => controller.abort(error),
      )
      return child.pid
    } finally {
      fs.closeSync(log)
    }
  }
  const setup = async () => {
    const { app, java, jar, dev } = spec
    const base = Number(env.QDB_BASE_PORT || 19100)
    if (!Number.isInteger(base) || base < 1024 || base > 65035)
      throw new Error("invalid base port")
    const [http, min, pg, ilp, ui] = await reservePorts(
      portRegistry,
      base,
      claims,
      signal,
    )
    if (git(app, "rev-parse", "HEAD") !== spec.sha)
      throw new Error("app revision changed while reserving ports")
    const root = path.join(dir, "qdb-root")
    fs.mkdirSync(path.join(root, "conf"), { recursive: true })
    fs.writeFileSync(
      path.join(root, "conf/server.conf"),
      [
        `http.bind.to=127.0.0.1:${http}`,
        `http.min.net.bind.to=127.0.0.1:${min}`,
        `pg.net.bind.to=127.0.0.1:${pg}`,
        `line.tcp.net.bind.to=127.0.0.1:${ilp}`,
        "line.udp.enabled=false",
        "telemetry.enabled=false",
        "",
      ].join("\n"),
    )
    const qdb = `http://127.0.0.1:${http}`,
      url = `http://127.0.0.1:${ui}`
    const config = path.join(dir, "vite.config.mjs")
    fs.writeFileSync(config, configFor(spec, ui, qdb))
    const headers = env.QDB_HTTP_USER
      ? {
          Authorization: `Basic ${Buffer.from(`${env.QDB_HTTP_USER}:${env.QDB_HTTP_PASSWORD}`).toString("base64")}`,
        }
      : {}
    const dbGroup = start("questdb", [
      java,
      "-ea",
      "-Dnoebug",
      "--sun-misc-unsafe-memory-access=allow",
      "--enable-native-access=io.questdb",
      "--add-opens=java.base/java.lang=io.questdb",
      "--add-opens=java.base/java.lang.reflect=io.questdb",
      "--add-opens=java.base/java.time.zone=io.questdb",
      "--add-exports=java.base/jdk.internal.vm=io.questdb",
      ...(process.platform === "darwin" ? ["-XX:-MaxFDLimit"] : []),
      "-p",
      jar,
      "-m",
      "io.questdb/io.questdb.ServerMain",
      "-d",
      root,
    ])
    await ready(qdb, headers, "questdb", signal, dbGroup)
    const viteGroup = start("vite", [
      path.join(app, "node_modules/.bin/vite"),
      ...(dev ? [] : ["preview"]),
      "--config",
      config,
    ])
    await ready(url, headers, "vite", signal, viteGroup)
    return {
      QDB_URL: qdb,
      CONSOLE_URL: url,
      PREVIEW_URL: url,
      CYPRESS_BASE_URL: url,
    }
  }
  const timer = setTimeout(
    () => controller.abort(new Error(`server startup timed out; see ${dir}`)),
    120000,
  )
  try {
    const urls = await setup().finally(() => clearTimeout(timer))
    signal.throwIfAborted()
    const browserEnv = {
      ...env,
      ...urls,
      CYPRESS_SCREENSHOTS_FOLDER: path.join(dir, "screenshots"),
      CYPRESS_VIDEOS_FOLDER: path.join(dir, "videos"),
      CYPRESS_DOWNLOADS_FOLDER: path.join(dir, "downloads"),
    }
    delete browserEnv.ELECTRON_RUN_AS_NODE
    const browser = runGroup(spec.command, spec.app, browserEnv)
    processes.push(browser)
    const code = await Promise.race([browser.done, once(signal, "abort")])
    signal.throwIfAborted()
    return code
  } catch (error) {
    throw signal.reason ?? error
  } finally {
    controller.abort()
    await Promise.all(processes.map((child) => child.stop()))
    for (const file of claims.files) fs.rmSync(file, { force: true })
    fs.rmSync(path.join(dir, "qdb-root"), { recursive: true, force: true })
  }
}

try {
  const env = { ...process.env }
  const spec = browserSpec(process.argv.slice(2), env)
  process.exitCode = 125
  process.exitCode = await runBrowser(spec, env)
} catch (error) {
  console.error(`review-browser-env: ${error.message}`)
  process.exitCode ??= 2
}
