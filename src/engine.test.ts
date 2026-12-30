import assert from "node:assert/strict"
import { test } from "node:test"
import { EventEmitter } from "node:events"
import { randomUUID } from "node:crypto"
import { QueueEngine, type Host, type Store, type Session } from "./engine.js"
import { formatDuration, offsetPrompt, parse } from "./parser.js"
import type { Entry, Input, Notification, Selection, Snapshot } from "./types.js"

const A: Selection = { agent: "build", model: { providerID: "test", id: "a", variant: "xhigh" } }
const B: Selection = { agent: "plan", model: { providerID: "test", id: "b", variant: "high" } }
function deferred<T = void>() { let resolve!: (value: T) => void; const promise = new Promise<T>((done) => { resolve = done }); return { promise, resolve } }

function fakeClock(start = 0) {
  let now = start, next = 0
  const timers = new Map<number, { at: number; run: () => void }>()
  return {
    now: () => now,
    set: (run: () => void, delay: number) => { const id = ++next; timers.set(id, { at: now + delay, run }); return id },
    clear: (handle: unknown) => { timers.delete(handle as number) },
    advance(ms: number) {
      now += ms
      for (const [id, timer] of [...timers].sort((a, b) => a[1].at - b[1].at)) {
        if (timer.at > now) continue
        timers.delete(id)
        timer.run()
      }
    },
    pending: () => timers.size,
  }
}

function fixture(restored?: Store, clock = fakeClock()) {
  const signals = new EventEmitter()
  const sessions = new Map<string, Session>([["one", { id: "one", directory: "/project", selection: structuredClone(A) }]])
  const sent: { sessionID: string; item: Entry }[] = [], notices: Notification[] = [], errors: unknown[] = [], actions: string[] = []
  let disk: Store = restored ?? { version: 2, sessions: {} }
  let engine!: QueueEngine
  const host: Host = {
    get: async (id) => { const value = sessions.get(id); if (!value) throw new Error("Session not found"); return structuredClone(value) },
    select: async (id, selection) => { actions.push("select"); sessions.get(id)!.selection = structuredClone(selection) },
    interrupt: async (id) => { actions.push("interrupt"); await engine.observe(id, "interrupted") },
    wait: async () => { actions.push("wait") },
    send: async (sessionID, item, signal) => { signal.throwIfAborted(); sent.push({ sessionID, item }); signals.emit("change") },
    create: async (session, selection) => { const id = `new-${sessions.size}`; sessions.set(id, { id, directory: session.directory, selection }); return id },
    remove: async (id) => { sessions.delete(id) },
    persist: async (store) => { disk = structuredClone(store) },
    notify: (event) => { notices.push(event); signals.emit("change") },
    log: (error) => { errors.push(error); signals.emit("change") },
  }
  engine = new QueueEngine(host, restored, clock)
  const input = (text: string, selection = A, extra: Partial<Input> = {}): Input => ({ sessionID: "one", requestID: randomUUID(), selection: structuredClone(selection), prompt: { text }, ...extra })
  const submit = async (text: string, selection = A, extra: Partial<Input> = {}) => (await engine.submit(input(text, selection, extra))).snapshot
  const wait = (predicate: (snapshot: Snapshot) => boolean, id = "one") => new Promise<Snapshot>((resolve, reject) => {
    const timeout = setTimeout(() => { signals.off("change", check); reject(new Error("Queue did not reach expected state")) }, 2_000)
    const check = () => { void engine.snapshot(id).then((snapshot) => {
      if (!predicate(snapshot)) return
      clearTimeout(timeout); signals.off("change", check); resolve(snapshot)
    }, reject) }
    signals.on("change", check); check()
  })
  return { engine, host, sessions, sent, notices, errors, actions, input, submit, wait, clock, disk: () => disk }
}

test("a migrated carry waits while paused and creates its destination with the source selection", async () => {
  const f = fixture({ version: 2, sessions: { one: { stopped: true, receipts: {}, items: [
    { id: "legacy-carry", kind: "carry", prompt: { text: "/queue:carry" } },
    { id: "legacy-prompt", kind: "prompt", prompt: { text: "after carry" }, selection: A },
  ] } } })
  const create = f.host.create
  let inherited: Selection | undefined
  f.host.create = async (source, selection) => { inherited = selection; return create(source, selection) }
  try {
    f.sessions.get("one")!.selection = structuredClone(B)
    await f.submit("/queue:flush")
    await f.engine.settled()
    assert.equal(f.sessions.size, 1)
    assert.equal((await f.engine.snapshot("one")).items.length, 2)
    await f.submit("/queue:start")
    await f.engine.settled()
    assert.deepEqual(inherited, B)
    assert.equal(f.sent[0]?.item.prompt.text, "after carry")
    assert.deepEqual(f.sent[0]?.item.selection, A)
  } finally { await f.engine.dispose() }
})

test("parses queue syntax, commands, shells and carries without mutating attachments", () => {
  const files = [{ uri: "file:///image.png" }]
  const prompt = { text: "/queue /review diff", files }
  const parsed = parse(prompt)
  assert.equal("kind" in parsed && parsed.kind, "command")
  assert.equal("prompt" in parsed && parsed.prompt.text, "/review diff")
  assert.deepEqual(prompt, { text: "/queue /review diff", files })
  assert.equal("kind" in parse({ text: "hello /q" }) && (parse({ text: "hello /q" }) as { kind: string }).kind, "prompt")
  assert.equal("kind" in parse({ text: "/queue !pwd" }) && (parse({ text: "/queue !pwd" }) as { kind: string }).kind, "shell")
  assert.equal("kind" in parse({ text: "/queue:carry-front" }) && (parse({ text: "/queue:carry-front" }) as { kind: string }).kind, "carry")
  for (const text of ["/queue:clear 0", "/queue:clear 1e2", "/queue:clear 999999999999999999", "/queue:carry x", "/queue /compact x", "/queue !", "/queue:stop text"]) assert.throws(() => parse({ text }))
  assert.throws(() => parse({ text: "/queue !pwd", files }))
})

test("queue edits parse an optional target and keep the replacement text intact", () => {
  const edit = (text: string, extra: Partial<Parameters<typeof parse>[0]> = {}) => {
    const parsed = parse({ text, ...extra })
    assert.ok("control" in parsed && parsed.control === "queue:edit")
    return parsed.edit
  }
  assert.deepEqual(edit("/queue:edit corrected"), { target: "last", prompt: { text: "corrected" } })
  assert.deepEqual(edit("/queue:edit first corrected"), { target: "first", prompt: { text: "corrected" } })
  assert.deepEqual(edit("/queue:edit last 2 apples"), { target: "last", prompt: { text: "2 apples" } })
  assert.deepEqual(edit("/queue:edit 2 /review diff"), { target: 2, prompt: { text: "/review diff" } })
  assert.deepEqual(edit("/queue:edit 3 42"), { target: 3, prompt: { text: "42" } })
  assert.deepEqual(edit("/queue:edit 1e2 apples"), { target: "last", prompt: { text: "1e2 apples" } })
  for (const text of ["/queue:edit", "/queue:edit first", "/queue:edit 2", "/queue:edit 0 corrected", "/queue:edit 999999999999999999 corrected"])
    assert.throws(() => edit(text))
  const text = "/queue:edit 2 use @file"
  const files = [{ uri: "file:///image.png", mention: { start: text.indexOf("@file"), end: text.length, text: "@file" } }]
  assert.deepEqual(edit(text, { files }), {
    target: 2,
    prompt: { text: "use @file", files: [{ uri: "file:///image.png", mention: { start: text.indexOf("@file") - text.indexOf("use"), end: "use @file".length, text: "@file" } }] },
  })
  // Mentions inside the control prefix or target token cannot fall within the replacement text.
  assert.throws(() => edit("/queue:edit 2 use", { files: [{ uri: "file:///image.png", mention: { start: 12, end: 13, text: "2" } }] }), /Mention is outside/)
})

