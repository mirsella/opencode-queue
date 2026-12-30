import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { createServer, type ServerResponse } from "node:http"
import { spawn, type ChildProcess } from "node:child_process"
import { once, EventEmitter } from "node:events"
import { copyFile, cp, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { createHash, randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { OpenCode, type V2Event } from "@opencode/client"
import { QueueRpc } from "../src/rpc.js"
import { TestRpc } from "./helper-plugin.js"
import type { Selection } from "../src/types.js"

type Request = { label: string; model: string; variant?: string; body: Record<string, any>; response: ServerResponse }
const A: Selection = { agent: "build", model: { providerID: "queue-test", id: "a", variant: "xhigh" } }
const B: Selection = { agent: "plan", model: { providerID: "queue-test", id: "b", variant: "high" } }
const events: V2Event[] = [], requests: Request[] = [], changed = new EventEmitter()
let root: string, directory: string, plugin: string, child: ChildProcess, log = "", client: ReturnType<typeof OpenCode.make>, queue: ReturnType<typeof makeQueue>
function makeQueue(client: ReturnType<typeof OpenCode.make>) {
  const rpc = client.rpc(QueueRpc)
  const options = () => ({ location: { directory } })
  return { events: rpc.events,
    snapshot: (input: Parameters<typeof rpc.snapshot>[0]) => rpc.snapshot(input, options()),
    summary: (input: Parameters<typeof rpc.summary>[0]) => rpc.summary(input, options()),
    submit: (input: Parameters<typeof rpc.submit>[0]) => rpc.submit(input, options()),
    abort: (input: Parameters<typeof rpc.abort>[0]) => rpc.abort(input, options()),
  }
}
let baseUrl: string, mockPort: number
let stream = new AbortController()
let feed: Promise<void>, closed: Promise<unknown>
const automatic = new Set<string>()
function wait<T>(read: () => T | undefined, description: string, timeout = 20_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { changed.off("change", check); reject(new Error(`Timed out waiting for ${description}; requests=${JSON.stringify(requests.map(({label,model}) => ({label,model})))}; failures=${JSON.stringify(events.filter((event) => event.type === "session.execution.failed" || event.type === "session.execution.interrupted").slice(-5))}\n${log.slice(-4_000)}`)) }, timeout)
    function check() { const value = read(); if (value === undefined) return; clearTimeout(timer); changed.off("change", check); resolve(value) }
    changed.on("change", check); check()
  })
}
function reply(request: Request, tool?: string) {
  const { response, model } = request
  response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" })
  const content = request.label !== "bad-compact" && JSON.stringify(request.body.messages).includes("## Objective")
    ? "## Objective\n- Complete [queue-test:before-compact].\n## Requirements\n- (none)\n## Decisions\n- (none)\n## Work State\n### Completed\n- First response.\n### Active\n- Queue test.\n### Blocked\n- (none)\n## Next Move\n1. Continue the queue.\n## Relevant Files\n- (none)\n## Important Context\n- (none)"
    : "done"
  const delta = tool ? { role: "assistant", tool_calls: [{ index: 0, id: `call_${randomUUID()}`, type: "function", function: { name: tool, arguments: "{}" } }] } : { role: "assistant", content }
  response.write(`data: ${JSON.stringify({ id: "chatcmpl-queue", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`)
  response.end(`data: ${JSON.stringify({ id: "chatcmpl-queue", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } })}\n\ndata: [DONE]\n\n`)
}
const mock = createServer(async (incoming, response) => {
  try {
    let raw = ""; for await (const chunk of incoming) raw += chunk
    const body = JSON.parse(raw)
    const users = (body.messages ?? []).filter((message: any) => message.role === "user")
    const text = users.map(({content}: any) => typeof content === "string" ? content : Array.isArray(content) ? content.map((part: any) => part.text ?? "").join("") : "").join("\n")
    const label = [...text.matchAll(/\[queue-test:([\w-]+)\]/g)].at(-1)?.[1] ?? "auxiliary"
    const request: Request = { label, model: body.model, variant: incoming.headers["x-queue-variant"] as string | undefined, body, response }
    // Title and other auxiliary requests have no agent tools. Complete those
    // automatically while retaining complete primary request payloads.
    if (!(body.tools?.length)) { reply(request); return }
    requests.push(request); changed.emit("change")
    if (automatic.has(label)) reply(request)
  } catch (error) { response.writeHead(500); response.end(String(error)) }
})
const request = (label: string, start = 0) => wait(() => requests.slice(start).find((item) => item.label === label), `model request ${label}`)
const terminal = async (id: string, start: number) => {
  await client.session.wait({ sessionID: id })
  return wait(() => events.slice(start).find((event) => event.type === "session.execution.succeeded" && event.data.sessionID === id), `successful execution ${id}`)
}
const submit = (sessionID: string, text: string, selection = A, files?: { uri: string }[]) => queue.submit({ sessionID, prompt: { text, ...(files ? { files } : {}) }, selection, requestID: randomUUID() })
const create = async (selection = A) => (await client.session.create({ agent: selection.agent, model: selection.model, location: { directory } })).id

