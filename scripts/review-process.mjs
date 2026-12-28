// A live group leader is the ownership proof: only the leader ever signals
// its *own* group. No persisted PID is ever used to stop a process. Losing
// the browser helper (even SIGKILL) closes IPC and triggers the same teardown.
import { fork, spawn, spawnSync } from "node:child_process"
import { constants } from "node:os"
import { fileURLToPath } from "node:url"
import { setTimeout as delay } from "node:timers/promises"

const self = fileURLToPath(import.meta.url)
const codeFor = (signal) => 128 + (constants.signals[signal] ?? 0)

if (process.argv[1] === self && process.send) {
  let stopping = false
  const stop = (code) => {
    if (stopping) return
    stopping = true
    // Stay alive as group leader until child and grandchildren are gone.
    // The common path (one completed command) needs no signals at all.
    const membersRemain = () => {
      const result = spawnSync("ps", ["-Ao", "pgid=,pid=,stat="], {
        encoding: "utf8",
        timeout: 1000,
      })
      return (
        result.status !== 0 ||
        result.stdout
          .trim()
          .split("\n")
          .some((line) => {
            const [group, pid, state] = line.trim().split(/\s+/)
            return (
              +group === process.pid &&
              +pid !== process.pid &&
              +pid !== result.pid &&
              !state.startsWith("Z")
            )
          })
      )
    }
    const report = (done) =>
      process.connected ? process.send({ code }, done) : done()
    if (!membersRemain()) return report(() => process.exit(0))
    process.kill(-process.pid, "SIGTERM")
    setTimeout(
      () =>
        report(() => {
          if (membersRemain()) process.kill(-process.pid, "SIGKILL")
          process.exit(0)
        }),
      500,
    )
  }
  for (const signal of ["SIGINT", "SIGHUP", "SIGTERM"])
    process.on(signal, () => stop(codeFor(signal)))
  process.on("disconnect", () => stop(143))
  process.on("message", (message) => {
    if (message.stop) return stop(143)
    if (stopping) return
    const [exe, ...args] = message.command
    const child = spawn(exe, args, { stdio: "inherit" })
    child.once("error", (error) => {
      console.error(error.message)
      stop(127)
    })
    child.once("exit", (code, signal) => stop(code ?? codeFor(signal)))
  })
}

// Keep the browser's ports and data reserved until the group has exited.
function groupAlive(pid) {
  try {
    process.kill(-pid, 0)
    return true
  } catch (error) {
    if (error.code === "ESRCH") return false
    // macOS may report EPERM while the last group member exits.
    if (error.code === "EPERM") return true
    throw error
  }
}

export function runGroup(command, cwd, env, output = "inherit") {
  const leader = fork(self, [], {
    detached: true,
    cwd,
    env,
    execArgv: [],
    stdio: ["ignore", output, output, "ipc"],
  })
  let result
  leader.once("message", ({ code }) => {
    result = code
  })
  const done = new Promise((resolve, reject) => {
    leader.once("error", reject)
    leader.once("close", async () => {
      if (!leader.pid) return
      try {
        for (let i = 0; i < 100; i++) {
          if (!groupAlive(leader.pid)) return resolve(result ?? 137)
          await delay(50)
        }
        reject(new Error(`process group ${leader.pid} has not exited`))
      } catch (error) {
        reject(error)
      }
    })
    if (leader.pid) leader.send({ command }, () => {})
  })
  return {
    pid: leader.pid,
    done,
    stop() {
      if (leader.connected) leader.send({ stop: true }, () => {})
      return done
    },
  }
}