test("scheduling parses relative delays, local times and mention offsets", () => {
  const relative = (text: string) => {
    const parsed = parse({ text })
    assert.ok("control" in parsed && parsed.control === "queue:in")
    return parsed
  }
  assert.equal(relative("/queue:in 90s go").delay, 90_000)
  for (const [text, label] of [["30m", "30m"], ["1h30m", "1h30m"], ["90s", "1m30s"], ["500ms", "500ms"], ["2d1s", "2d1s"]])
    assert.equal(formatDuration(relative(`/queue:in ${text} go`).delay), label)
  assert.equal(relative("/queue:in 1h30m go").delay, 5_400_000)
  assert.equal(relative("/queue:in 500ms go").delay, 500)
  assert.equal(relative("/queue:in 2d go").delay, 172_800_000)
  assert.equal(relative("/queue:in 1h30m /review diff").prompt.text, "/review diff")
  for (const text of ["/queue:in", "/queue:in 10m", "/queue:in 0s go", "/queue:in 1w go", "/queue:in 366d go"])
    assert.throws(() => relative(text))
  const at = (text: string) => {
    const parsed = parse({ text })
    assert.ok("control" in parsed && parsed.control === "queue:at")
    return parsed
  }
  assert.equal(at("/queue:at 14:30 go").minute, 870)
  assert.equal(at("/queue:at 2:30PM go").minute, 870)
  assert.equal(at("/queue:at 12:00am go").minute, 0)
  assert.equal(at("/queue:at 12:00pm go").minute, 720)
  for (const text of ["/queue:at", "/queue:at 14:30", "/queue:at 24:00 go", "/queue:at 2:60 go", "/queue:at 13:00pm go", "/queue:at 14 go"])
    assert.throws(() => at(text))
  const text = "/queue:in 10m use @file"
  const files = [{ uri: "file:///image.png", mention: { start: text.indexOf("@file"), end: text.length, text: "@file" } }]
  const parsed = parse({ text, files })
  assert.ok("control" in parsed && parsed.control === "queue:in")
  assert.deepEqual(parsed.prompt.files?.[0]?.mention, { start: 4, end: 9, text: "@file" })
  // Native commands receive the text after "/queue:in " but full-line offsets.
  const native = { text: "10m use @file", files: [{ uri: "file:///image.png", mention: { start: 18, end: 23, text: "@file" } }] }
  const scheduled = parse(offsetPrompt(native, "queue:in"), "queue:in")
  assert.ok("control" in scheduled && scheduled.control === "queue:in")
  assert.deepEqual(scheduled.prompt.files?.[0]?.mention, { start: 4, end: 9, text: "@file" })
})

test("suffix queue markers remain literal prompt text", () => {
  for (const text of ["hello /q", "hello /queue"]) {
    const parsed = parse({ text })
    assert.ok("kind" in parsed)
    assert.equal(parsed.prompt.text, text)
    assert.equal(parsed.delivery, "normal")
  }
})

test("native command arguments keep nested slash commands and mention ranges", () => {
  const input = { text: "  /queue @build ", agents: [{ name: "build", mention: { start: 9, end: 15, text: "@build" } }] }
  const parsed = parse(input, "queue:front")
  assert.ok("kind" in parsed && parsed.kind === "command")
  assert.equal(parsed.command, "queue")
  assert.equal(parsed.prompt.text, "/queue @build")
  assert.equal(parsed.front, true)
  assert.deepEqual(parsed.prompt.agents?.[0]?.mention, { start: 7, end: 13, text: "@build" })
  assert.equal(input.agents[0]!.mention.start, 9)
})

test("native command arguments rebase mentions measured from the full input line", async () => {
  const f = fixture()
  try {
    await f.submit("/queue:stop"); await f.submit("/queue one"); await f.submit("/queue two")
    const text = "2 summarize @notes.txt "
    const prompt = { text, files: [{ uri: "file:///notes.txt", name: "notes.txt", mention: { start: 24, end: 34, text: "@notes.txt" } }] }
    // Full line -> handler text removes "/queue:edit " (12 chars): mention 12-22.
    const rebased = offsetPrompt(prompt, "queue:edit")
    assert.deepEqual(rebased.files?.[0]?.mention, { start: 12, end: 22, text: "@notes.txt" })
    // Handler text -> entry replacement removes "2 ": mention 10-20.
    await f.engine.submit(f.input(text, A, { prompt: rebased }), "queue:edit")
    const saved = await f.engine.snapshot("one")
    assert.equal(saved.items[1]?.prompt.text, "summarize @notes.txt")
    assert.deepEqual(saved.items[1]?.prompt.files, [{ uri: "file:///notes.txt", name: "notes.txt", mention: { start: 10, end: 20, text: "@notes.txt" } }])
  } finally { await f.engine.dispose() }
})

test("native list feedback follows parsed commands and treats attachment-only input as entries", async () => {
  const f = fixture()
  try {
    await f.submit("/queue:stop")
    for (const name of ["queue", "q", "queue:front", "queue:now", "queue:list"] as const)
      assert.equal((await f.engine.submit(f.input(""), name)).list, true)
    for (const attachments of [{ files: [{ uri: "file:///image.png" }] }, { agents: [{ name: "build" }] }, { skills: [{ id: "review" }] }]) {
      const result = await f.engine.submit(f.input("", A, { prompt: { text: "", ...attachments } }), "queue")
      assert.equal(result.list, false)
      assert.equal(result.queuedID, result.snapshot.items.at(-1)?.id)
    }
    assert.equal((await f.engine.snapshot("one")).items.length, 3)
    assert.equal(f.sent.length, 0)
  } finally { await f.engine.dispose() }
})

test("composer summaries bound the next preview and expose only a pending idle selection", async () => {
  const f = fixture()
  try {
    await f.submit("/queue:stop")
    await f.submit("/queue:in 2h later")
    const { queuedID } = await f.engine.submit(f.input("1h first\nscheduled", B), "queue:in")
    assert.deepEqual(await f.engine.summary("one", queuedID), {
      waiting: 0, scheduled: 2, stopped: true, gate: "interrupted", text: "first scheduled", idleSelection: B,
    })
    await f.submit("/queue", A, { prompt: { text: "/queue", files: [{ uri: "data:text/plain," + "x".repeat(100_000) }] } })
    assert.deepEqual(await f.engine.summary("one"), {
      waiting: 1, scheduled: 2, stopped: true, gate: "interrupted", text: "[attachments]",
    })
    await f.submit("/queue:front " + "y".repeat(10_000))
    assert.equal((await f.engine.summary("one")).text, "y".repeat(511) + "…")
    await f.engine.observe("one", "started")
    assert.equal((await f.engine.summary("one", queuedID)).idleSelection, undefined)
    await f.submit("/queue:clear")
    await f.engine.observe("one", "succeeded")
    assert.equal((await f.engine.summary("one", queuedID)).idleSelection, undefined)
  } finally { await f.engine.dispose() }
})