async function waitForPlugins(directory: string) {
  const deadline = Date.now() + 10_000
  const location = { directory }
  // A location can respond before its plugins finish registering their RPCs.
  for (;;) {
    const plugins = await client.plugin.list({ location })
    if (["opencode-queue", "queue-port-tests"].every((id) =>
      plugins.data.some((plugin) => plugin.id === id && plugin.state.status === "active"))) return
    if (Date.now() >= deadline) throw new Error(`Plugins did not become active in ${directory}: ${JSON.stringify(plugins.data)}\n${log.slice(-4_000)}`)
    await delay(50)
  }
}

async function startServer() {
  log = ""
  child = spawn("opencode2", ["serve", "--hostname", "127.0.0.1", "--port", "0", "--print-logs"], { cwd: directory, env: {
    ...process.env, XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data"), XDG_CACHE_HOME: join(root, "cache"), OPENCODE_PASSWORD: "integration-test-password",
  }, detached: true, stdio: ["ignore", "pipe", "pipe"] })
  closed = once(child, "close")
  const append = (value: Buffer) => { log = (log + value.toString()).slice(-100_000); changed.emit("change") }
  child.stdout!.on("data", append); child.stderr!.on("data", append)
  child.on("exit", () => changed.emit("change"))
  baseUrl = await wait(() => /https?:\/\/127\.0\.0\.1:\d+/.exec(log)?.[0], "v2 server address", 40_000)
  client = OpenCode.make({ baseUrl, headers: { authorization: `Basic ${Buffer.from("opencode:integration-test-password").toString("base64")}` } })
  await client.location.get({ location: { directory } })
  queue = makeQueue(client)
  feed = (async () => { for await (const event of client.event.subscribe({ signal: stream.signal })) { events.push(event); changed.emit("change") } })()
  await waitForPlugins(directory)
}
async function stopServer() {
  if (!child?.pid) return
  const kill = (signal: NodeJS.Signals) => {
    try { process.kill(-child.pid!, signal) } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error }
  }
  const timeout = setTimeout(() => kill("SIGKILL"), 5_000)
  kill("SIGTERM")
  try { await closed } finally { clearTimeout(timeout) }
}

before(async () => {
  await mkdir(resolve(".test-artifacts"), { recursive: true })
  root = await mkdtemp(resolve(".test-artifacts/v2-")); directory = join(root, "project")
  await mkdir(directory)
  const git = spawn("git", ["init", "--quiet"], { cwd: directory })
  assert.equal((await once(git, "exit"))[0], 0)
  const commit = spawn("git", ["-c", "user.name=Queue test", "-c", "user.email=queue@test.invalid", "commit", "--quiet", "--allow-empty", "-m", "fixture"], { cwd: directory })
  assert.equal((await once(commit, "exit"))[0], 0)
  await new Promise<void>((resolve) => mock.listen(0, "127.0.0.1", resolve))
  mockPort = (mock.address() as { port: number }).port
  // OpenCode's module loader treats installed plugins differently from local sources.
  plugin = join(root, "node_modules", "opencode-queue"); await mkdir(plugin, { recursive: true })
  for (const file of ["package.json", "index.ts", "tui.tsx"]) await copyFile(resolve(file), join(plugin, file))
  await cp(resolve("src"), join(plugin, "src"), { recursive: true })
  await symlink(resolve("node_modules"), join(plugin, "node_modules"), "dir")
  const helper = join(root, "helper"); await mkdir(helper)
  await copyFile(resolve("test/helper-plugin.ts"), join(helper, "index.ts"))
  await writeFile(join(helper, "package.json"), JSON.stringify({ name: "queue-port-tests", type: "module", exports: { ".": "./index.ts" } }))
  await symlink(resolve("node_modules"), join(helper, "node_modules"), "dir")
  await writeFile(join(directory, "opencode.json"), JSON.stringify({
    plugins: [plugin, helper], model: "queue-test/a#xhigh",
    agents: { plan: { model: "queue-test/b#high" } },
    providers: { "queue-test": { package: "@ai-sdk/openai-compatible", settings: { baseURL: `http://127.0.0.1:${mockPort}/v1`, apiKey: "integration-test" },
      models: Object.fromEntries(["a", "b"].map((id) => [id, { name: `Queue test ${id}`, capabilities: { tools: true }, limit: { context: 128_000, output: 2_048 }, variants: ["xhigh", "high"].map((variant) => ({ id: variant, headers: { "x-queue-variant": variant } })) }])) } },
    commands: { "test-review": { template: "[queue-test:review] $ARGUMENTS" } },
  }))
  await startServer()
}, { timeout: 60_000 })

after(async () => {
  stream.abort()
  await stopServer()
  await feed?.catch(() => {})
  for (const request of requests) request.response.destroy()
  mock.closeAllConnections(); await new Promise<void>((resolve) => mock.close(() => resolve()))
  if (root) await rm(root, { recursive: true, force: true })
})

