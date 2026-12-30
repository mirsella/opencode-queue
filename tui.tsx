import { Plugin } from "@opencode/plugin/tui"
import type { RpcClient } from "@opencode/client"
import { createEffect, createMemo, createRoot, createSignal, onCleanup } from "solid-js"
import { jsx } from "@opentui/solid/jsx-runtime"
import { queueDisplay, timing } from "./src/summary.js"
import { useTerminalDimensions, type BoxProps, type ScrollBoxProps, type TextProps } from "@opentui/solid"
import { QueueRpc, type QueueList, type QueueSummary } from "./src/rpc.js"

// Follow the open session's queue for whichever display is enabled.
function watchSummary(ctx: Plugin.Context, rpc: RpcClient<typeof QueueRpc>, current: () => string | undefined) {
  const [latest, setLatest] = createSignal<{ sessionID: string; summary: QueueSummary }>()
  createEffect(() => {
    const sessionID = current()
    if (!sessionID) return
    // Reads the location, so a moved session refreshes too.
    const location = ctx.data.session.get(sessionID)?.location ?? ctx.location ?? ctx.data.location.default()
    let attempt = 0, timer: ReturnType<typeof setTimeout> | undefined
    const refresh = async () => {
      const current = ++attempt
      try {
        const summary = await rpc.summary({ sessionID }, { location })
        if (current === attempt) setLatest({ sessionID, summary })
      } catch (error) { if (current === attempt) console.error("[opencode-queue] Queue display refresh failed", error) }
    }
    onCleanup(() => { attempt++; clearTimeout(timer) })
    // One submission emits several changes.
    onCleanup(ctx.data.on("rpc.opencode-queue.changed", ({ data }) => {
      if (data.sessionID === sessionID) timer ??= setTimeout(() => { timer = undefined; void refresh() }, 25)
    }))
    // The server plugin may still be loading when a session opens or the server restarts.
    onCleanup(ctx.data.on("plugin.updated", () => void refresh()))
    onCleanup(ctx.data.on("server.connected", () => void refresh()))
    void refresh()
  })
  return () => { const value = latest(); return value?.sessionID === current() ? value?.summary : undefined }
}

function QueueSidebar(ctx: Plugin.Context, summary: () => QueueSummary | undefined) {
  const theme = ctx.theme
  const [view, updateView] = ctx.storage.store("view", { initial: { open: true } })
  const panel = createMemo(() => {
    const current = summary()
    if (!current) return
    const { state, status, error, sending, entries } = current
    if (!sending.length && !entries.length && state !== "paused" && !error) return
    return { status, error, rows: [
      ...sending.map((text) => ({ label: "▸ ", text })),
      ...entries.map((entry, i) => ({ label: `${i + 1}. ${timing(entry)}`, text: entry.text })),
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
          jsx("text", { fg: theme.text.base, wrapMode: "none", truncate: true, flexGrow: 1, flexShrink: 1, minWidth: 0, children: row.text }),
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
    const offReport = ctx.data.on("rpc.opencode-queue.report", ({ data }) => {
      if (current() !== data.sessionID) return
      const { view } = data
      if (view) {
        ctx.ui.dialog.show(() => queueList(ctx, view))
        ctx.ui.dialog.set({ size: view.waiting.length || view.scheduled.length ? "large" : "medium", centered: true })
      } else ctx.ui.toast.show({ title: "Queue", message: data.message, variant: "info" })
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
    const offs = [offReport, offCarry]
    // CLI options take precedence over the server's per-location preference.
    const override = queueDisplay(ctx.options)
    if (override !== "none") {
      // Setup has no Solid owner to stop the watcher when the plugin is deactivated.
      const summary = createRoot((dispose) => { offs.push(dispose); return watchSummary(ctx, rpc, current) })
      const shown = (display: "sidebar" | "native") => () => {
        const value = summary()
        return (override ?? value?.display) === display ? value : undefined
      }
      offs.push(ctx.ui.slot({ append: "sidebar.content", render: () => QueueSidebar(ctx, shown("sidebar")) }))
      // Load the preview separately, so a failure leaves the rest of the plugin working.
      // OpenCode needs the exact .ts path to supply its UI modules.
      try { offs.push((await import("./src/row.ts")).registerRow(ctx, shown("native"), failed)) }
      catch (error) { console.error("[opencode-queue] The native queue preview failed to load", error) }
    }
    return () => { for (const off of offs) off() }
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