test("private FIFO advances once per successful completed execution", async () => {
  const f = fixture()
  await f.engine.observe("one", "started")
  await f.submit("/queue first"); await f.submit("/queue second", B)
  await f.engine.settled()
  assert.equal(f.sent.length, 0)
  assert.equal(f.disk().sessions.one!.items.length, 2)
  f.engine.completed("one", "stop"); await f.engine.observe("one", "succeeded"); await f.engine.settled()
  assert.deepEqual(f.sent.map(({ item }) => item.prompt.text), ["first"])
  assert.equal((await f.engine.snapshot("one")).items.length, 1)
  f.engine.completed("one", "stop"); await f.engine.observe("one", "succeeded"); await f.engine.settled()
  assert.equal(f.sent[1]!.item.selection?.agent, "plan")
  assert.deepEqual(f.sessions.get("one")!.selection, B)
  await f.engine.dispose()
})

test("interruptions, rejected questions and failures hold queued entries until a new run or explicit start", async () => {
  for (const event of ["interrupted", "rejected", "failed"] as const) {
    const f = fixture()
    await f.engine.observe("one", "started"); await f.submit("/queue waiting")
    await f.engine.observe("one", event)
    f.engine.completed("one", "stop"); await f.engine.observe("one", "succeeded"); await f.engine.settled()
    assert.equal(f.sent.length, 0)
    await f.engine.observe("one", "started"); f.engine.completed("one", "stop"); await f.engine.observe("one", "succeeded"); await f.engine.settled()
    assert.equal(f.sent.length, 1)
    await f.engine.dispose()
  }
})

test("restored running queues ignore initial idle and require new successful work", async () => {
  const original = fixture()
  await original.submit("/queue:stop"); await original.submit("/queue persisted")
  const disk = original.disk(); disk.sessions.one!.stopped = false
  await original.engine.dispose()
  const f = fixture(disk)
  assert.equal((await f.engine.snapshot("one")).gate, "waiting")
  await f.engine.settled(); assert.equal(f.sent.length, 0)
  await f.engine.observe("one", "started"); f.engine.completed("one", "stop"); await f.engine.observe("one", "succeeded"); await f.engine.settled()
  assert.equal(f.sent.length, 1)
  await f.engine.dispose()
})

test("busy now with the same selection steers without interrupting", async () => {
  const f = fixture()
  await f.engine.observe("one", "started")
  await f.submit("/queue:now steer")
  await f.engine.settled()
  assert.equal(f.sent.length, 1)
  assert.deepEqual(f.actions, [])
  await f.engine.dispose()
})

test("different live selection waits at a checkpoint, interrupts, settles, switches and resumes in order", async () => {
  const f = fixture()
  await f.engine.observe("one", "started")
  await f.submit("/queue:now changed", B)
  await f.wait((snapshot) => snapshot.handoff)
  assert.equal(f.sent.length, 0)
  assert.deepEqual(f.sessions.get("one")!.selection, A)
  await f.engine.checkpoint("one", A)
  await f.engine.settled()
  assert.deepEqual(f.actions, ["interrupt", "wait", "select"])
  assert.equal(f.sent.length, 1)
  assert.deepEqual(f.sent[0]!.item.selection, B)
  assert.equal((await f.engine.snapshot("one")).gate, "waiting")
  await f.engine.dispose()
})

test("completion before the requested checkpoint hands off without an unnecessary interrupt", async () => {
  const f = fixture()
  await f.engine.observe("one", "started")
  await f.submit("/queue:now changed", B)
  await f.wait((snapshot) => snapshot.handoff)
  f.engine.completed("one", "stop"); await f.engine.observe("one", "succeeded"); await f.engine.settled()
  assert.deepEqual(f.actions, ["select"])
  assert.equal(f.sent.length, 1)
  await f.engine.dispose()
})

test("manual abort during a pending checkpoint cancels the handoff and preserves the entry", async () => {
  const f = fixture()
  await f.engine.observe("one", "started")
  await f.submit("/queue:now changed", B)
  await f.wait((snapshot) => snapshot.handoff)
  await f.engine.observe("one", "interrupted"); await f.engine.settled()
  assert.equal(f.sent.length, 0)
  assert.equal((await f.engine.snapshot("one")).items.length, 1)
  assert.deepEqual(f.sessions.get("one")!.selection, A)
  await f.engine.dispose()
})

test("stop cancels a pending handoff without cancelling already running work", async () => {
  const f = fixture()
  await f.engine.observe("one", "started")
  await f.submit("/queue:now changed", B)
  await f.wait((snapshot) => snapshot.handoff)
  await f.submit("/queue:stop"); await f.engine.settled()
  assert.equal(f.sent.length, 0)
  assert.equal((await f.engine.snapshot("one")).stopped, true)
  assert.deepEqual(f.actions, [])
  await f.engine.dispose()
})

test("flush batches matching selections, waits between models, and stops at a carry", async () => {
  const f = fixture()
  await f.submit("/queue:stop")
  await f.submit("/queue first"); await f.submit("/queue second"); await f.submit("/queue third", B)
  await f.submit("/queue:carry"); await f.submit("/queue fourth")
  await f.submit("/queue:flush"); await f.engine.settled()
  assert.deepEqual(f.sent.map(({ item }) => item.prompt.text), ["first", "second"])
  f.engine.completed("one", "stop"); await f.engine.observe("one", "succeeded"); await f.engine.settled()
  assert.equal(f.sent[2]!.item.prompt.text, "third")
  f.engine.completed("one", "stop"); await f.engine.observe("one", "succeeded"); await f.engine.settled()
  assert.equal(f.sessions.size, 1)
  assert.equal((await f.engine.snapshot("one")).stopped, true)
  await f.submit("/queue:start"); await f.engine.settled()
  assert.equal(f.sessions.size, 2)
  assert.equal(f.sent[3]!.sessionID, "new-1")
  await f.engine.dispose()
})

test("carry transfers pending entries, settings, attachments and the current directory atomically", async () => {
  const f = fixture()
  await f.submit("/queue:stop")
  await f.submit("/queue:carry")
  await f.submit("/queue attached", B, { prompt: { text: "/queue attached", files: [{ uri: "file:///image.png" }] } })
  f.sessions.get("one")!.directory = "/moved"
  await f.submit("/queue:start"); await f.engine.settled()
  assert.equal(f.sessions.get("new-1")!.directory, "/moved")
  assert.deepEqual(f.sent[0]!.item.prompt.files, [{ uri: "file:///image.png" }])
  assert.equal((await f.engine.snapshot("one")).items.length, 0)
  assert.ok(f.notices.some((notice) => notice.kind === "carry" && notice.destination === "new-1"))
  await f.engine.dispose()
})

