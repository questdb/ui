import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import fs from "node:fs"
import net from "node:net"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { test } from "node:test"

const portRegistry = "/tmp/qdb-ports"
const tool = path.resolve(
  import.meta.dirname,
  "../../scripts/review-browser-env.mjs",
)

function execute(file, args, env, cwd) {
  const child = spawn(file, args, {
    env,
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
  })
  let out = "",
    err = ""
  child.stdout.on("data", (b) => {
    out += b
  })
  child.stderr.on("data", (b) => {
    err += b
  })
  const done = once(child, "close").then(([code, signal]) => ({
    code,
    signal,
    out,
    err,
  }))
  return { child, done }
}
async function ok(run) {
  const result = await run.done
  assert.equal(result.code, 0, JSON.stringify(result))
  return result.out
}
async function until(check, why) {
  const deadline = Date.now() + 12000
  while (Date.now() < deadline) {
    if (await check()) return
    await delay(35)
  }
  assert.fail(`timeout: ${why}`)
}

// Synthetic app, gitlink, JAR and Java process. Use the installed worktree Vite
// when explicitly requested, otherwise use a fixture and no dependencies.
function browserFixture(t) {
  const root = fs.mkdtempSync("/tmp/test-browser-")
  const bin = path.join(root, "bin")
  fs.mkdirSync(bin)
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: root,
    TMPDIR: root,
    // Keep server candidates away from the OS's outbound ephemeral ports.
    QDB_BASE_PORT: String(20000 + (process.pid % 500) * 20),
  }
  const active = new Set()
  const invoke = (args, overrides) => {
    const job = execute(
      process.execPath,
      [tool, ...args],
      { ...env, ...overrides },
      root,
    )
    active.add(job)
    job.done.finally(() => active.delete(job))
    return job
  }
  t.after(async () => {
    for (const job of active) job.child.kill("SIGTERM")
    await Promise.all([...active].map((job) => job.done))
    fs.rmSync(root, { recursive: true, force: true })
  })
  const write = (file, body) =>
    fs.writeFileSync(path.join(root, file), body, { mode: 0o755 })
  write(
    "bin/yarn",
    `#!/usr/bin/env node
const fs=require('node:fs')
const {NAME,CONSOLE_URL,QDB_URL,CYPRESS_BASE_URL,CYPRESS_DOWNLOADS_FOLDER,OUTPUT,EXIT}=process.env
if(OUTPUT){console.log(OUTPUT);console.error('diagnostic');process.exit(+EXIT)}
fs.writeFileSync(NAME+'.tmp',JSON.stringify({CONSOLE_URL,QDB_URL,CYPRESS_BASE_URL,CYPRESS_DOWNLOADS_FOLDER}))
fs.renameSync(NAME+'.tmp',NAME+'.json')
const check=setInterval(()=>{if(fs.existsSync(NAME+'.finish'))clearInterval(check)},20)
`,
  )
  const started = (name) => fs.existsSync(path.join(root, name + ".json"))
  const record = (name) =>
    JSON.parse(fs.readFileSync(path.join(root, name + ".json")))
  const ready = async (name, run) => {
    await Promise.race([
      until(() => started(name), name),
      run.done.then((r) => {
        const log = r.err.match(/see (.*\/(?:questdb|vite)\.log)/)?.[1]
        if (log && fs.existsSync(log))
          r.log = fs.readFileSync(log, "utf8").slice(-800)
        assert.fail(JSON.stringify(r))
      }),
    ])
    return record(name)
  }
  const release = (name) => write(name + ".finish", "")
  const f = { root, env, ready, release, write }
  const run = (...args) =>
    execFileSync(args[0], args.slice(1), { cwd: root, encoding: "utf8" }).trim()
  const git = (...args) => run("git", ...args)
  fs.mkdirSync(path.join(root, "node_modules/.bin"), { recursive: true })
  write(
    "vite.config.mts",
    `const proxy={ '/exec':{target:'http://127.0.0.1:9000'}, '/settings':{target:'http://127.0.0.1:9000',rewrite:p=>'/rewritten'+p} };export default () => ({server:{proxy},preview:{proxy}})`,
  )
  write("index.html", "dev fixture")
  git("init", "-q", "--template=")
  git("add", "vite.config.mts", "index.html")
  const qsha = "a".repeat(40)
  git("update-index", "--add", "--cacheinfo", `160000,${qsha},test/e2e/questdb`)
  git(
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "user.name=fixture",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.hooksPath=/dev/null",
    "commit",
    "-qm",
    "fixture",
  )
  const sha = git("rev-parse", "HEAD"),
    dist = `ui/${sha}/profile/dist`
  fs.mkdirSync(path.join(root, dist), { recursive: true })
  write(dist + "/index.html", "preview fixture")
  fs.mkdirSync(path.join(root, "META-INF"))
  write("META-INF/MANIFEST.MF", `Build-Commit-Hash: ${qsha}\n`)
  fs.mkdirSync(path.join(root, "io/questdb"), { recursive: true })
  write("io/questdb/ServerMain.class", "fixture")
  run(
    "zip",
    "-q",
    "questdb.jar",
    "META-INF/MANIFEST.MF",
    "io/questdb/ServerMain.class",
  )
  write(
    "bin/java",
    `#!/usr/bin/env node
const fs=require('node:fs'),http=require('node:http'),net=require('node:net')
if(process.env.QDB_HTTP_BIND_TO)throw Error('ambient QuestDB configuration leaked')
const conf=fs.readFileSync(process.argv.at(-1)+'/conf/server.conf','utf8')
if(process.env.CHECK_DEV && process.env.QDB_DEV_MODE_ENABLED!=='true')throw Error('dev mode missing')
if(process.env.BREAKABLE)setInterval(()=>{if(fs.existsSync('fail-java'))process.exit(7)},25)
const user=process.env.QDB_HTTP_USER
const expected=user && 'Basic '+Buffer.from(user+':'+(process.env.REFUSE||process.env.QDB_HTTP_PASSWORD)).toString('base64')
for(const [,key,port] of conf.matchAll(/^([\\w.]+)=127\\.0\\.0\\.1:(\\d+)$/gm)){
 const srv=key==='http.bind.to'?http.createServer((req,res)=>{res.writeHead(expected&&req.headers.authorization!==expected?401:200);res.end(req.url)}):net.createServer(s=>s.destroy())
 srv.listen(+port,'127.0.0.1')
}`,
  )
  if (process.env.REAL_VITE)
    fs.symlinkSync(
      path.resolve(import.meta.dirname, "../../node_modules/.bin/vite"),
      path.join(root, "node_modules/.bin/vite"),
    )
  else
    write(
      "node_modules/.bin/vite",
      `#!/usr/bin/env node
const http=require('node:http');const fs=require('node:fs')
import(process.argv.at(-1)).then(async mod=>{
 const config=await mod.default({}),{proxy,port,host}=process.argv.includes('preview')?config.preview:config.server
 http.createServer((req,res)=>{
 const route=proxy[req.url.split('?')[0]]
 if(!route)return res.end(fs.readFileSync((config.build?.outDir||'.')+'/index.html'))
 const url=route.rewrite?route.rewrite(req.url):req.url
 http.get(new URL(url,route.target),{headers:req.headers},r=>{res.writeHead(r.statusCode);r.pipe(res)}).on('error',()=>res.writeHead(502).end())
 }).listen(port,host)
})`,
    )
  f.browser = (name, opts = [], env = {}, spec = "test.js") =>
    invoke(
      [
        "--app",
        root,
        "--sha",
        sha,
        "--jar",
        "questdb.jar",
        ...(opts.includes("--dev") ? [] : ["--dist", dist]),
        ...opts,
        "--",
        "yarn",
        "cypress",
        "run",
        "--spec",
        spec,
      ],
      { NAME: name, ...env },
    )
  f.claims = () => {
    if (!fs.existsSync(portRegistry)) return []
    const ids = new Set(
      fs.readdirSync(root).filter((name) => name.startsWith("browser-")),
    )
    return fs
      .readdirSync(portRegistry)
      .filter((file) => ids.has(file.split(".")[2]))
  }
  f.reserve = (port, pid) => {
    fs.mkdirSync(portRegistry, { recursive: true })
    const file = path.join(
      portRegistry,
      `${port}.${pid}.browser-fixture-${path.basename(root)}`,
    )
    fs.writeFileSync(file, String(pid), { flag: "wx" })
    t.after(() => fs.rmSync(file, { force: true }))
    return file
  }
  return f
}