test("v2 loads both plugins and privately replays saved model/agent/variant after completion", { timeout: 30_000 }, async () => {
  const id = await create(), start = events.length
  await submit(id, "[queue-test:first]")
  const first = await request("first")
  const plugins = await client.plugin.list({ location: { directory } })
  assert.ok(plugins.data.some((plugin) => plugin.id === "opencode-queue"), JSON.stringify(plugins))
  await submit(id, "/queue [queue-test:second]", B)
  assert.equal((await queue.snapshot({ sessionID: id })).items.length, 1)
  assert.equal((await client.session.inbox.list({ sessionID: id })).length, 0)
  assert.equal((await client.session.get({ sessionID: id })).model?.id, "a")
  assert.ok(!JSON.stringify(await client.session.context({ sessionID: id })).includes("queue-test:second"))
  assert.ok(!JSON.stringify(first.body).includes("queue-test:second"))
  assert.equal(first.variant, "xhigh")
  reply(first)
  const second = await request("second")
  assert.equal(second.model, "b"); assert.equal(second.variant, "high")
  const finish = events.length; reply(second); await terminal(id, finish)
  const context = await client.session.context({ sessionID: id })
  const assistants = context.filter((message) => message.type === "assistant")
  assert.ok(assistants.some((message) => message.model.id === "b" && message.agent === "plan"), JSON.stringify(assistants))
  assert.ok(events.slice(start).some((event) => event.type === "session.execution.succeeded"))
})

test("native queue selection leaves a running tool and its continuation alone until replay", { timeout: 30_000 }, async () => {
  const sessionID = await create(), start = events.length
  await client.session.prompt({ sessionID, text: "[queue-test:ongoing]" })
  const first = await request("ongoing")
  assert.equal(first.model, "a"); assert.equal(first.variant, "xhigh")
  const tool = first.body.tools.find((tool: any) => tool.function.name.includes("queue_test_checkpoint"))
  assert.ok(tool)
  reply(first, tool.function.name)
  const gates = client.rpc(TestRpc), options = { location: { directory } }
  await gates.wait({}, options)
  const next = requests.length
  try {
    // Enter in the native composer commits the picker selection before dispatching the slash command.
    await client.session.switchAgent({ sessionID, agent: B.agent })
    await client.session.switchModel({ sessionID, model: B.model })
    await client.session.command({ sessionID, name: "queue", text: "[queue-test:queued]" })
    const saved = await queue.snapshot({ sessionID })
    assert.equal(saved.items.length, 1)
    assert.deepEqual(saved.items[0]?.selection, B)
    assert.equal(saved.busy, true)
    assert.equal(saved.handoff, false)
    assert.equal(requests.length, next)
    const { agent, model } = await client.session.get({ sessionID })
    assert.deepEqual({ agent, model }, A)
  } finally { await gates.release({}, options) }
  const continuation = await request("ongoing", next)
  assert.equal(continuation.model, "a"); assert.equal(continuation.variant, "xhigh")
  assert.ok(JSON.stringify(continuation.body).includes("checkpoint released"))
  assert.ok(!JSON.stringify(continuation.body).includes("queue-test:queued"))
  reply(continuation)
  const queued = await request("queued")
  assert.equal(queued.model, "b"); assert.equal(queued.variant, "high")
  const executions = () => events.slice(start).filter((event) => "sessionID" in event.data && event.data.sessionID === sessionID &&
    event.type.startsWith("session.execution.")).map((event) => event.type)
  reply(queued)
  await wait(() => executions().filter((type) => type === "session.execution.succeeded")[1], "both turns to finish")
  assert.deepEqual(executions(),
    ["session.execution.started", "session.execution.succeeded", "session.execution.started", "session.execution.succeeded"])
})

test("native scheduling commands expose due times and release delayed prompts", { timeout: 30_000 }, async () => {
  const id = await create()
  await client.session.command({ sessionID: id, name: "queue:in", text: "2s [queue-test:scheduled]" })
  const snapshot = await queue.snapshot({ sessionID: id })
  assert.equal(snapshot.items.length, 0)
  assert.equal(snapshot.scheduled.length, 1)
  assert.equal(snapshot.scheduled[0]?.prompt.text, "[queue-test:scheduled]")
  assert.ok(Number.isSafeInteger(snapshot.scheduled[0]?.dueAt))

  const scheduled = await request("scheduled")
  await client.session.command({ sessionID: id, name: "queue:after", text: "1s [queue-test:after]" })
  const delayed = (await queue.snapshot({ sessionID: id })).items[0]
  assert.deepEqual(delayed?.kind === "prompt" && delayed.after, { delay: 1_000 })
  const finish = events.length; reply(scheduled); await terminal(id, finish)
  const after = await request("after")
  const afterFinish = events.length; reply(after); await terminal(id, afterFinish)
  assert.equal((await queue.snapshot({ sessionID: id })).scheduled.length, 0)

  const local = new Date(Date.now() + 5 * 60_000)
  const time = [local.getHours(), local.getMinutes()].map((value) => String(value).padStart(2, "0")).join(":")
  await client.session.command({ sessionID: id, name: "queue:at", text: `${time} later` })
  const later = (await queue.snapshot({ sessionID: id })).scheduled[0]
  assert.equal(later?.prompt.text, "later")
  assert.equal(later?.dueAt, local.setSeconds(0, 0))
  await client.session.command({ sessionID: id, name: "queue:clear", text: "" })
})