test("a migrated carry uses its source session selection and preserves following entries", async () => {
  const restored: Store = { version: 2, migratedV1: { legacy: "digest" }, sessions: { one: { stopped: true, receipts: {}, items: [
    { id: "msg_legacy_carry", kind: "carry", prompt: { text: "/queue:carry" } },
    { id: "msg_legacy_prompt", kind: "prompt", selection: B, prompt: { text: "following", files: [{ uri: "file:///image.png" }] } },
  ] } } }
  const f = fixture(restored)
  try {
    await f.submit("/queue:start")
    await f.engine.settled()
    assert.deepEqual(f.sessions.get("new-1")?.selection, B)
    assert.deepEqual(f.sent[0]?.item, restored.sessions.one!.items[1])
    assert.deepEqual(f.disk().migratedV1, { legacy: "digest" })
    assert.ok(f.notices.some(notice => notice.kind === "carry" && notice.destination === "new-1"))
  } finally { await f.engine.dispose() }
})

test("a migrated carry without a source selection remains queued with an explicit error", async () => {
  const carry: Entry = { id: "msg_legacy_carry", kind: "carry", prompt: { text: "/queue:carry" } }
  const f = fixture({ version: 2, sessions: { one: { stopped: true, receipts: {}, items: [carry] } } })
  delete f.sessions.get("one")!.selection
  try {
    await f.submit("/queue:start")
    await f.engine.settled()
    const snapshot = await f.engine.snapshot("one")
    assert.deepEqual(snapshot.items, [carry])
    assert.match(snapshot.error!, /needs a model and agent selected/)
    assert.equal(f.sessions.size, 1)
    assert.equal(f.errors.length, 1)
  } finally { await f.engine.dispose() }
})

test("apply_model keeps agents and carry boundaries and clears unspecified variants", async () => {
  const f = fixture()
  await f.submit("/queue:stop"); await f.submit("/queue one", A); await f.submit("/queue:carry"); await f.submit("/queue two", B)
  const model = { providerID: "replacement", id: "new" }
  await f.submit("/queue:apply_model", { agent: "other", model })
  const { items, stopped } = await f.engine.snapshot("one")
  assert.equal(stopped, true)
  assert.deepEqual(items.filter((item) => item.kind !== "carry").map((item) => item.selection), [{ agent: "build", model }, { agent: "plan", model }])
  await f.engine.dispose()
})

test("front insertion and selective clear validate all indices before mutating", async () => {
  const f = fixture()
  await f.submit("/queue:stop"); await f.submit("/queue one"); await f.submit("/queue two"); await f.submit("/queue:front zero")
  await assert.rejects(f.submit("/queue:clear 1 9"), /out of range/)
  assert.equal((await f.engine.snapshot("one")).items.length, 3)
  await f.submit("/queue:clear 2")
  assert.deepEqual((await f.engine.snapshot("one")).items.map((item) => item.prompt.text), ["zero", "two"])
  await f.engine.dispose()
})

test("scheduled entries stay out of the queue until due and then append in due order", async () => {
  const f = fixture()
  try {
    await f.submit("/queue:stop")
    await f.submit("/queue waiting")
    await f.submit("/queue:in 2h second")
    await f.submit("/queue:in 1h first")
    let snapshot = await f.engine.snapshot("one")
    assert.deepEqual(snapshot.items.map((item) => item.prompt.text), ["waiting"])
    assert.deepEqual(snapshot.scheduled.map((item) => [item.prompt.text, item.dueAt]), [["second", 7_200_000], ["first", 3_600_000]])
    f.clock.advance(3_599_999); await f.engine.settled()
    assert.equal((await f.engine.snapshot("one")).items.length, 1)
    f.clock.advance(3_600_001); await f.engine.settled()
    snapshot = await f.engine.snapshot("one")
    assert.deepEqual(snapshot.items.map((item) => item.prompt.text), ["waiting", "first", "second"])
    assert.equal(snapshot.scheduled.length, 0)
    assert.equal("dueAt" in snapshot.items[1]!, false)
    assert.equal(f.sent.length, 0)
    await f.submit("/queue:start"); await f.engine.settled()
    assert.deepEqual(f.sent.map(({ item }) => item.prompt.text), ["waiting"])
  } finally { await f.engine.dispose() }
  assert.equal(f.clock.pending(), 0)
})

test("overdue schedules promote on restore, and queue:at targets the next local time", async () => {
  const start = new Date(2026, 0, 1, 14, 0, 0).getTime()
  const clock = fakeClock(start)
  const f = fixture({ version: 2, sessions: { one: { stopped: true, receipts: {}, items: [], scheduled: [
    { id: "msg_due", kind: "prompt", selection: A, prompt: { text: "due" }, dueAt: start - 1_000 },
    { id: "msg_future", kind: "prompt", selection: A, prompt: { text: "future" }, dueAt: start + 60_000 },
  ] } } }, clock)
  try {
    clock.advance(0); await f.engine.settled()
    let snapshot = await f.engine.snapshot("one")
    assert.deepEqual(snapshot.items.map((item) => item.prompt.text), ["due"])
    assert.deepEqual(snapshot.scheduled.map((item) => item.prompt.text), ["future"])
    await f.submit("/queue:at 13:00 early")
    await f.submit("/queue:at 3:30PM later")
    snapshot = await f.engine.snapshot("one")
    const [early, later] = snapshot.scheduled.slice(-2)
    assert.equal(new Date(early!.dueAt).getDate(), 2)
    assert.equal(new Date(early!.dueAt).getHours(), 13)
    assert.equal(new Date(later!.dueAt).getDate(), 1)
    assert.equal(new Date(later!.dueAt).getHours(), 15)
    assert.equal(new Date(later!.dueAt).getMinutes(), 30)
    const input = f.input("/queue:in 1h once")
    await f.engine.submit(input)
    await f.engine.submit(input)
    assert.equal((await f.engine.snapshot("one")).scheduled.filter((item) => item.prompt.text === "once").length, 1)
    await assert.rejects(f.engine.submit({ ...input, prompt: { text: "/queue:in 2h changed" } }), /reused with different input/)
    await assert.rejects(f.submit("/queue:in 5m /queue:stop"), /cannot be queue commands/)
  } finally { await f.engine.dispose() }
})

test("queue:at uses the next actual occurrence across daylight-saving changes", async () => {
  const previousTZ = process.env.TZ
  process.env.TZ = "America/New_York"
  try {
    for (const [now, time, due] of [
      ["2026-11-01T01:45:00-04:00", "01:30", "2026-11-01T01:30:00-05:00"],
      ["2026-03-08T01:00:00-05:00", "02:30", "2026-03-09T02:30:00-04:00"],
    ] as const) {
      const f = fixture(undefined, fakeClock(Date.parse(now)))
      try {
        const snapshot = await f.submit(`/queue:at ${time} scheduled`)
        assert.equal(snapshot.scheduled[0]?.dueAt, Date.parse(due))
      } finally { await f.engine.dispose() }
    }
  } finally {
    if (previousTZ === undefined) delete process.env.TZ
    else process.env.TZ = previousTZ
  }
})

