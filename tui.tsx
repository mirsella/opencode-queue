import { Plugin } from "@opencode/plugin/tui"
import type { Context } from "@opencode/plugin/tui/context"
import type { RpcClient } from "@opencode/client"
import { dirname, isAbsolute, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { QueueRpc } from "./src/rpc.js"
import type { Entry, Scheduled, Snapshot } from "./src/types.js"

type QueueClient = RpcClient<typeof QueueRpc>

function entryText(entry: Entry | Scheduled) {
  if (entry.kind === "carry") return "Fresh session"
  return entry.prompt.text.replace(/\s+/g, " ").trim() || "[attachments]"
}

function status(snapshot: Snapshot) {
  return snapshot.stopped ? "paused" : snapshot.gate === "interrupted" ? "suspended" : "running"
}

const packageName = "opencode-queue"
const pluginDirectory = resolve(dirname(fileURLToPath(import.meta.url)))

function enabledSidebar(value: unknown) {
  if (value === false) return false
  return !(value !== null && typeof value === "object" && !Array.isArray(value) && (value as { enabled?: unknown }).enabled === false)
}

function sidebarOption(options: Readonly<Record<string, any>>) {
  return Object.hasOwn(options, "sidebar") ? enabledSidebar(options.sidebar) : undefined
}

function ownsPlugin(target: string, configPath: string | undefined) {
  if (target === packageName || target.startsWith(`${packageName}@`)) return true
  if (target.startsWith("file://")) {
    try {
      return resolve(fileURLToPath(target)) === pluginDirectory
    } catch {
      return false
    }
  }
  if (isAbsolute(target)) return resolve(target) === pluginDirectory
  return target.startsWith(".") && configPath !== undefined && resolve(dirname(configPath), target) === pluginDirectory
}

// OpenCode does not forward opencode.json plugin options to the TUI in every
// release, while cli.json options are already available on `ctx.options`.
// The sidebar is enabled unless explicitly disabled.
async function sidebarEnabled(context: Context) {
  const direct = sidebarOption(context.options)
  if (direct !== undefined) return direct
  let configured: boolean | undefined
  try {
    const entries = await context.client.config.get({ location: context.location ?? context.data.location.default() })
    for (const entry of entries) {
      if (entry.type !== "document") continue
      for (const item of entry.info.plugins ?? []) {
        if (typeof item === "string" || !ownsPlugin(item.package, entry.path)) continue
        if (item.options !== undefined && Object.hasOwn(item.options, "sidebar")) configured = enabledSidebar(item.options.sidebar)
        else configured ??= true
      }
    }
  } catch {
    // Default to enabled when configuration is unavailable.
  }
  return configured ?? true
}

function QueueSidebar(props: { context: Context; rpc: QueueClient; sessionID: string }) {
  const [snapshot, setSnapshot] = createSignal<Snapshot>()
  let attempt = 0

  const location = (sessionID: string) =>
    props.context.data.session.get(sessionID)?.location ?? props.context.location ?? props.context.data.location.default()

  const refresh = async (sessionID: string) => {
    const current = ++attempt
    try {
      const next = await props.rpc.snapshot({ sessionID }, { location: location(sessionID) })
      if (current === attempt && props.sessionID === sessionID) setSnapshot(next as Snapshot)
    } catch {
      // The queue server plugin may not be active at this location yet.
    }
  }

  createEffect(() => {
    const sessionID = props.sessionID
    setSnapshot(undefined)
    void refresh(sessionID)
  })

  const offChanged = props.rpc.events.on("changed", ({ data }) => {
    if (data.sessionID === props.sessionID) void refresh(data.sessionID)
  })
  onCleanup(() => {
    attempt++
    offChanged()
  })

  const waiting = createMemo(() => {
    const current = snapshot()
    return current ? current.items.filter((item) => !current.sending.includes(item.id)) : []
  })
  const rows = createMemo(() => {
    const current = snapshot()
    if (!current) return []
    return [...waiting(), ...current.scheduled].map(entryText)
  })
  const overview = createMemo(() => {
    const current = snapshot()
    if (!current) return ""
    return `${waiting().length} queued · ${current.scheduled.length} scheduled · ${status(current)}`
  })
  const visible = createMemo(() => {
    const current = snapshot()
    return !!current && (current.items.length > 0 || current.scheduled.length > 0 || current.stopped || current.error !== undefined)
  })

  return (
    <Show when={visible()}>
      <box flexDirection="column" gap={1}>
        <box flexDirection="column">
          <text fg={props.context.theme.text.base}>
            <b>Queue</b>
          </text>
          <text fg={props.context.theme.text.muted} wrapMode="none" truncate>
            {overview()}
          </text>
        </box>
        <Show when={snapshot()?.error}>
          {(error) => (
            <text fg={props.context.theme.text.feedback.error.base} wrapMode="none" truncate>
              {error()}
            </text>
          )}
        </Show>
        <For each={rows()}>
          {(text) => (
            <box flexDirection="row" gap={1} minWidth={0}>
              <text fg={props.context.theme.text.muted} flexShrink={0}>
                •
              </text>
              <text fg={props.context.theme.text.base} flexGrow={1} flexShrink={1} minWidth={0} wrapMode="none" truncate>
                {text}
              </text>
            </box>
          )}
        </For>
      </box>
    </Show>
  )
}

export default Plugin.define({
  id: "opencode-queue",
  async setup(ctx) {
    const rpc = ctx.client.rpc(QueueRpc)
    const current = () => { const route = ctx.ui.router.current(); return route.type === "session" ? route.sessionID : undefined }
    const failed = (error: unknown) => ctx.ui.toast.show({ title: "Queue", message: error instanceof Error ? error.message : String(error), variant: "error" })
    const offReport = rpc.events.on("report", ({ data }) => {
      if (current() !== data.sessionID) return
      if (data.list) void ctx.ui.dialog.alert({ title: "Queue", message: data.message }).catch(failed)
      else ctx.ui.toast.show({ title: "Queue", message: data.message, variant: "info" })
    })
    const offCarry = rpc.events.on("carry", async ({ data }) => {
      if (current() !== data.sessionID) return
      try {
        await ctx.data.session.sync(data.destination)
        if (current() !== data.sessionID) return
        ctx.ui.tabs.focus(data.destination)
        ctx.ui.router.navigate({ type: "session", sessionID: data.destination })
      } catch (error) { failed(error) }
    })
    const offSidebar = await sidebarEnabled(ctx)
      ? ctx.ui.slot({
          append: "sidebar.content",
          render: ({ sessionID }) => <QueueSidebar context={ctx} rpc={rpc} sessionID={sessionID} />,
        })
      : undefined
    return () => { offReport(); offCarry(); offSidebar?.() }
  },
})