test("live selection handoff waits for a tool checkpoint, interrupts the old turn and resumes with the new model", { timeout: 30_000 }, async () => {
  const plugins = await client.plugin.list({ location: { directory } })
  assert.ok(plugins.data.some((plugin) => plugin.id === "queue-port-tests" && plugin.state.status === "active"), JSON.stringify(plugins.data.filter((plugin) => plugin.id === "queue-port-tests")))
  const id = await create(), start = requests.length
  await submit(id, "[queue-test:checkpoint]")
  const first = await request("checkpoint", start)
  const tool = first.body.tools.find((tool: any) => tool.function.name.includes("queue_test_checkpoint"))
  assert.ok(tool, JSON.stringify(first.body.tools.map((tool: any) => tool.function.name)))
  reply(first, tool.function.name)
  const gates = client.rpc(TestRpc)
  await gates.wait({}, { location: { directory } })
  await submit(id, "/queue:now [queue-test:handoff]", B)
  assert.equal((await client.session.get({ sessionID: id })).model?.id, "a")
  const eventStart = events.length
  await gates.release({}, { location: { directory } })
  const second = await request("handoff", start + 1)
  assert.equal(second.model, "b"); assert.equal(second.variant, "high")
  await wait(() => events.slice(eventStart).find((event) => event.type === "session.execution.interrupted" && event.data.sessionID === id), "checkpoint interruption")
  const finish = events.length; reply(second); await terminal(id, finish)
  assert.equal((await queue.snapshot({ sessionID: id })).gate, "ready")
})

test("replaying a command without a model turn releases the next entry", { timeout: 30_000 }, async () => {
  const sessionID = await create(), start = events.length
  await submit(sessionID, "/queue:stop")
  await submit(sessionID, "/queue /queue:list")
  await submit(sessionID, "/queue [queue-test:after-list]")
  await submit(sessionID, "/queue:start")
  const next = await request("after-list")
  assert.ok(events.slice(start).some((event) => event.type === "rpc.opencode-queue.report" &&
    (event.data as any).sessionID === sessionID && (event.data as any).list))
  reply(next); await terminal(sessionID, start)
  assert.equal((await queue.snapshot({ sessionID })).items.length, 0)
})

test("queued custom commands, missing-command fallback, shells, carries and pause controls use native v2 sessions", { timeout: 30_000 }, async () => {
  const id = await create()
  await submit(id, "/queue:stop")
  await submit(id, "/queue !printf queue-shell")
  await submit(id, "/queue /test-review changes")
  await submit(id, "/queue:carry")
  await submit(id, "/queue /missing-command [queue-test:fallback]", B)
  assert.equal((await queue.snapshot({ sessionID: id })).items.length, 4)
  const start = events.length
  await submit(id, "/queue:start")
  const review = await request("review"); reply(review)
  await terminal(id, start)
  const fallback = await request("fallback")
  assert.equal(fallback.model, "b")
  const carry = await wait(() => events.find((event) => event.type === "rpc.opencode-queue.carry" && (event.data as any).sessionID === id), "carry notification")
  assert.ok(carry)
  const destination = (carry.data as any).destination as string
  const finish = events.length; reply(fallback); await terminal(destination, finish)
  const context = await client.session.context({ sessionID: id })
  assert.ok(JSON.stringify(context).includes("queue-shell"))
  assert.equal((await queue.snapshot({ sessionID: id })).items.length, 0)
})


test("manual compaction uses saved selection and releases the next queued prompt", { timeout: 30_000 }, async () => {
  const id = await create()
  await submit(id, "[queue-test:before-compact]")
  const first = await request("before-compact")
  await submit(id, "/queue /compact", B)
  await submit(id, "/queue [queue-test:after-compact]")
  const compactStart = requests.length
  automatic.add("before-compact")
  reply(first)
  const summary = await wait(() => requests.slice(compactStart).find((item) => item.model === "b"), "compaction model request")
  assert.equal(summary.variant, "high")
  const next = await request("after-compact")
  const compact = await wait(() => events.find((event) => event.type === "session.compaction.ended" && event.data.sessionID === id), "manual compaction")
  assert.equal((compact.data as any).model?.id, "b")
  assert.equal((compact.data as any).model?.variant, "high")
  assert.equal(next.model, "a")
  const start = events.length; reply(next); await terminal(id, start)
})