test("a failed promotion retries without suspending replay", async () => {
  const f = fixture()
  try {
    await f.submit("/queue:in 1s scheduled")
    const persist = f.host.persist
    f.host.persist = async () => { throw new Error("disk unavailable") }
    f.clock.advance(1_000)
    await f.engine.settled()
    const snapshot = await f.engine.snapshot("one")
    assert.equal(snapshot.gate, "waiting")
    assert.equal(snapshot.scheduled.length, 1)
    assert.equal(f.sent.length, 0)
    assert.equal(f.errors.length, 1)

    f.host.persist = persist
    f.clock.advance(5_000)
    await f.engine.settled()
    assert.deepEqual(f.sent.map(({ item }) => item.prompt.text), ["scheduled"])
  } finally { await f.engine.dispose() }
})

test("a due entry releases while the session is idle after a restart", async () => {
  const clock = fakeClock(1_000)
  const f = fixture({ version: 2, sessions: { one: { stopped: false, receipts: {}, items: [], scheduled: [
    { id: "msg_due", kind: "prompt", selection: A, prompt: { text: "due" }, dueAt: 1_000 },
  ] } } }, clock)
  try {
    clock.advance(0); await f.engine.settled()
    assert.deepEqual(f.sent.map(({ item }) => item.prompt.text), ["due"])
  } finally { await f.engine.dispose() }
})

test("clear and apply_model include scheduled entries", async () => {
  const f = fixture()
  try {
    await f.submit("/queue:stop")
    await f.submit("/queue waiting")
    await f.submit("/queue:in 1h scheduled", B)
    await f.submit("/queue:apply_model", { agent: "other", model: { providerID: "replacement", id: "new" } })
    let snapshot = await f.engine.snapshot("one")
    assert.equal(snapshot.scheduled[0]!.selection.model.id, "new")
    assert.equal(f.clock.pending(), 1)
    await assert.rejects(f.submit("/queue:clear 3"), /out of range/)
    await f.submit("/queue:clear 2")
    snapshot = await f.engine.snapshot("one")
    assert.equal(snapshot.items.length, 1)
    assert.equal(snapshot.scheduled.length, 0)
    assert.equal(f.clock.pending(), 0)
  } finally { await f.engine.dispose() }
})

test("only numbered edits target scheduled entries and preserve their due time", async () => {
  const f = fixture()
  try {
    await f.submit("/queue:stop")
    await f.submit("/queue waiting")
    await f.submit("/queue:in 1h original")
    await f.submit("/queue:edit updated waiting")
    assert.equal((await f.engine.snapshot("one")).scheduled[0]?.prompt.text, "original")
    await assert.rejects(f.submit("/queue:edit 2 /queue:carry"), /cannot be scheduled/)
    await f.submit("/queue:edit 2 corrected")
    const snapshot = await f.engine.snapshot("one")
    assert.deepEqual(snapshot.items.map((item) => item.prompt.text), ["updated waiting"])
    assert.equal(snapshot.scheduled[0]!.prompt.text, "corrected")
    assert.equal(snapshot.scheduled[0]!.dueAt, 3_600_000)
  } finally { await f.engine.dispose() }
})

test("queue:after starts counting after earlier work finishes and holds later entries", async () => {
  const f = fixture()
  try {
    await f.submit("/queue first")
    await f.engine.settled()
    const input = f.input("/queue:after 30m delayed")
    await f.engine.submit(input)
    await f.submit("/queue last")
    await f.submit("/queue:flush")
    await f.engine.settled()
    f.clock.advance(45 * 60_000)
    assert.deepEqual(f.sent.map(({ item }) => item.prompt.text), ["first"])
    assert.equal(f.clock.pending(), 0)

    f.engine.completed("one", "stop")
    await f.engine.observe("one", "succeeded")
    await f.engine.settled()
    const delayed = (await f.engine.snapshot("one")).items[0]
    assert.deepEqual(delayed?.kind === "prompt" && delayed.after, { delay: 1_800_000, dueAt: 4_500_000 })
    await f.engine.submit(input)
    await f.submit("/queue:edit 1 edited")
    f.clock.advance(1_799_999)
    await f.engine.settled()
    assert.equal(f.sent.length, 1)
    f.clock.advance(1)
    await f.engine.settled()
    assert.deepEqual(f.sent.map(({ item }) => item.prompt.text), ["first", "edited"])
    assert.deepEqual((await f.engine.snapshot("one")).items.map((item) => item.prompt.text), ["last"])
  } finally { await f.engine.dispose() }
})

test("a scheduled save failure cannot swallow a queue:after wakeup", async () => {
  const f = fixture()
  try {
    await f.submit("/queue:in 5ms scheduled")
    await f.submit("/queue:after 10ms delayed")
    await f.engine.settled()

    const persist = f.host.persist
    const saving = deferred()
    const fail = deferred()
    f.host.persist = async (store) => {
      f.host.persist = persist
      saving.resolve()
      await fail.promise
      throw new Error("Promotion save failed")
    }
    f.clock.advance(5)
    await saving.promise
    f.clock.advance(5)
    fail.resolve()

    await f.wait((snapshot) => snapshot.sending.length > 0)
    await f.engine.settled()
    assert.deepEqual(f.sent.map(({ item }) => item.prompt.text), ["delayed"])
    assert.equal((await f.engine.snapshot("one")).scheduled.length, 1)
  } finally { await f.engine.dispose() }
})

test("a started queue:after countdown survives restart and honors pause", async () => {
  const f = fixture()
  await f.submit("/queue:after 10m delayed")
  await f.engine.settled()
  await f.submit("/queue:stop")
  await f.engine.dispose()

  const clock = fakeClock(600_001)
  const restored = fixture(f.disk(), clock)
  try {
    clock.advance(0)
    await restored.engine.settled()
    assert.equal(restored.sent.length, 0)
    await restored.submit("/queue:start")
    await restored.engine.settled()
    assert.deepEqual(restored.sent.map(({ item }) => item.prompt.text), ["delayed"])
  } finally { await restored.engine.dispose() }
})

test("a carry boundary moves the schedule to the destination", async () => {
  const f = fixture()
  try {
    await f.submit("/queue:stop")
    await f.submit("/queue:in 1h moved")
    await f.submit("/queue:carry")
    await f.submit("/queue:start"); await f.engine.settled()
    assert.equal((await f.engine.snapshot("one")).scheduled.length, 0)
    const destination = "new-1"
    assert.deepEqual((await f.engine.snapshot(destination)).scheduled.map((item) => item.prompt.text), ["moved"])
    assert.equal(f.clock.pending(), 1)
    f.clock.advance(3_600_000); await f.engine.settled()
    assert.deepEqual(f.sent.map(({ sessionID, item }) => [sessionID, item.prompt.text]), [[destination, "moved"]])
  } finally { await f.engine.dispose() }
})

test("editing replaces text in place and keeps the entry's selection, files and position", async () => {
  const f = fixture()
  const files = [{ uri: "file:///image.png", name: "image.png", mention: { start: 7, end: 10, text: "two" } }]
  try {
    await f.submit("/queue:stop"); await f.submit("/queue one"); await f.submit("/queue two", B, { prompt: { text: "/queue two", files } })
    const before = (await f.engine.snapshot("one")).items
    await f.submit("/queue:edit last corrected")
    const after = (await f.engine.snapshot("one")).items
    assert.deepEqual(after.map((item) => item.prompt.text), ["one", "corrected"])
    assert.deepEqual(after.map((item) => item.id), before.map((item) => item.id))
    assert.deepEqual(after[1]!.selection, B)
    // Mention offsets describe the old text and are dropped with the edit.
    assert.deepEqual(after[1]!.prompt.files, [{ uri: "file:///image.png", name: "image.png" }])
    assert.equal(f.sent.length, 0)
    await f.submit("/queue:edit tail")
    assert.deepEqual((await f.engine.snapshot("one")).items.map((item) => item.prompt.text), ["one", "tail"])
    assert.equal(f.sent.length, 0)
  } finally { await f.engine.dispose() }
})