test("browser: concurrent previews and a dev server use independent databases, ports and outputs", async (t) => {
  const f = browserFixture(t)
  const a = f.browser("a"),
    b = f.browser("b"),
    c = f.browser("c", ["--dev"])
  const [x, y, z] = await Promise.all([
    f.ready("a", a),
    f.ready("b", b),
    f.ready("c", c),
  ])
  assert.equal(x.CONSOLE_URL, x.CYPRESS_BASE_URL)
  assert.notEqual(x.CONSOLE_URL, y.CONSOLE_URL)
  assert.notEqual(x.CYPRESS_DOWNLOADS_FOLDER, y.CYPRESS_DOWNLOADS_FOLDER)
  assert.notEqual(x.QDB_URL, z.QDB_URL)
  assert.equal(f.claims().length, 15)
  assert.match(await (await fetch(x.CONSOLE_URL)).text(), /preview fixture/)
  assert.match(await (await fetch(z.CONSOLE_URL)).text(), /dev fixture/)
  assert.equal(
    await (await fetch(x.CONSOLE_URL + "/settings")).text(),
    "/rewritten/settings",
  )
  a.child.kill("SIGTERM")
  assert.equal((await a.done).code, 143)
  assert.equal(f.claims().length, 10)
  assert((await fetch(y.QDB_URL)).ok)
  f.release("b")
  f.release("c")
  await Promise.all([ok(b), ok(c)])
  assert.deepEqual(f.claims(), [])
  for (const { QDB_URL, CONSOLE_URL } of [x, y, z]) {
    await assert.rejects(fetch(QDB_URL))
    await assert.rejects(fetch(CONSOLE_URL))
  }
})