test("a failed native compaction suspends remaining entries despite later model completion", { timeout: 30_000 }, async () => {
  const id = await create()
  await submit(id, "[queue-test:bad-compact]")
  const first = await request("bad-compact")
  await submit(id, "/queue /compact", B)
  await submit(id, "/queue [queue-test:after-failed-compact]")
  automatic.add("bad-compact"); reply(first)
  await wait(() => events.find((event) => event.type === "session.compaction.failed" && event.data.sessionID === id), "failed compaction")
  await client.session.wait({ sessionID: id })
  const snapshot = await queue.snapshot({ sessionID: id })
  assert.equal(snapshot.gate, "interrupted")
  assert.equal(snapshot.items[0]?.prompt.text, "[queue-test:after-failed-compact]")
  assert.ok(!requests.some((item) => item.label === "after-failed-compact"))
  await submit(id, "/queue:clear")
})

test("moving within a project preserves paused entries and uses the destination directory", { timeout: 30_000 }, async () => {
  const id = await create(), target = join(directory, "moved")
  await mkdir(target)
  await submit(id, "/queue:stop")
  await submit(id, "/queue !pwd")
  await client.session.move({ sessionID: id, directory: target })
  await client.session.wait({ sessionID: id })
  await waitForPlugins(target)
  const scoped = client.rpc(QueueRpc), options = { location: { directory: target } }
  assert.equal((await scoped.snapshot({ sessionID: id }, options)).stopped, true)
  await scoped.submit({ sessionID: id, prompt: { text: "/queue:start" }, selection: A, requestID: randomUUID() }, options)
  await wait(() => events.find((event) => event.type === "rpc.opencode-queue.changed" && (event.data as any).sessionID === id), "moved queue update")
  await client.session.wait({ sessionID: id })
  const context = await client.session.context({ sessionID: id })
  assert.ok(JSON.stringify(context).includes(target), JSON.stringify(context))
})

test("moving to another project retains the existing queue and its controls", { timeout: 30_000 }, async () => {
  const id = await create(), target = join(root, "other-project")
  await mkdir(target)
  for (const args of [["init", "--quiet"], ["-c", "user.name=Queue tests", "-c", "user.email=queue@example.invalid", "commit", "--allow-empty", "--quiet", "-m", "other project"]]) {
    const child = spawn("git", args, { cwd: target }); const [code] = await once(child, "exit"); assert.equal(code, 0)
  }
  await copyFile(join(directory, "opencode.json"), join(target, "opencode.json"))
  await submit(id, "/queue:stop"); await submit(id, "/queue [queue-test:other-project]", B)
  await client.session.move({ sessionID: id, directory: target }); await client.session.wait({ sessionID: id })
  await waitForPlugins(target)
  const moved = client.rpc(QueueRpc), options = { location: { directory: target } }
  const snapshot = await moved.snapshot({ sessionID: id }, options)
  assert.equal(snapshot.stopped, true)
  assert.equal(snapshot.items[0]?.prompt.text, "[queue-test:other-project]")
  await moved.submit({ sessionID: id, prompt: { text: "/queue:start" }, selection: A, requestID: randomUUID() }, options)
  const next = await request("other-project"); assert.equal(next.model, "b"); assert.equal(next.variant, "high")
  const start = events.length; reply(next); await terminal(id, start)
})

test("v1 migration replays the saved model, variant and file through the native v2 server", { timeout: 40_000 }, async () => {
  const id = await create(), uri = `data:text/plain;base64,${Buffer.from("migrated attachment").toString("base64")}`
  const projectID = "legacy-project", text = "[queue-test:migrated]"
  stream.abort(); await stopServer(); await feed.catch(() => {})
  const storage = join(root, "data", "opencode", "opencode-queue")
  await mkdir(storage, { recursive: true })
  await writeFile(join(storage, `${createHash("sha256").update(projectID).digest("hex")}.json`), JSON.stringify({
    version: 1, projectID, sessions: { [id]: { stopped: true, hidden: [], items: [{ kind: "prompt", body: text,
      info: { agent: B.agent, model: { providerID: B.model.providerID, modelID: B.model.id }, variant: B.model.variant },
      parts: [{ type: "text", text }, { type: "file", mime: "text/plain", url: uri, filename: "migrated.txt" }],
    }] } },
  }))
  stream = new AbortController(); await startServer()
  const saved = await queue.snapshot({ sessionID: id })
  assert.equal(saved.stopped, true)
  assert.equal(saved.gate, "waiting")
  assert.equal(saved.items[0]?.prompt.files?.[0]?.uri, uri)
  assert.deepEqual(saved.items[0]?.selection, B)
  await submit(id, "/queue:start")
  const migrated = await request("migrated")
  assert.equal(migrated.model, "b")
  assert.equal(migrated.variant, "high")
  assert.ok(JSON.stringify(migrated.body).includes("migrated attachment"))
  const start = events.length; reply(migrated); await terminal(id, start)
})

