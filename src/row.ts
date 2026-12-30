import type { RpcClient } from "@opencode/client"
import type { Plugin } from "@opencode/plugin/tui"
import type { BoxProps, TextProps } from "@opentui/solid"
import { jsx } from "@opentui/solid/jsx-runtime"
import { createEffect, createSignal, onCleanup } from "solid-js"
import type { QueueRpc } from "./rpc.js"

type Queue = RpcClient<typeof QueueRpc>

function queuePreview(snapshot: Awaited<ReturnType<Queue["snapshot"]>>) {
  const waiting = snapshot.items.filter((item) => !snapshot.sending.includes(item.id))
  const { scheduled, stopped, gate } = snapshot
  if (!waiting.length && !scheduled.length) return
  const next = waiting[0] ?? scheduled.reduce((a, b) => a.dueAt <= b.dueAt ? a : b)
  const status = [
    waiting.length && `${waiting.length} waiting`,
    scheduled.length && `${scheduled.length} scheduled`,
    stopped ? "paused" : gate === "interrupted" && "suspended",
  ].filter(Boolean).join(" · ")
  const text = next.kind === "carry" ? "Fresh session" : next.prompt.text.replace(/\s+/g, " ") || "[attachments]"
  return { status, text }
}

export function registerRow(ctx: Plugin.Context, rpc: Queue, failed: (error: unknown) => void, enabled: () => boolean) {
  return ctx.ui.slot({
    append: "session.composer.top",
    render(props) {
      const [row, setRow] = createSignal<ReturnType<typeof queuePreview>>()
      const [hover, setHover] = createSignal(false)
      createEffect(() => {
        const sessionID = props.sessionID
        setRow(undefined)
        if (!sessionID || !enabled()) return
        const location = ctx.data.session.get(sessionID)?.location ?? ctx.location ?? ctx.data.location.default()
        let revision = 0
        async function refresh() {
          const current = ++revision
          try {
            const snapshot = await rpc.snapshot({ sessionID }, { location })
            if (current === revision) setRow(queuePreview(snapshot))
          } catch { if (current === revision) setRow(undefined) }
        }
        onCleanup(() => { revision++ })
        onCleanup(ctx.data.on("rpc.opencode-queue.changed", ({ data }) => { if (data.sessionID === sessionID) void refresh() }))
        onCleanup(ctx.data.on("server.connected", refresh))
        onCleanup(ctx.data.on("plugin.updated", refresh))
        void refresh()
      })
      async function open() {
        try { await ctx.client.session.command({ sessionID: props.sessionID, name: "queue:list", text: "" }) }
        catch (error) { failed(error) }
      }
      // Older OpenCode versions skip JSX compilation inside node_modules.
      return jsx("box", {
        get visible() { return !!row() },
        marginBottom: 1, border: ["left"], borderStyle: "heavy", paddingX: 2, paddingY: 1, flexDirection: "row",
        get borderColor() { return ctx.theme.border.base },
        get backgroundColor() { return hover() ? ctx.theme.decrease(ctx.theme.background.raised.base) : ctx.theme.background.raised.base },
        onMouseOver: () => setHover(true), onMouseOut: () => setHover(false), onMouseUp: open,
        children: [
          jsx("text", {
            wrapMode: "none", truncate: true, flexShrink: 0, maxWidth: "100%",
            get fg() { return ctx.theme.text.base },
            get children() { return row()?.status },
          } satisfies TextProps),
          jsx("text", {
            wrapMode: "none", truncate: true, flexShrink: 1, minWidth: 0,
            get fg() { return ctx.theme.text.muted },
            get children() { return ` · ${row()?.text ?? ""}` },
          } satisfies TextProps),
        ],
      } satisfies BoxProps)
    },
  })
}