test("browser: forward the spec's output and failure status and clean up", async (t) => {
  const f = browserFixture(t)
  const result = await f.browser("failed", [], {
    OUTPUT: "spec failure",
    EXIT: "1",
  }).done
  assert.equal(result.code, 1)
  assert.match(result.out, /spec failure/)
  assert.match(result.err, /diagnostic/)
  assert.deepEqual(f.claims(), [])
  const dir = path.join(
    f.root,
    fs.readdirSync(f.root).find((d) => d.startsWith("browser-")),
  )
  assert(!fs.existsSync(path.join(dir, "qdb-root")))
  assert(fs.existsSync(path.join(dir, "vite.log")))
})

test("browser: stop a live probe when its server dies", async (t) => {
  const f = browserFixture(t)
  const job = f.browser("active", [], { BREAKABLE: "1" })
  const { CONSOLE_URL } = await f.ready("active", job)
  f.write("fail-java", "")
  const result = await job.done
  assert.equal(result.code, 125)
  assert.match(result.err, /questdb exited \(7\)/)
  await assert.rejects(fetch(CONSOLE_URL))
  assert.deepEqual(f.claims(), [])
})

test("browser: CI console and auth suites use different private server profiles", async (t) => {
  const f = browserFixture(t)
  const env = {
    CHECK_DEV: "1",
    QDB_HTTP_USER: "unrelated",
    QDB_HTTP_PASSWORD: "unused",
  }
  const login = f.browser("login", [], env, "test/e2e/console/session.spec.js")
  const guest = f.browser("guest", [], env, "test/e2e/auth/auth.spec.js")
  const [x, y] = await Promise.all([
    f.ready("login", login),
    f.ready("guest", guest),
  ])
  const query = "/exec?query=select%201"
  assert.notEqual(x.QDB_URL, y.QDB_URL)
  assert.equal((await fetch(x.CONSOLE_URL + query)).status, 401)
  assert(
    (
      await fetch(x.CONSOLE_URL + query, {
        headers: {
          Authorization:
            "Basic " + Buffer.from("admin:quest").toString("base64"),
        },
      })
    ).ok,
  )
  assert((await fetch(y.CONSOLE_URL + query)).ok)
  f.release("login")
  f.release("guest")
  await Promise.all([ok(login), ok(guest)])
})