test("a server restart retains paused queues, attachments and saved selection", { timeout: 40_000 }, async () => {
  const id = await create(), uri = `data:text/plain;base64,${Buffer.from("persistent attachment").toString("base64")}`
  await submit(id, "/queue:stop")
  await submit(id, "/queue [queue-test:restored]", B, [{ uri }])
  stream.abort(); await stopServer(); await feed.catch(() => {})
  stream = new AbortController(); await startServer()
  const saved = await queue.snapshot({ sessionID: id })
  assert.equal(saved.stopped, true); assert.equal(saved.gate, "waiting")
  assert.equal(saved.items[0]?.prompt.files?.[0]?.uri, uri)
  assert.equal(saved.items[0]?.selection?.model.id, "b")
  await submit(id, "/queue:start")
  const restored = await request("restored")
  assert.equal(restored.model, "b"); assert.equal(restored.variant, "high")
  assert.ok(JSON.stringify(restored.body).includes("persistent attachment"))
  const start = events.length; reply(restored); await terminal(id, start)
})

test("native command arguments rebase attachment mentions from the full input line", { timeout: 30_000 }, async () => {
  const id = await create(), uri = `file://${join(directory, "notes.txt")}`
  await writeFile(join(directory, "notes.txt"), "notes")
  await client.session.command({ sessionID: id, name: "queue:stop", text: "" })
  await client.session.command({ sessionID: id, name: "queue", text: "one" })
  await client.session.command({ sessionID: id, name: "queue", text: "two" })
  // The TUI strips "/queue:edit " before invoking the command, but keeps the
  // mention range measured from the full input line.
  await client.session.command({ sessionID: id, name: "queue:edit", text: "2 summarize @notes.txt ",
    files: [{ uri, name: "notes.txt", mention: { start: 24, end: 34, text: "@notes.txt" } }] })
  const saved = await queue.snapshot({ sessionID: id })
  assert.equal(saved.items[1]?.prompt.text, "summarize @notes.txt")
  assert.deepEqual(saved.items[1]?.prompt.files, [{ uri, name: "notes.txt", mention: { start: 10, end: 20, text: "@notes.txt" } }])
  const mention = saved.items[1]?.prompt.files?.[0]?.mention
  assert.ok(mention && saved.items[1]!.prompt.text.slice(mention.start, mention.end) === "@notes.txt")
})

test("queue edits replace numbered and last waiting entries before replay", { timeout: 30_000 }, async () => {
  const id = await create(), start = requests.length
  await submit(id, "/queue:stop")
  await submit(id, "/queue [queue-test:edit-before-first]")
  await submit(id, "/queue [queue-test:edit-before-last]")
  await client.session.command({ sessionID: id, name: "queue:edit", text: "1 [queue-test:edit-after-first] " })
  await client.session.command({ sessionID: id, name: "queue:edit", text: "[queue-test:edit-after-last] " })
  const saved = await queue.snapshot({ sessionID: id })
  assert.deepEqual(saved.items.map((item) => item.prompt.text), ["[queue-test:edit-after-first]", "[queue-test:edit-after-last]"])
  assert.deepEqual(saved.items.map((item) => item.selection?.model.id), ["a", "a"])
  await submit(id, "/queue:start")
  const first = await request("edit-after-first", start)
  assert.ok(JSON.stringify(first.body).includes("[queue-test:edit-after-first]"))
  assert.ok(!JSON.stringify(first.body).includes("edit-before"))
  const firstFinish = events.length; reply(first); await terminal(id, firstFinish)
  const last = await request("edit-after-last", start)
  assert.ok(JSON.stringify(last.body).includes("[queue-test:edit-after-last]"))
  assert.ok(!JSON.stringify(last.body).includes("edit-before"))
  const lastFinish = events.length; reply(last); await terminal(id, lastFinish)
})

test("queue edits keep inherited files, can become shells, and report invalid targets", { timeout: 30_000 }, async () => {
  const id = await create(), uri = `data:text/plain;base64,${Buffer.from("edited attachment").toString("base64")}`
  await submit(id, "/queue:stop")
  await submit(id, "/queue [queue-test:edit-file]", A, [{ uri }])
  const summary = await queue.summary({ sessionID: id })
  assert.deepEqual(summary, { waiting: 1, scheduled: 0, stopped: true, gate: "interrupted", text: "[queue-test:edit-file]" })
  const { sidebar } = await queue.summary({ sessionID: id, sidebar: true })
  assert.deepEqual(sidebar, { status: "1 waiting · paused", sending: [], entries: [{ text: "[queue-test:edit-file]" }] })
  await client.session.command({ sessionID: id, name: "queue:edit", text: "[queue-test:edit-file-text] " })
  let saved = await queue.snapshot({ sessionID: id })
  assert.equal(saved.items[0]?.prompt.text, "[queue-test:edit-file-text]")
  assert.deepEqual(saved.items[0]?.prompt.files, [{ uri }])
  await assert.rejects(client.session.command({ sessionID: id, name: "queue:edit", text: "9 nope " }), /out of range/)
  await client.session.command({ sessionID: id, name: "queue:edit", text: "!printf queue-edit-shell " })
  saved = await queue.snapshot({ sessionID: id })
  assert.equal(saved.items[0]?.kind, "shell")
  assert.equal(saved.items[0]?.prompt.files, undefined)
  // opencode holds shell output in the session inbox until the next model
  // turn, so queue a prompt after the shell and check that turn.
  await submit(id, "/queue [queue-test:after-edit-shell]")
  const start = events.length, requestStart = requests.length
  await submit(id, "/queue:start")
  const next = await request("after-edit-shell", requestStart)
  assert.ok(JSON.stringify(next.body).includes("queue-edit-shell"))
  reply(next); await terminal(id, start)
  assert.ok(JSON.stringify(await client.session.context({ sessionID: id })).includes("queue-edit-shell"))
})

