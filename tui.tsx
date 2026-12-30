import type { ModelRef } from "@opencode/client"
import { Plugin } from "@opencode/plugin/tui"
import type { Context } from "@opencode/plugin/tui/context"
import type { RpcClient } from "@opencode/client"
import { createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { jsx } from "@opentui/solid/jsx-runtime"
import { queueDisplay } from "./src/summary.js"
import { formatDuration } from "./src/parser.js"
import { useTerminalDimensions, type BoxProps, type ScrollBoxProps, type TextProps } from "@opentui/solid"
import { QueueRpc, type QueueList } from "./src/rpc.js"
import type { Selection } from "./src/types.js"

const sameModel = (a: ModelRef | undefined, b: ModelRef) => a?.providerID === b.providerID && a.id === b.id && (a.variant ?? "default") === (b.variant ?? "default")

function timing(delay?: number, dueAt?: number) {
  if (dueAt === undefined) return delay === undefined ? "" : `⏱ wait ${formatDuration(delay)} `
  const due = new Date(dueAt)
  const date = due.toDateString() === new Date().toDateString() ? {} : { month: "short", day: "numeric" } as const
  return `⏱ ${due.toLocaleString([], { ...date, hour: "numeric", minute: "2-digit" })} `
}

function QueueSidebar(props: { context: Context; rpc: RpcClient<typeof QueueRpc>; sessionID: string; enabled: () => boolean }) {
  const theme = props.context.theme
  const [view, updateView] = props.context.storage.store("view", { initial: { open: true } })
  const [snapshot, setSnapshot] = createSignal<Awaited<ReturnType<typeof props.rpc.summary>>["sidebar"]>()
  let attempt = 0

  const refresh = async () => {
    const current = ++attempt, sessionID = props.sessionID
    if (!props.enabled()) { setSnapshot(undefined); return }
    const location = props.context.data.session.get(sessionID)?.location ?? props.context.location ?? props.context.data.location.default()
    try {
      const next = await props.rpc.summary({ sessionID, sidebar: true }, { location })
      if (current === attempt) setSnapshot(next.sidebar)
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
    const { status, sending, entries } = current
    return { status, error: current.error, rows: [
      ...sending.map((text) => ({ label: "▸ ", text })),
      ...entries.map(({ text, delay, dueAt }, i) => ({ label: `${i + 1}. ${timing(delay, dueAt)}`, text })),
    ] }
  })

  // Use the runtime directly: older hosts skip JSX compilation in node_modules.
  return jsx("box", {
    get visible() { return !!panel() },
    get children() {
      const current = panel()
      if (!current) return []
      const collapsible = current.rows.length > 2
      return [
        jsx("box", { flexDirection: "row", gap: 1, onMouseDown() {
          if (!collapsible) return
          void updateView((draft) => { draft.open = !draft.open })
            .catch((error) => console.error("[opencode-queue] Failed to persist sidebar state", error))
        }, children: [
          collapsible && jsx("text", { fg: theme.text.base, children: view.open ? "▼" : "▶" }),
          jsx("text", { fg: theme.text.base, children: jsx("b", { children: "Queue" }) }),
        ] }),
        jsx("text", { fg: theme.text.muted, wrapMode: "none", truncate: true, children: current.status }),
        current.error && jsx("text", { fg: theme.text.feedback.error.base, wrapMode: "word", children: current.error }),
        (!collapsible || view.open) && current.rows.map((row) => jsx("box", { flexDirection: "row", children: [
          jsx("text", { fg: theme.text.muted, wrapMode: "none", flexShrink: 0, children: row.label }),
          jsx("text", { fg: theme.text.base, wrapMode: "none", truncate: true, flexGrow: 1, flexShrink: 1, minWidth: 0, children: row.text.replace(/\s+/g, " ") }),
        ] })),
      ]
    },
  })
}

export default Plugin.define({
  id: "opencode-queue",
  async setup(ctx) {
    const rpc = ctx.client.rpc(QueueRpc)
    const current = () => { const route = ctx.ui.router.current(); return route.type === "session" ? route.sessionID : undefined }
    const failed = (error: unknown) => ctx.ui.toast.show({ title: "Queue", message: error instanceof Error ? error.message : String(error), variant: "error" })
    // Idle sessions have no checkpoint. Remember the selection and let the
    // native composer submit the command, including its files and mentions.
    const draftModel = () => {
      const draft = ctx.ui.model.current()
      return draft && { providerID: draft.providerID, id: draft.modelID, variant: draft.variant }
    }
    let pending: { sessionID: string; previous: Selection; picked: ModelRef; queuedID?: string } | undefined
    let revision = 0
    function remember(): false {
      revision++; pending = undefined
      const sessionID = current()
      if (!sessionID || ctx.data.session.status(sessionID) !== "idle") return false
      if (!/^\/(?:q|queue)(?:[:\s]|$)/.test(ctx.renderer.currentFocusedEditor?.plainText.trimStart() ?? "")) return false
      const session = ctx.data.session.get(sessionID), picked = draftModel()
      if (session?.agent && session.model && picked) pending = { sessionID, previous: { agent: session.agent, model: { ...session.model } }, picked }
      return false
    }
    // Registering a layer can itself invalidate the shortcut list. Rebuild only
    // when the composer's bindings actually change.
    const shortcuts = createMemo(() => [...new Set(["input.submit", "prompt.submit", "prompt.queue"].flatMap((id) => ctx.keymap.shortcuts(id)))],
      [] as string[], { equals: (a, b) => a.length === b.length && a.every((key, i) => key === b[i]) })
    ctx.keymap.layer(() => ({ priority: 2, commands: shortcuts().map((key) => ({ bind: key.replace(/\benter\b/g, "return"), run: remember })) }))
    async function restore(queuedID: string, { sessionID, previous, picked }: NonNullable<typeof pending>) {
      const submitted = revision
      const [{ idleSelection }, session] = await Promise.all([
        rpc.summary({ sessionID, queuedID }, { location: ctx.data.session.get(sessionID)?.location ?? ctx.location ?? ctx.data.location.default() }),
        ctx.client.session.get({ sessionID }),
      ])
      if (submitted !== revision || current() !== sessionID || !idleSelection || session.agent !== idleSelection.agent ||
          !sameModel(session.model, picked) || !sameModel(idleSelection.model, picked)) return
      if (session.agent !== previous.agent) {
        await ctx.client.session.switchAgent({ sessionID, agent: previous.agent })
        if (submitted !== revision || current() !== sessionID) return
      } else {
        if (sameModel(previous.model, picked)) return
        // The composer caches variants per agent. A quick agent switch can
        // save the queued variant before the session update arrives.
        if (previous.model.providerID === picked.providerID && previous.model.id === picked.id && sameModel(draftModel(), picked))
          ctx.ui.model.variant.set(previous.model.variant === "default" ? undefined : previous.model.variant)
      }
      await ctx.client.session.switchModel({ sessionID, model: previous.model })
    }
    // The report and the composer's model update travel independently. Let
    // the picker apply its submission before resetting its cached variant.
    function restoreWhenReady(sessionID: string) {
      if (pending?.sessionID !== sessionID || !pending.queuedID || current() !== sessionID) return
      if (!sameModel(ctx.data.session.get(sessionID)?.model, pending.picked)) return
      void restore(pending.queuedID, pending).catch(failed)
      pending = undefined
    }
    const offModel = ctx.data.on("session.model.selected", ({ data }) => restoreWhenReady(data.sessionID))
    const offReport = ctx.data.on("rpc.opencode-queue.report", ({ data }) => {
      if (current() !== data.sessionID) return
      if (data.queuedID && pending && pending.sessionID === data.sessionID) {
        pending.queuedID = data.queuedID
        restoreWhenReady(data.sessionID)
      } else pending = undefined
      const { view } = data
      if (view) {
        ctx.ui.dialog.show(() => queueList(ctx, view))
        ctx.ui.dialog.set({ size: view.waiting.length || view.scheduled.length ? "large" : "medium", centered: true })
      } else if (data.list) void ctx.ui.dialog.alert({ title: "Queue", message: data.message }).catch(failed)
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
    // CLI options take precedence over the server's per-location preference.
    const override = queueDisplay(ctx.options)
    const [display, setDisplay] = createSignal(override)
    if (!override) createEffect(() => {
      const id = current()
      const location = (id && ctx.data.session.get(id)?.location) || ctx.location || ctx.data.location.default()
      let revision = 0
      const refresh = async () => {
        const request = ++revision
        try {
          const next = await rpc.display({}, { location })
          if (request === revision) setDisplay(next.display)
        } catch { /* The server plugin may still be starting. */ }
      }
      onCleanup(() => { revision++ })
      onCleanup(ctx.data.on("server.connected", refresh))
      onCleanup(ctx.data.on("plugin.updated", refresh))
      void refresh()
    })
    const offSidebar = override && override !== "sidebar" ? undefined : ctx.ui.slot({
      append: "sidebar.content",
      render: (input) => QueueSidebar({ context: ctx, rpc, get sessionID() { return input.sessionID }, enabled: () => display() === "sidebar" }),
    })
    // Load the row separately. OpenCode needs the exact .ts path to supply its UI modules.
    const offRow = override && override !== "native" ? undefined : await import("./src/row.ts")
      .then(({ registerRow }) => registerRow(ctx, rpc, failed, () => display() === "native"))
      .catch(() => undefined)
    return () => { offReport(); offModel(); offCarry(); offRow?.(); offSidebar?.() }
  },
})


function queueList(ctx: Plugin.Context, list: QueueList) {
  const dimensions = useTerminalDimensions()
  const theme = ctx.theme.surface("dialog")
  const { base, muted, feedback } = theme.text
  const close = ctx.ui.dialog.clear
  const box = (props: BoxProps) => jsx("box", { ...props })
  const text = (children: TextProps["children"], fg: TextProps["fg"] = base, props: TextProps = {}) =>
    jsx("text", { children, fg, wrapMode: "word", ...props })
  const count = list.waiting.length + list.scheduled.length
  const section = (name: string, entries: QueueList["waiting"], offset: number) => entries.length ? [
    text(jsx("b", { children: `${name} · ${entries.length}` }), theme.hue.accent[200]),
    ...entries.map(({ text: prompt, timing, model }, index) => box({
      flexDirection: "row",
      children: [
        text(`${String(offset + index + 1).padStart(String(count).length)}. `, muted, { flexShrink: 0 }),
        box({ flexShrink: 1, minWidth: 0, children: [
          text(prompt),
          text(timing ? `⏱  ${timing} · ${model}` : model, muted),
        ] }),
      ],
    })),
  ] : []
  return box({ paddingX: 3, paddingBottom: 1, gap: 1, children: [
    box({ flexDirection: "row", gap: 2, children: [
      text(jsx("b", { children: "Queue" })),
      text(list.state, list.state === "running" ? feedback.success.base : feedback.warning.base, { flexGrow: 1 }),
      text("esc", muted, { onMouseUp: close }),
    ] }),
    jsx("scrollbox", {
      focused: true, contentOptions: { gap: 1, minHeight: 0 },
      get maxHeight() { return Math.max(1, Math.min(dimensions().height - 8, Math.floor(dimensions().height * 0.65))) },
      scrollbarOptions: { showArrows: false, trackOptions: { foregroundColor: theme.scrollbar.base, backgroundColor: theme.background.base } },
      ref: (scroll) => ctx.keymap.layer(() => ({ mode: "modal", commands: [
        { bind: "return", run: close },
        { bind: "pageup", run: () => scroll.scrollBy(-1, "viewport") },
        { bind: "pagedown", run: () => scroll.scrollBy(1, "viewport") },
      ] })),
      children: [
        list.error && text(list.error, feedback.error.base),
        ...section("Waiting", list.waiting, 0),
        ...section("Scheduled", list.scheduled, list.waiting.length),
        !count && text("The queue is empty.", muted),
      ],
    } satisfies ScrollBoxProps),
    box({ alignItems: "flex-end", children: text(["close", jsx("span", { style: { fg: muted }, children: " enter" })], base, { onMouseUp: close }) }),
  ] })
}
