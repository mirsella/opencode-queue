import { Rpc } from "@opencode/plugin/rpc"
import { Schema } from "effect"

const Mention = Schema.Struct({ start: Schema.Number, end: Schema.Number, text: Schema.String })
export const PromptSchema = Schema.Struct({
  text: Schema.String,
  files: Schema.optionalKey(Schema.Array(Schema.Struct({ uri: Schema.String, name: Schema.optionalKey(Schema.String), description: Schema.optionalKey(Schema.String), mention: Schema.optionalKey(Mention) }))),
  agents: Schema.optionalKey(Schema.Array(Schema.Struct({ name: Schema.String, mention: Schema.optionalKey(Mention) }))),
  skills: Schema.optionalKey(Schema.Array(Schema.Struct({ id: Schema.String, mention: Schema.optionalKey(Mention) }))),
})
export const SelectionSchema = Schema.Struct({ agent: Schema.String, model: Schema.Struct({ providerID: Schema.String, id: Schema.String, variant: Schema.optionalKey(Schema.String) }) })
const Base = { id: Schema.String, selection: SelectionSchema, prompt: PromptSchema }
const queuedKinds = [
  { kind: Schema.Literal("prompt") },
  { kind: Schema.Literal("command"), command: Schema.String },
  { kind: Schema.Literal("shell"), command: Schema.String },
  { kind: Schema.Literal("compact") },
] as const
const EntrySchema = Schema.Union([
  ...queuedKinds.map((kind) => Schema.Struct({
    ...Base, ...kind,
    after: Schema.optionalKey(Schema.Struct({ delay: Schema.Int, dueAt: Schema.optionalKey(Schema.Int) })),
  })),
  Schema.Struct({ ...Base, kind: Schema.Literal("carry"), selection: Schema.optionalKey(SelectionSchema) }),
])
const ScheduledEntries = Schema.Array(Schema.Union(
  queuedKinds.map((kind) => Schema.Struct({ ...Base, ...kind, dueAt: Schema.Int })),
))
export const StoreSchema = Schema.Struct({ version: Schema.Literal(2), migratedV1: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)), sessions: Schema.Record(Schema.String, Schema.Struct({ items: Schema.Array(EntrySchema), scheduled: Schema.optionalKey(ScheduledEntries), stopped: Schema.Boolean, receipts: Schema.Record(Schema.String, Schema.String) })) })
const Gate = Schema.Literals(["waiting", "ready", "interrupted"])
const SnapshotSchema = Schema.Struct({
  sessionID: Schema.String, items: Schema.Array(EntrySchema), scheduled: ScheduledEntries, stopped: Schema.Boolean, busy: Schema.Boolean,
  gate: Gate,
  sending: Schema.Array(Schema.String), handoff: Schema.Boolean, error: Schema.optionalKey(Schema.String),
})
const Empty = Schema.Struct({}).pipe(Schema.toStandardSchemaV1)
const Session = Schema.Struct({ sessionID: Schema.String }).pipe(Schema.toStandardSchemaV1)
const ListEntries = Schema.Array(Schema.Struct({ text: Schema.String, model: Schema.String, timing: Schema.String }))
const QueueList = Schema.Struct({
  state: Schema.Literals(["running", "paused", "suspended"]), error: Schema.optionalKey(Schema.String),
  waiting: ListEntries, scheduled: ListEntries,
})
export type QueueList = typeof QueueList.Type
export const QueueRpc = Rpc.define({
  id: "opencode-queue",
  methods: {
    display: { input: Empty, output: Schema.Struct({ display: Schema.Literals(["sidebar", "native", "none"]) }).pipe(Schema.toStandardSchemaV1) },
    snapshot: { input: Session, output: Schema.Struct({ ...SnapshotSchema.fields, sidebar: Schema.Boolean }).pipe(Schema.toStandardSchemaV1) },
    summary: {
      input: Schema.Struct({ sessionID: Schema.String, queuedID: Schema.optionalKey(Schema.String), sidebar: Schema.optionalKey(Schema.Boolean) }).pipe(Schema.toStandardSchemaV1),
      output: Schema.Struct({ waiting: Schema.Int, scheduled: Schema.Int, stopped: Schema.Boolean, gate: Gate, text: Schema.String,
        sidebar: Schema.optionalKey(Schema.Struct({
          status: Schema.String, error: Schema.optionalKey(Schema.String), sending: Schema.Array(Schema.String),
          entries: Schema.Array(Schema.Struct({ text: Schema.String, delay: Schema.optionalKey(Schema.Int), dueAt: Schema.optionalKey(Schema.Int) })),
        })),
        idleSelection: Schema.optionalKey(SelectionSchema) }).pipe(Schema.toStandardSchemaV1),
    },
    submit: {
      input: Schema.Struct({ sessionID: Schema.String, requestID: Schema.String, prompt: PromptSchema, selection: SelectionSchema }).pipe(Schema.toStandardSchemaV1),
      output: SnapshotSchema.pipe(Schema.toStandardSchemaV1),
      errors: { "queue.invalid": Schema.Struct({}).pipe(Schema.toStandardSchemaV1) },
    },
    abort: { input: Session, output: Empty },
  },
  events: {
    report: { schema: Schema.Struct({ sessionID: Schema.String, message: Schema.String, list: Schema.Boolean,
      view: Schema.optionalKey(QueueList), queuedID: Schema.optionalKey(Schema.String) }).pipe(Schema.toStandardSchemaV1) },
    changed: { schema: Session },
    carry: { schema: Schema.Struct({ sessionID: Schema.String, destination: Schema.String }).pipe(Schema.toStandardSchemaV1) },
  },
})