async function launchTui(id: string, cols: number) {
  const launch = join(root, `tui-${id}.sh`)
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"
  await writeFile(launch, `#!/bin/sh\nstty rows 40 cols ${cols}\nexec opencode2 --server ${quote(baseUrl)} --session ${quote(id)} ${quote(directory)}\n`)
  let output = ""
  const ui = spawn("script", ["--quiet", "--flush", "--return", "--command", `sh ${quote(launch)}`, "/dev/null"], {
    cwd: directory, detached: true, env: { ...process.env, TERM: "xterm-256color", OPENCODE_PASSWORD: "integration-test-password",
      XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data"), XDG_CACHE_HOME: join(root, "cache") },
    stdio: ["pipe", "pipe", "pipe"],
  })
  const closed = once(ui, "close")
  const append = (chunk: Buffer) => {
    const text = chunk.toString()
    if (text.includes("\x1b[6n")) ui.stdin!.write("\x1b[1;1R")
    output = (output + text).slice(-200_000); changed.emit("change")
  }
  ui.stdout!.on("data", append); ui.stderr!.on("data", append)
  const plain = () => output.replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g, "")
  const close = async () => {
    const kill = (signal: NodeJS.Signals) => { try { process.kill(-ui.pid!, signal) } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error } }
    const timer = setTimeout(() => kill("SIGKILL"), 5_000)
    kill("SIGTERM")
    try { await closed } finally { clearTimeout(timer) }
  }
  return { ui, plain, close }
}

async function setDisplay(display: "native" | "none", keybinds = {}) {
  const config = join(root, "config", "opencode")
  await mkdir(config, { recursive: true })
  const file = join(config, "cli.json")
  await writeFile(file, JSON.stringify({ plugins: [{ package: plugin, options: { display } }], keybinds }))
  return () => rm(file)
}

for (const row of [true, false]) test(`native TUI queues privately and lists entries ${row ? "with" : "without"} the preview`, { timeout: 40_000 }, async (t) => {
  t.after(await setDisplay("native", row ? {} : { "input.submit": "f6", "prompt.submit": "f7" }))
  if (!row) {
    const file = join(plugin, "src", "row.ts")
    await rm(file)
    t.after(() => copyFile(resolve("src/row.ts"), file))
  }
  const submitInput = row ? "\r" : "\x1b[17~", submitPrompt = row ? "\r" : "\x1b[18~"
  const id = await create()
  await client.session.switchModel({ sessionID: id, model: { providerID: "queue-test", id: "a" } })
  const { ui, plain, close } = await launchTui(id, 160)
  async function snapshot(predicate: (snapshot: Awaited<ReturnType<typeof queue.snapshot>>) => boolean) {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { off(); reject(new Error(`TUI submit did not reach expected state\n${plain().slice(-6000)}`)) }, 10_000)
      const check = async () => {
        try { if (!predicate(await queue.snapshot({ sessionID: id }))) return; clearTimeout(timer); off(); resolve() }
        catch (error) { clearTimeout(timer); off(); reject(error) }
      }
      const off = queue.events.on("changed", ({ data }) => { if (data.sessionID === id) void check() })
      void check()
    })
  }
  try {
    await wait(() => plain().includes("ctrl+p") ? true : undefined, "TUI ready")
    ui.stdin!.write("/queue:stop ")
    await wait(() => plain().includes("/queue:stop") ? true : undefined, "native pause command input")
    ui.stdin!.write(submitInput)
    await snapshot((value) => value.stopped)
    const start = events.length
    ui.stdin!.write("\x14") // Ctrl+T selects xhigh for the queued entry.
    await wait(() => plain().includes("xhigh") ? true : undefined, "picked variant")
    ui.stdin!.write("/queue [queue-test:tui]")
    await wait(() => plain().includes("[queue-test:tui]") ? true : undefined, "native queue command input")
    ui.stdin!.write(submitInput)
    await snapshot((value) => value.items.length === 1)
    const saved = await queue.snapshot({ sessionID: id })
    assert.equal(saved.items[0]?.prompt.text, "[queue-test:tui]")
    assert.equal(saved.items[0]?.selection?.model.id, "a")
    assert.equal(saved.items[0]?.selection?.model.variant, "xhigh")
    await wait(() => events.slice(start).find((event) => event.type === "session.model.selected" &&
      event.data.sessionID === id && event.data.previous?.variant === "xhigh" && event.data.model.variant === "default"), "restored variant")
    assert.ok(!JSON.stringify(await client.session.context({ sessionID: id })).includes("queue-test:tui"))
    const preview = "1 waiting · paused · [queue-test:tui]"
    if (row) await wait(() => plain().includes(preview) ? true : undefined, "live queue preview")
    assert.ok(!plain().includes("1. [queue-test:tui]"))
    const agentStart = events.length, offset = plain().length
    ui.stdin!.write("\x1b[Z") // Shift+Tab picks Plan and its configured model.
    await wait(() => /plan/i.test(plain().slice(offset)) ? true : undefined, "picked agent")
    ui.stdin!.write("/queue:in 1h [queue-test:later]")
    await wait(() => plain().includes("[queue-test:later]") ? true : undefined, "native scheduled command input")
    ui.stdin!.write(submitPrompt)
    await snapshot((value) => value.scheduled.length === 1)
    assert.deepEqual((await queue.snapshot({ sessionID: id })).scheduled[0]?.selection, B)
    await wait(() => events.slice(agentStart).find((event) => event.type === "session.agent.selected" &&
      event.data.sessionID === id && event.data.previous === "plan" && event.data.agent === "build"), "restored agent")
    await wait(() => events.slice(agentStart).find((event) => event.type === "session.model.selected" &&
      event.data.sessionID === id && event.data.model.id === "a" && event.data.model.variant === "default"), "restored agent's model")
    ui.stdin!.write("/queue:list ")
    await wait(() => plain().includes("/queue:list") ? true : undefined, "native list command input")
    ui.stdin!.write(submitInput)
    await wait(() => plain().includes("plan · queue-test/b (high)") ? true : undefined, "scheduled entry's saved selection")
    assert.ok(plain().includes("Waiting · 1"))
    assert.ok(plain().includes("1. [queue-test:tui]"))
    assert.ok(plain().includes("Scheduled · 1"))
    assert.ok(plain().includes("2. [queue-test:later]"))
    assert.equal((await client.session.get({ sessionID: id })).model?.variant, "default")
    assert.equal(plain().includes(preview), row)
    assert.ok(!plain().includes("Ctrl+Q opens queue input"))
  } catch (error) { throw new Error(`${error instanceof Error ? error.message : JSON.stringify(error)}\n${log.slice(-2000)}\n${plain().slice(-2000)}`, { cause: error }) }
  finally { await close() }
})

