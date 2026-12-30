import type { Plugin } from "@opencode/plugin/tui"
import type { BoxProps, TextProps } from "@opentui/solid"
import { jsx } from "@opentui/solid/jsx-runtime"
import { createMemo, createSignal } from "solid-js"
import type { QueueSummary } from "./rpc.js"
import { timing } from "./summary.js"

function preview({ waiting, scheduled, state, error, sending, entries }: QueueSummary) {
  const next = waiting ? entries[0] : entries.toSorted((a, b) => a.dueAt! - b.dueAt!)[0]
  const text = sending.length ? `▸ ${sending[0]}` : next && timing(next) + next.text
  if (!text) return
  const status = [waiting && `${waiting} waiting`, scheduled && `${scheduled} scheduled`, state !== "running" && state].filter(Boolean).join(" · ")
  return { status, text, error }
}

export function registerRow(ctx: Plugin.Context, summary: () => QueueSummary | undefined, failed: (error: unknown) => void) {
  return ctx.ui.slot({
    append: "session.composer.top",
    render(props) {
      const row = createMemo(() => { const current = summary(); return current && preview(current) })
      const [hover, setHover] = createSignal(false)
      async function open() {
        try { await ctx.client.session.command({ sessionID: props.sessionID, name: "queue:list", text: "" }) }
        catch (error) { failed(error) }
      }
      // Older OpenCode versions skip JSX compilation inside node_modules.
      return jsx("box", {
        get visible() { return !!row() },
        marginBottom: 1, border: ["left"], borderStyle: "heavy", paddingX: 2, paddingY: 1,
        get borderColor() { return ctx.theme.border.base },
        get backgroundColor() { return hover() ? ctx.theme.decrease(ctx.theme.background.raised.base) : ctx.theme.background.raised.base },
        onMouseOver: () => setHover(true), onMouseOut: () => setHover(false), onMouseUp: open,
        get children() {
          const current = row()
          if (!current) return []
          const { status, text, error } = current
          const line = { wrapMode: "none", truncate: true } as const
          return [
            // A box rejects strings, even an empty status.
            jsx("box", { flexDirection: "row", children: [
              !!status && jsx("text", { ...line, flexShrink: 0, maxWidth: "100%", fg: ctx.theme.text.base, children: status } satisfies TextProps),
              jsx("text", { ...line, flexShrink: 1, minWidth: 0, fg: ctx.theme.text.muted, children: status ? ` · ${text}` : text } satisfies TextProps),
            ] }),
            error && jsx("text", { fg: ctx.theme.text.feedback.error.base, wrapMode: "word", children: error } satisfies TextProps),
          ]
        },
      } satisfies BoxProps)
    },
  })
}
