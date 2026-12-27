import { Plugin } from "@opencode/plugin/tui"
import type { Context } from "@opencode/plugin/tui/context"
import type { RpcClient } from "@opencode/client"
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { formatDuration } from "./src/parser.js"
import { QueueRpc } from "./src/rpc.js"
import { summarize } from "./src/summary.js"
import type { Snapshot } from "./src/types.js"

function timing(delay?: number, dueAt?: number) {
  if (dueAt === undefined) return delay === undefined ? "" : `⏱ wait ${formatDuration(delay)} `
  const due = new Date(dueAt)
  const date = due.toDateString() === new Date().toDateString() ? {} : { month: "short", day: "numeric" } as const
  return `⏱ ${due.toLocaleString([], { ...date, hour: "numeric", minute: "2-digit" })} `
}

function QueueSidebar(props: { context: Context; rpc: RpcClient<typeof QueueRpc>; sessionID: string }) {
  const theme = props.context.theme
  const [view, updateView] = props.context.storage.store("view", { initial: { open: true } })
  const [snapshot, setSnapshot] = createSignal<Snapshot>()
  let attempt = 0

  const refresh = async () => {
    const current = ++attempt, sessionID = props.sessionID
    const location = props.context.data.session.get(sessionID)?.location ?? props.context.location ?? props.context.data.location.default()
    try {
      const next = await props.rpc.snapshot({ sessionID }, { location })
      if (current === attempt) setSnapshot(next.sidebar ? next as Snapshot : undefined)
    } catch (error) { console.error("[opencode-queue] Sidebar refresh failed", error) }
  }

  // Reads the session ID and location, so a moved session refreshes too.
  createEffect(() => { void refresh() })
  const { on } = props.context.data
  onCleanup(on("rpc.opencode-queue.changed", ({ data }) => { if (data.sessionID === props.sessionID) void refresh() }))
  // The server plugin may still be loading when the panel mounts or the server restarts.
  onCleanup(on("plugin.updated", () => void refresh()))
  onCleanup(on("server.connected", () => void refresh()))

  const panel = createMemo(() => {
    const current = snapshot()
    if (!current) return
    if (!(current.items.length || current.scheduled.length || current.stopped || current.error)) return
    const { status, sending, entries } = summarize(current)
    return { status, error: current.error, rows: [
      ...sending.map((text) => ({ label: "▸ ", text })),
      ...entries.map(({ text, delay, dueAt }, i) => ({ label: `${i + 1}. ${timing(delay, dueAt)}`, text })),
    ] }
  })

  return (
    <Show when={panel()}>
      {(current) => {
        const collapsible = () => current().rows.length > 2
        return (
          <box>
            <box flexDirection="row" gap={1} onMouseDown={() => {
              if (!collapsible()) return
              void updateView((draft) => { draft.open = !draft.open })
                .catch((error) => console.error("[opencode-queue] Failed to persist sidebar state", error))
            }}>
              <Show when={collapsible()}><text fg={theme.text.base}>{view.open ? "▼" : "▶"}</text></Show>
              <text fg={theme.text.base}><b>Queue</b></text>
            </box>
            <text fg={theme.text.muted} wrapMode="none" truncate>{current().status}</text>
            <Show when={current().error}>
              <text fg={theme.text.feedback.error.base} wrapMode="word">{current().error}</text>
            </Show>
            <Show when={!collapsible() || view.open}>
              <For each={current().rows}>
                {(row) => (
                  <box flexDirection="row">
                    <text fg={theme.text.muted} wrapMode="none" flexShrink={0}>{row.label}</text>
                    <text fg={theme.text.base} wrapMode="none" truncate flexGrow={1} flexShrink={1} minWidth={0}>{row.text.replace(/\s+/g, " ")}</text>
                  </box>
                )}
              </For>
            </Show>
          </box>
        )
      }}
    </Show>
  )
}

export default Plugin.define({
  id: "opencode-queue",
  setup(ctx) {
    const rpc = ctx.client.rpc(QueueRpc)
    const current = () => { const route = ctx.ui.router.current(); return route.type === "session" ? route.sessionID : undefined }
    const failed = (error: unknown) => ctx.ui.toast.show({ title: "Queue", message: error instanceof Error ? error.message : String(error), variant: "error" })
    // rpc.events.on stops for good when the server connection drops; ctx.data.on doesn't.
    const offReport = ctx.data.on("rpc.opencode-queue.report", ({ data }) => {
      if (current() !== data.sessionID) return
      if (data.list) void ctx.ui.dialog.alert({ title: "Queue", message: data.message }).catch(failed)
      else ctx.ui.toast.show({ title: "Queue", message: data.message, variant: "info" })
    })
    const offCarry = ctx.data.on("rpc.opencode-queue.carry", async ({ data }) => {
      if (current() !== data.sessionID) return
      try {
        await ctx.data.session.sync(data.destination)
        if (current() !== data.sessionID) return
        ctx.ui.tabs.focus(data.destination)
        ctx.ui.router.navigate({ type: "session", sessionID: data.destination })
      } catch (error) { failed(error) }
    })
    // opencode.json options only reach the server plugin, which reports them in
    // each snapshot. These are the options from cli.json.
    const offSidebar = ctx.options.sidebar?.enabled === false ? undefined : ctx.ui.slot({
      append: "sidebar.content",
      render: (input) => <QueueSidebar context={ctx} rpc={rpc} sessionID={input.sessionID} />,
    })
    return () => { offReport(); offCarry(); offSidebar?.() }
  },
})
