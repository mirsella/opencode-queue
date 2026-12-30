import type { Entry, Scheduled, Snapshot } from "./types.js"
import { formatDuration } from "./parser.js"

export function queueDisplay(options: Readonly<Record<string, any>>): "sidebar" | "native" | "none" | undefined {
  const { display } = options
  if (display === "sidebar" || display === "native" || display === "none") return display
  if (display !== undefined) console.error(`[opencode-queue] Ignoring unknown display ${JSON.stringify(display)}; use "sidebar", "native" or "none"`)
  if (options.sidebar?.enabled === false) return "none"
}

// The short form used by the sidebar and the preview.
export function timing({ delay, dueAt }: { delay?: number; dueAt?: number }) {
  if (dueAt === undefined) return delay === undefined ? "" : `⏱ wait ${formatDuration(delay)} `
  const due = new Date(dueAt)
  const date = due.toDateString() === new Date().toDateString() ? {} : { month: "short", day: "numeric" } as const
  return `⏱ ${due.toLocaleString([], { ...date, hour: "numeric", minute: "2-digit" })} `
}

const text = (entry: Entry | Scheduled) => entry.kind === "carry" ? "Fresh session" : entry.prompt.text || "[attachments]"

// Shared by /queue:list, the sidebar and the preview. `entries` is in the order
// that /queue:edit and /queue:clear number them. An entry being sent stays in
// `items` until it finishes but can no longer be edited, so it has no number.
export function summarize(snapshot: Pick<Snapshot, "items" | "sending" | "scheduled" | "stopped" | "gate">) {
  const waiting = snapshot.items.filter((item) => !snapshot.sending.includes(item.id))
  const scheduled = snapshot.scheduled.length ? ` · ${snapshot.scheduled.length} scheduled` : ""
  const state: "paused" | "running" | "suspended" = snapshot.stopped ? "paused" : snapshot.gate === "interrupted" ? "suspended" : "running"
  return {
    state,
    status: `${waiting.length} waiting${scheduled} · ${state}`,
    waiting: waiting.length,
    scheduled: snapshot.scheduled.length,
    sending: snapshot.items.filter((item) => snapshot.sending.includes(item.id)).map(text),
    entries: [
      ...waiting.map((item) => ({ text: text(item), selection: item.selection, ...(item.kind === "carry" ? {} : item.after) })),
      ...snapshot.scheduled.map((item) => ({ text: text(item), selection: item.selection, delay: undefined, dueAt: item.dueAt })),
    ],
  }
}