test("editing into a shell or compaction entry drops attachments, while commands keep them", async () => {
  const f = fixture()
  const image = (name: string, text: string) => [{ uri: `file:///${name}.png`, name: `${name}.png`, mention: { start: 7, end: 7 + text.length, text } }]
  try {
    await f.submit("/queue:stop")
    await f.submit("/queue one", A, { prompt: { text: "/queue one", files: image("first", "one") } })
    await f.submit("/queue two", A, { prompt: { text: "/queue two", files: image("second", "two") } })
    await f.submit("/queue:edit 1 /review diff")
    let items = (await f.engine.snapshot("one")).items
    assert.equal(items[0]!.kind, "command")
    assert.deepEqual(items[0]!.prompt.files, [{ uri: "file:///first.png", name: "first.png" }])
    await f.submit("/queue:edit 1 !pwd")
    items = (await f.engine.snapshot("one")).items
    assert.equal(items[0]!.kind, "shell")
    assert.equal(items[0]!.prompt.files, undefined)
    await f.submit("/queue:edit 2 /compact")
    items = (await f.engine.snapshot("one")).items
    assert.equal(items[1]!.kind, "compact")
    assert.equal(items[1]!.prompt.files, undefined)
  } finally { await f.engine.dispose() }
})

test("editing with new attachments replaces inherited files and keeps their mentions", async () => {
  const f = fixture()
  try {
    await f.submit("/queue:stop")
    await f.submit("/queue one", A, { prompt: { text: "/queue one", files: [{ uri: "file:///old.png", name: "old.png", mention: { start: 7, end: 10, text: "one" } }] } })
    const text = "/queue:edit 1 use @new"
    await f.submit(text, A, { prompt: { text, files: [{ uri: "file:///new.png", name: "new.png", mention: { start: text.indexOf("@new"), end: text.length, text: "@new" } }] } })
    const item = (await f.engine.snapshot("one")).items[0]!
    assert.equal(item.prompt.text, "use @new")
    assert.deepEqual(item.prompt.files, [{
      uri: "file:///new.png",
      name: "new.png",
      mention: { start: text.indexOf("@new") - text.indexOf("use"), end: "use @new".length, text: "@new" },
    }])
    await assert.rejects(f.submit("/queue:edit 1 !pwd", A, { prompt: { text: "/queue:edit 1 !pwd", files: [{ uri: "file:///new.png" }] } }), /cannot have attachments/)
    assert.equal((await f.engine.snapshot("one")).items[0]!.prompt.text, "use @new")
  } finally { await f.engine.dispose() }
})

test("editing re-parses entry kinds and refuses queue controls, boundaries and out-of-range targets", async () => {
  const f = fixture()
  try {
    await f.submit("/queue:stop"); await f.submit("/queue one")
    await f.submit("/queue:edit first !pwd")
    let items = (await f.engine.snapshot("one")).items
    assert.equal(items[0]!.kind, "shell")
    assert.equal(items[0]!.kind === "shell" ? items[0]!.command : undefined, "pwd")
    await f.submit("/queue:edit 1 /review diff")
    items = (await f.engine.snapshot("one")).items
    assert.equal(items[0]!.kind, "command")
    assert.equal(items[0]!.kind === "command" ? items[0]!.command : undefined, "review")
    await assert.rejects(f.submit("/queue:edit 1 /queue:start"), /cannot create a queue command/)
    await assert.rejects(f.submit("/queue:edit 2 nope"), /out of range/)
    await assert.rejects(f.submit("/queue:edit"), /replacement text/)
    assert.equal((await f.engine.snapshot("one")).items.length, 1)
    await f.submit("/queue:clear"); await f.submit("/queue:carry")
    await assert.rejects(f.submit("/queue:edit first nope"), /Fresh-session boundaries/)
  } finally { await f.engine.dispose() }
})

test("editing numbers skip the entry currently being sent", async () => {
  const f = fixture(), started = deferred(), release = deferred()
  f.host.send = async (_sessionID, item) => { f.sent.push({ sessionID: "one", item }); started.resolve(); await release.promise }
  try {
    await f.submit("/queue active"); await started.promise
    await f.submit("/queue waiting")
    await f.submit("/queue:edit 1 corrected")
    assert.deepEqual((await f.engine.snapshot("one")).items.map((item) => item.prompt.text), ["active", "corrected"])
    await assert.rejects(f.submit("/queue:edit 2 nope"), /out of range/)
    release.resolve(); await f.engine.settled()
  } finally { release.resolve(); await f.engine.dispose() }
})

test("a failed edit persists nothing and keeps the original text", async () => {
  const f = fixture()
  try {
    await f.submit("/queue:stop"); await f.submit("/queue original")
    f.host.persist = async () => { throw new Error("disk full") }
    await assert.rejects(f.submit("/queue:edit first changed"), /disk full/)
    assert.deepEqual((await f.engine.snapshot("one")).items.map((item) => item.prompt.text), ["original"])
  } finally { await f.engine.dispose() }
})

test("disk failures preserve memory and no unpersisted entry is sent", async () => {
  const f = fixture()
  f.host.persist = async () => { throw new Error("disk full") }
  await assert.rejects(f.submit("/queue entry"), /disk full/)
  await f.engine.settled()
  assert.equal(f.sent.length, 0)
  assert.equal((await f.engine.snapshot("one")).items.length, 0)
  await f.engine.dispose()
})

test("crash during admission retains the entry, with a stable message ID for retries", async () => {
  const f = fixture()
  const admission = deferred(), started = deferred()
  f.host.send = async (_sessionID, item) => { f.sent.push({ sessionID: "one", item }); started.resolve(); await admission.promise }
  await f.submit("/queue entry")
  await started.promise
  assert.equal(f.disk().sessions.one!.items.length, 1)
  const restored = structuredClone(f.disk())
  admission.resolve(); await f.engine.settled(); await f.engine.dispose()
  const next = fixture(restored)
  await next.submit("/queue:start"); await next.engine.settled()
  assert.equal(next.sent[0]!.item.id, f.sent[0]!.item.id)
  await next.engine.dispose()
})

test("request IDs make retried admissions idempotent, including after delivery", async () => {
  const f = fixture(), request = f.input("/queue entry")
  await f.engine.submit(request); await f.engine.settled()
  await f.engine.submit(request); await f.engine.settled()
  assert.equal(f.sent.length, 1)
  await assert.rejects(f.engine.submit({ ...request, prompt: { text: "different" } }), /reused/)
  await f.engine.dispose()
})

test("deleting a session during lookup cannot resurrect its queue", async () => {
  const f = fixture(), lookup = deferred<Session>(), called = deferred()
  f.host.get = async () => { called.resolve(); return lookup.promise }
  const pending = f.submit("/queue entry")
  await called.promise; await f.engine.observe("one", "deleted")
  lookup.resolve({ id: "one", directory: "/project", selection: A })
  await assert.rejects(pending, /deleted/)
  assert.equal(f.disk().sessions.one, undefined)
  await f.engine.dispose()
})

