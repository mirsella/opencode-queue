import { Plugin } from "@opencode/plugin"
import { Rpc } from "@opencode/plugin/rpc"

const empty = { type: "object", properties: {}, additionalProperties: false } as const
export const TestRpc = Rpc.define({ id: "queue-port-tests", events: {}, methods: { wait: { input: empty, output: empty }, release: { input: empty, output: empty } } })
export default Plugin.define({ id: "queue-port-tests", async setup(ctx) {
  let called = Promise.withResolvers<void>(), held = Promise.withResolvers<void>()
  const rpc = await ctx.rpc.register(TestRpc, { async wait() { await called.promise; return {} }, async release() { held.resolve(); return {} } })
  const tool = await ctx.tool.transform((editor) => editor.add({
    name: "queue_test_checkpoint", description: "A deterministic checkpoint integration test", input: empty,
    options: { codemode: false }, async execute() {
      called.resolve(); await held.promise
      called = Promise.withResolvers<void>(); held = Promise.withResolvers<void>()
      return { content: "checkpoint released" }
    },
  }))
  return () => { held.resolve(); rpc.dispose(); tool.dispose() }
} })
