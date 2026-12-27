export type Selection = { agent: string; model: { providerID: string; id: string; variant?: string } }
export type Prompt = {
  text: string
  files?: readonly { uri: string; name?: string; description?: string; mention?: { start: number; end: number; text: string } }[]
  agents?: readonly { name: string; mention?: { start: number; end: number; text: string } }[]
  skills?: readonly { id: string; mention?: { start: number; end: number; text: string } }[]
}
export type QueuedInput = { prompt: Prompt } & (
  | { kind: "prompt" }
  | { kind: "command"; command: string }
  | { kind: "compact" }
  | { kind: "shell"; command: string }
  | { kind: "carry" }
)
export type Queued = Exclude<QueuedInput, { kind: "carry" }>
export type Entry = { id: string } & (
  | { kind: "carry"; prompt: Prompt; selection?: Selection }
  | (Queued & { selection: Selection; after?: { delay: number; dueAt?: number } })
)
export type Scheduled = { id: string; dueAt: number } & Queued & { selection: Selection }
export const commands = {
  queue: "Queue input or show waiting entries",
  q: "Queue input or show waiting entries",
  "queue:front": "Insert input at the front",
  "queue:now": "Steer input, handing off the model at its next checkpoint",
  "queue:in": "Queue input after a delay",
  "queue:after": "Start a delay when input reaches the front of the queue",
  "queue:at": "Queue input at a local time",
  "queue:carry": "Continue in a fresh session",
  "queue:carry-front": "Insert a fresh-session boundary at the front",
  "queue:list": "Show waiting entries",
  "queue:clear": "Clear all entries or numbered entries",
  "queue:edit": "Replace the text of a waiting entry",
  "queue:stop": "Pause the queue",
  "queue:abort": "Stop active work and pause the queue",
  "queue:start": "Resume the queue",
  "queue:flush": "Release entries up to the next carry or delay",
  "queue:apply_model": "Apply the selected model and variant to waiting entries",
} as const
export type Command = keyof typeof commands
export type Input = { sessionID: string; requestID: string; prompt: Prompt; selection: Selection }
export type Snapshot = {
  sessionID: string; items: readonly Entry[]; scheduled: readonly Scheduled[]; stopped: boolean; busy: boolean
  gate: "waiting" | "ready" | "interrupted"
  sending: readonly string[]; handoff: boolean; error?: string
}
export type Notification = { kind: "changed"; sessionID: string } | { kind: "carry"; sessionID: string; destination: string }