test("only commands that submit a prompt wait for an execution", async () => {
  const f = fixture(), send = f.host.send
  f.host.send = async (id, item, signal) => {
    if (item.kind === "command" && item.command === "review") f.engine.prompted(id)
    await send(id, item, signal)
  }
  try {
    await f.submit("/queue:stop")
    await f.submit("/queue /queue:list")
    await f.submit("/queue /review")
    await f.submit("/queue following")
    await f.submit("/queue:start")
    await f.engine.settled()
    assert.deepEqual(f.sent.map(({ item }) => item.prompt.text), ["/queue:list", "/review"])
    assert.equal((await f.engine.snapshot("one")).busy, true)
    await f.engine.observe("one", "started")
    f.engine.completed("one", "stop")
    await f.engine.observe("one", "succeeded")
    await f.engine.settled()
    assert.equal(f.sent[2]?.item.prompt.text, "following")
  } finally { await f.engine.dispose() }
})

test("a command that finishes during dispatch does not reopen a completed execution", async () => {
  const f = fixture()
  f.host.send = async (id) => {
    f.engine.prompted(id)
    await f.engine.observe(id, "started")
    f.engine.completed(id, "stop")
    await f.engine.observe(id, "succeeded")
  }
  try {
    await f.submit("/queue /review")
    await f.engine.settled()
    const snapshot = await f.engine.snapshot("one")
    assert.equal(snapshot.busy, false)
    assert.equal(snapshot.gate, "ready")
  } finally { await f.engine.dispose() }
})

test("shells wait while busy and successful shells advance without starting a model turn", async () => {
  const f = fixture()
  await f.engine.observe("one", "started")
  await f.submit("/queue:now !pwd"); await f.submit("/queue next")
  await f.engine.settled(); assert.equal(f.sent.length, 0)
  f.engine.completed("one", "stop"); await f.engine.observe("one", "succeeded"); await f.engine.settled()
  assert.deepEqual(f.sent.map(({ item }) => item.kind), ["shell", "prompt"])
  await f.engine.dispose()
})

test("queue controls protect the active entry while editing numbered waiting entries", async () => {
  const f = fixture(), entered = deferred(), held = deferred()
  f.host.send = async (sessionID, item) => { f.sent.push({ sessionID, item }); entered.resolve(); await held.promise }
  try {
    await f.submit("/queue active"); await entered.promise
    await f.submit("/queue second"); await f.submit("/queue third")
    await f.submit("/queue:apply_model", B); await f.submit("/queue:clear 1")
    const snapshot = await f.engine.snapshot("one")
    assert.deepEqual(snapshot.sending, [snapshot.items[0]!.id])
    assert.deepEqual(snapshot.items.map((item) => [item.prompt.text, item.selection?.model.id]), [["active", "a"], ["third", "b"]])
    held.resolve(); await f.engine.settled()
    assert.equal(f.sent.length, 1)
    f.engine.completed("one", "stop"); await f.engine.observe("one", "succeeded"); await f.engine.settled()
    assert.equal(f.sent[1]!.item.prompt.text, "third")
  } finally { held.resolve(); await f.engine.dispose() }
})

test("pausing during a shell lets it finish while keeping subsequent input paused", async () => {
  const f = fixture(), entered = deferred<AbortSignal>(), held = deferred()
  f.host.send = async (sessionID, item, signal) => {
    f.sent.push({ sessionID, item })
    if (item.kind === "shell") { entered.resolve(signal); await held.promise }
  }
  try {
    await f.submit("/queue !pwd")
    const signal = await entered.promise
    await f.submit("/queue following"); await f.submit("/queue:stop")
    assert.equal(signal.aborted, false)
    held.resolve(); await f.engine.settled()
    assert.equal(f.sent.length, 1)
    const snapshot = await f.engine.snapshot("one")
    assert.equal(snapshot.stopped, true)
    assert.deepEqual(snapshot.items.map((item) => item.prompt.text), ["following"])
    await f.submit("/queue:start"); await f.engine.settled()
    assert.equal(f.sent[1]!.item.prompt.text, "following")
  } finally { held.resolve(); await f.engine.dispose() }
})

test("idle success without a completed final response does not advance the queue", async () => {
  for (const finish of [undefined, "tool-calls", "length", "error", "unknown", "content-filter"]) {
    const f = fixture()
    await f.engine.observe("one", "started")
    await f.submit("/queue waiting")
    if (finish) f.engine.completed("one", finish)
    await f.engine.observe("one", "succeeded"); await f.engine.settled()
    assert.equal(f.sent.length, 0, String(finish))
    assert.equal((await f.engine.snapshot("one")).gate, "waiting")
    await f.engine.dispose()
  }
})

test("mention ranges follow prefix removal and trimming without consuming suffixes", () => {
  const prefix = parse({ text: "  /queue:front /queue @build", agents: [{ name: "build", mention: { start: 22, end: 28, text: "@build" } }] })
  assert.ok("prompt" in prefix)
  assert.equal(prefix.prompt.text, "/queue @build")
  assert.deepEqual(prefix.prompt.agents?.[0]?.mention, { start: 7, end: 13, text: "@build" })
  const suffix = parse({ text: "  hello @build /queue ", agents: [{ name: "build", mention: { start: 8, end: 14, text: "@build" } }] })
  assert.ok("prompt" in suffix)
  assert.equal(suffix.prompt.text, "hello @build /queue")
  assert.equal(suffix.prompt.agents?.[0]?.mention?.start, 6)
})

test("late completion metadata belongs to its execution and ignores older steps", async () => {
  const f = fixture()
  await f.engine.observe("one", "started", 1)
  await f.submit("/queue next")
  f.engine.completed("one", "tool-calls", 2)
  await f.engine.observe("one", "succeeded", 5); await f.engine.settled()
  assert.equal(f.sent.length, 0)
  f.engine.completed("one", "stop", 4); await f.engine.settled()
  assert.equal(f.sent.length, 1)
  await f.engine.observe("one", "started", 6)
  f.engine.completed("one", "stop", 4)
  await f.engine.observe("one", "succeeded", 8)
  assert.equal((await f.engine.snapshot("one")).gate, "waiting")
  await f.engine.dispose()
})

test("disposing while native idle is pending cancels the worker", async () => {
  const f = fixture(), entered = Promise.withResolvers<void>(), held = Promise.withResolvers<void>()
  f.host.wait = async () => { entered.resolve(); await held.promise }
  await f.submit("/queue next"); await entered.promise
  await f.engine.dispose()
  assert.equal(f.sent.length, 0)
  held.resolve()
})

test("asynchronous session lookups cannot reorder consecutive inputs", async () => {
  const f = fixture(), entered = Promise.withResolvers<void>(), held = Promise.withResolvers<void>()
  await f.engine.observe("one", "started")
  const get = f.host.get; let calls = 0
  f.host.get = async (id) => { if (++calls === 1) { entered.resolve(); await held.promise } return get(id) }
  const first = f.submit("/queue first"), second = f.submit("/queue second")
  await entered.promise; assert.equal(calls, 1)
  held.resolve(); await Promise.all([first, second])
  assert.deepEqual((await f.engine.snapshot("one")).items.map((item) => item.prompt.text), ["first", "second"])
  await f.engine.dispose()
})