test("browser: readiness credentials and failed starts release ports", async (t) => {
  const f = browserFixture(t)
  const auth = { QDB_HTTP_USER: "admin", QDB_HTTP_PASSWORD: "fixture" }
  assert.equal(
    (await f.browser("half", [], { QDB_HTTP_USER: "only" }).done).code,
    2,
  )
  const refused = await f.browser("refused", [], {
    ...auth,
    REFUSE: "different",
  }).done
  assert.notEqual(refused.code, 0)
  assert.match(refused.err, /questdb answered 401/)
  assert.deepEqual(f.claims(), [])
  const run = f.browser("auth", [], {
    ...auth,
    QDB_HTTP_BIND_TO: "127.0.0.1:9000",
  })
  const { CONSOLE_URL } = await f.ready("auth", run)
  const url = CONSOLE_URL + "/exec?query=select%201"
  assert.equal((await fetch(url)).status, 401)
  assert.equal(
    (
      await fetch(url, {
        headers: {
          Authorization:
            "Basic " + Buffer.from("admin:fixture").toString("base64"),
        },
      })
    ).status,
    200,
  )
  f.release("auth")
  await ok(run)
  assert.deepEqual(f.claims(), [])
})

test("browser: skip occupied and reserved ports, reclaim a dead reservation; leave unrelated listener alone", async (t) => {
  const f = browserFixture(t)
  const listener = net.createServer()
  // listen(0) would put the next five ports in the ephemeral range.
  for (let i = 0; i < 100; i++) {
    listener.listen(Number(f.env.QDB_BASE_PORT) + i, "127.0.0.1")
    try {
      await once(listener, "listening")
      break
    } catch (error) {
      if (error.code !== "EADDRINUSE") throw error
    }
  }
  assert(listener.listening)
  t.after(() => listener.close())
  const base = listener.address().port
  const live = f.reserve(base + 1, process.pid)
  const dead = f.reserve(base + 2, 2147483647)
  const job = f.browser("test", [], { QDB_BASE_PORT: String(base) })
  const { QDB_URL } = await f.ready("test", job)
  assert.equal(+new URL(QDB_URL).port, base + 2)
  f.release("test")
  await ok(job)
  assert(listener.listening)
  assert.deepEqual(f.claims(), [])
  assert(fs.existsSync(live))
  assert(!fs.existsSync(dead))
})

test("browser: refuse a mismatched JAR, stale revision or ambiguous build", async (t) => {
  const f = browserFixture(t)
  assert.match(
    (await f.browser("bad", ["--dev", "--dist", "."]).done).err,
    /choose --dev/,
  )
  assert.match(
    (await f.browser("bad", ["--sha", "f".repeat(40)]).done).err,
    /expected/,
  )
  f.write("META-INF/MANIFEST.MF", "Build-Commit-Hash: wrong\n")
  execFileSync("zip", ["-q", "questdb.jar", "META-INF/MANIFEST.MF"], {
    cwd: f.root,
  })
  assert.match((await f.browser("stale").done).err, /gitlink/)
})
