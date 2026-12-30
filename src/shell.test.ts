import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { mkdir, mkdtemp, readFile, rm, symlink, watch } from "node:fs/promises"
import { join, resolve } from "node:path"
import { shell } from "./shell.js"
import { dataDirectory } from "./storage.js"

let root: string
const previousDataHome = process.env.XDG_DATA_HOME
const quote = (value: string) => process.platform === "win32" ? `"${value}"` : "'" + value.replaceAll("'", "'\\''") + "'"
const command = (script: string) => `${quote(process.execPath)} -e ${quote(script)}`
const output = (id: string) => join(dataDirectory(), "output", `${id}.log`)

before(async () => {
  await mkdir(resolve(".test-artifacts"), { recursive: true })
  root = await mkdtemp(resolve(".test-artifacts/shell-"))
  process.env.XDG_DATA_HOME = root
})
after(async () => {
  if (previousDataHome === undefined) delete process.env.XDG_DATA_HOME
  else process.env.XDG_DATA_HOME = previousDataHome
  if (root) await rm(root, { recursive: true, force: true })
})

test("large shell output has a bounded UTF-8 preview and a complete log", { timeout: 5_000 }, async () => {
  const input = command("process.stdout.write('a' + '🙂'.repeat(400000))")
  const result = await shell(input, root, "large", new AbortController().signal)
  assert.equal(result.exit, 0)
  const preview = "a" + "🙂".repeat(Math.floor((262_144 - 1) / 4))
  assert.equal(result.text, [`$ ${input}`, preview, `Full output: ${output("large")}`, "Exit code: 0"].join("\n"))
  assert.equal(await readFile(output("large"), "utf8"), "a" + "🙂".repeat(400000))
})

test("shell logs retain stdout, stderr and failed exit codes", { timeout: 5_000 }, async () => {
  const result = await shell(command("console.log('stdout'); console.error('stderr'); process.exitCode = 7"), root, "failed", new AbortController().signal)
  assert.equal(result.exit, 7)
  assert.match(result.text, /stdout/)
  assert.match(result.text, /stderr/)
  assert.match(result.text, /Exit code: 7$/)
  const log = await readFile(output("failed"), "utf8")
  assert.match(log, /stdout/); assert.match(log, /stderr/)
})

test("log write failures terminate the shell and report the disk error", { timeout: 5_000, skip: process.platform !== "linux" }, async () => {
  await mkdir(join(dataDirectory(), "output"), { recursive: true })
  await symlink("/dev/full", output("full"))
  await assert.rejects(shell(command("setInterval(() => process.stdout.write('x'.repeat(65536)), 1)"), root, "full", new AbortController().signal), { code: "ENOSPC" })
})

test("cancellation drains the log and kills descendants even if the shell exits first", { timeout: 10_000 }, async () => {
  const controller = new AbortController(), watcher = new AbortController()
  const ready = (async () => {
    for await (const event of watch(root, { signal: watcher.signal })) if (event.filename === "ready") return
  })()
  // Keep the shell wrapper around the command. The child outlives SIGTERM on POSIX.
  const script = "process.on('SIGTERM', () => {}); process.stdout.write('ready', () => require('fs').writeFileSync('ready', '')); setTimeout(() => console.log('survived'), 5000)"
  const running = shell(`${command(script)} && echo done`, root, "cancel", controller.signal)
  try {
    await Promise.race([ready, running.then((result) => assert.fail(result.text))])
    controller.abort()
    const result = await running
    assert.equal(result.exit, null)
    assert.equal(await readFile(output("cancel"), "utf8"), "ready")
    assert.match(result.text, /Command cancelled$/)
  } finally {
    controller.abort(); watcher.abort()
    await Promise.allSettled([running, ready])
  }
})

test("cancellation lets descendants with redirected output clean up", { timeout: 10_000, skip: process.platform === "win32" }, async () => {
  const controller = new AbortController(), watcher = new AbortController()
  const seen = async (name: string) => {
    for await (const event of watch(root, { signal: watcher.signal })) if (event.filename === name) return
  }
  const started = seen("grace-ready"), cleaned = seen("grace-cleaned")
  const script = "const fs = require('fs'); process.on('SIGTERM', () => setTimeout(() => { fs.writeFileSync('grace-cleaned', ''); process.exit() }, 300)); setInterval(() => {}, 1000); fs.writeFileSync('grace-ready', '')"
  const running = shell(`${command(script)} > /dev/null 2>&1; true`, root, "grace", controller.signal)
  try {
    await Promise.race([started, running.then((result) => assert.fail(result.text))])
    controller.abort()
    assert.equal((await running).exit, null)
    await cleaned
  } finally {
    controller.abort(); watcher.abort()
    await Promise.allSettled([running, started, cleaned])
  }
})