for (const command of ["stop", "abort"]) test(`${command} during carry persistence rolls the transfer back before deleting its destination`, async () => {
  const f = fixture(), entered = deferred(), held = deferred()
  await f.submit("/queue:stop"); await f.submit("/queue:carry"); await f.submit("/queue following")
  const persist = f.host.persist
  f.host.persist = async (store) => { if (store.sessions["new-1"]) { entered.resolve(); await held.promise } await persist(store) }
  const start = f.submit("/queue:start"); await entered.promise
  const stop = f.submit(`/queue:${command}`); held.resolve()
  await Promise.all([start, stop]); await f.engine.settled()
  assert.equal(f.sessions.size, 1)
  assert.deepEqual((await f.engine.snapshot("one")).items.map((item) => item.kind), ["carry", "prompt"])
  assert.equal(f.disk().sessions.one!.stopped, true)
  assert.ok(!f.disk().sessions["new-1"])
  assert.ok(!f.notices.some((notice) => notice.kind === "carry"))
  await f.engine.dispose()
})

test("a failed carry cancellation rollback keeps the destination and its saved entries", async () => {
  const f = fixture(), entered = deferred(), held = deferred()
  await f.submit("/queue:stop"); await f.submit("/queue:carry"); await f.submit("/queue following")
  await f.submit("/queue:in 1s scheduled")
  const persist = f.host.persist; let transferred = false, failed = false
  f.host.persist = async (store) => {
    if (store.sessions["new-1"] && !transferred) { transferred = true; entered.resolve(); await held.promise }
    else if (transferred && !store.sessions["new-1"] && !failed) { failed = true; throw new Error("disk unavailable") }
    await persist(store)
  }
  const start = f.submit("/queue:start"); await entered.promise
  const stop = f.submit("/queue:stop"); held.resolve()
  await Promise.all([start, stop]); await f.engine.settled()
  assert.ok(f.sessions.has("new-1"))
  assert.equal(f.disk().sessions["new-1"]?.items[0]?.prompt.text, "following")
  assert.equal((await f.engine.snapshot("new-1")).gate, "interrupted")
  assert.ok(f.errors.some((error) => String(error).includes("destination new-1 retained")))
  f.clock.advance(1_000)
  await f.engine.settled()
  assert.deepEqual((await f.engine.snapshot("new-1")).items.map((item) => item.prompt.text), ["following", "scheduled"])
  await f.engine.dispose()
})

test("RPC submissions, controls and stale native selections leave the session alone", async () => {
  const f = fixture()
  try {
    await f.engine.observe("one", "started")
    await f.engine.checkpoint("one", A)
    const session = f.sessions.get("one")!
    session.selection = B
    await f.submit("/queue via RPC", B)
    await f.engine.submit(f.input("", B), "queue:apply_model")
    session.selection = { ...B, model: { ...B.model, variant: "default" } }
    await f.engine.submit(f.input("earlier choice", B), "q")
    assert.deepEqual(f.actions, [])
    assert.deepEqual((await f.engine.snapshot("one")).items.map((item) => item.selection), [B, B])
  } finally { await f.engine.dispose() }
})

test("native queue:now shells preserve the running model until the shell can run", async () => {
  const f = fixture()
  try {
    await f.engine.observe("one", "started")
    await f.engine.checkpoint("one", A)
    const session = f.sessions.get("one")!
    session.selection = B
    const { queuedID, snapshot } = await f.engine.submit(f.input("!pwd", B), "queue:now")
    assert.equal(queuedID, snapshot.items[0]?.id)
    assert.deepEqual(session.selection, A)
    assert.equal(f.sent.length, 0)
    f.engine.completed("one", "stop")
    await f.engine.observe("one", "succeeded")
    await f.engine.settled()
    assert.equal(f.sent[0]?.item.kind, "shell")
    assert.deepEqual(session.selection, B)
  } finally { await f.engine.dispose() }
})

test("native scheduling during a shell restores its selection without a model checkpoint", async () => {
  const f = fixture(), entered = deferred(), held = deferred()
  f.host.send = async () => { entered.resolve(); await held.promise }
  try {
    await f.submit("/queue !pwd")
    await entered.promise
    const session = f.sessions.get("one")!
    session.selection = B
    const { queuedID } = await f.engine.submit(f.input("1h later", B), "queue:in")
    assert.deepEqual(session.selection, A)
    const summary = await f.engine.summary("one", queuedID)
    assert.equal(summary.waiting, 0)
    assert.equal(summary.text, "later")
    assert.equal(summary.idleSelection, undefined)
    held.resolve(); await f.engine.settled()
    assert.deepEqual(session.selection, A)
    assert.deepEqual((await f.engine.snapshot("one")).scheduled[0]?.selection, B)
  } finally { held.resolve(); await f.engine.dispose() }
})

test("queueing a variant during a native handoff preserves both selections", async () => {
  const f = fixture()
  try {
    await f.engine.observe("one", "started")
    await f.engine.checkpoint("one", A)
    const session = f.sessions.get("one")!
    session.selection = B
    await f.engine.submit(f.input("now", B), "queue:now")
    await f.wait((snapshot) => snapshot.handoff)
    const later = { ...A, model: { ...A.model, variant: "high" } }
    session.selection = later
    await f.engine.submit(f.input("1h later", later), "queue:in")
    assert.deepEqual(session.selection, A)
    assert.deepEqual((await f.engine.snapshot("one")).scheduled[0]?.selection, later)
    await f.engine.checkpoint("one", A)
    await f.engine.settled()
    assert.deepEqual(session.selection, B)
    assert.deepEqual(f.sent.map(({ item }) => item.prompt.text), ["now"])
  } finally { await f.engine.dispose() }
})

test("native selection changes still hand off from the running model at a checkpoint", async () => {
  const f = fixture()
  try {
    await f.engine.observe("one", "started")
    await f.engine.checkpoint("one", A)
    f.sessions.get("one")!.selection = structuredClone(B)
    await f.engine.submit(f.input("changed", B), "queue:now")
    await f.wait((snapshot) => snapshot.handoff)
    assert.equal(f.sent.length, 0)
    await f.engine.checkpoint("one", A)
    await f.engine.settled()
    assert.deepEqual(f.actions, ["interrupt", "wait"])
    assert.deepEqual(f.sent[0]?.item.selection, B)
  } finally { await f.engine.dispose() }
})

test("abort command cancels a running shell and durably pauses its pending queue", async () => {
  const f = fixture(), entered = deferred(), ended = deferred()
  let signal: AbortSignal | undefined
  f.host.send = async (_id, _entry, value) => {
    signal = value; entered.resolve()
    value.addEventListener("abort", () => ended.resolve(), { once: true })
    await ended.promise
    value.throwIfAborted()
  }
  try {
    await f.submit("/queue !sleep 30")
    await entered.promise
    await f.submit("/queue following")
    await f.submit("/queue:abort")
    await f.engine.settled()
    assert.equal(signal?.aborted, true)
    assert.equal(f.disk().sessions.one!.stopped, true)
    assert.equal((await f.engine.snapshot("one")).items.length, 2)
  } finally { ended.resolve(); await f.engine.dispose() }
})