test("none hides both displays and leaves the queue dialog available", { timeout: 40_000 }, async (t) => {
  t.after(await setDisplay("none"))
  const id = await create()
  await submit(id, "/queue:stop")
  await submit(id, "/queue hidden prompt")
  const { ui, plain, close } = await launchTui(id, 160)
  try {
    await wait(() => plain().includes("ctrl+p") ? true : undefined, "TUI ready")
    ui.stdin!.write("/queue:list ")
    await wait(() => plain().includes("/queue:list") ? true : undefined, "list input")
    assert.ok(!plain().includes("hidden prompt"))
    ui.stdin!.write("\r")
    await wait(() => plain().includes("1. hidden prompt") ? true : undefined, "queue dialog")
  } finally { await close() }
})

test("the sidebar panel numbers entries, shows their timing and respects the plugin option", { timeout: 40_000 }, async () => {
  const id = await create()
  await submit(id, "/queue:stop")
  await submit(id, "/queue first entry")
  await submit(id, "/queue:after 30m delayed entry")
  await submit(id, "/queue:in 48h scheduled entry")
  const { plain, close } = await launchTui(id, 160)
  try {
    for (const text of ["2 waiting · 1 scheduled · paused", "1. first entry", "2. ⏱ wait 30m delayed entry"])
      await wait(() => plain().includes(text) ? true : undefined, `sidebar text ${text}`)
    await wait(() => /3\. ⏱ \w+ \d+, [\d:]+\s[AP]M .*entry/.test(plain()) ? true : undefined, "sidebar due time")
    assert.ok(!plain().includes("paused · first entry"))
  } catch (error) { throw new Error(`${error instanceof Error ? error.message : JSON.stringify(error)}\n${plain().slice(-2000)}`, { cause: error }) }
  finally { await close() }

  assert.equal((await queue.snapshot({ sessionID: id })).sidebar, true)
  const disabled = join(root, "sidebar-disabled"); await mkdir(disabled)
  await writeFile(join(disabled, "opencode.json"), JSON.stringify({ plugins: [{ package: plugin, options: { sidebar: { enabled: false } } }, join(root, "helper")] }))
  await waitForPlugins(disabled)
  assert.equal((await client.rpc(QueueRpc).snapshot({ sessionID: id }, { location: { directory: disabled } })).sidebar, false)
  assert.deepEqual(await client.rpc(QueueRpc).display({}, { location: { directory: disabled } }), { display: "none" })
  const native = join(root, "native-display"); await mkdir(native)
  await writeFile(join(native, "opencode.json"), JSON.stringify({ plugins: [{ package: plugin, options: { display: "native" } }, join(root, "helper")] }))
  await waitForPlugins(native)
  assert.deepEqual(await client.rpc(QueueRpc).display({}, { location: { directory: native } }), { display: "native" })
})
