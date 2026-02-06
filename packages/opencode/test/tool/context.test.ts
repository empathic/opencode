import { describe, expect, test, spyOn, mock } from "bun:test"
import { ContextTool } from "../../src/tool/context"
import { MessageV2 } from "../../src/session/message-v2"
import type { Provider } from "../../src/provider/provider"

function msg(
  role: "user" | "assistant",
  id: string,
  opts: { parentID?: string; text?: string; tools?: string[]; compaction?: boolean; excluded?: number } = {},
): MessageV2.WithParts {
  const parts: MessageV2.Part[] = []
  if (opts.text) {
    parts.push({
      id: `part-${id}-text`,
      sessionID: "s1",
      messageID: id,
      type: "text",
      text: opts.text,
    })
  }
  if (opts.compaction) {
    parts.push({
      id: `part-${id}-compaction`,
      sessionID: "s1",
      messageID: id,
      type: "compaction",
      auto: false,
    })
  }
  if (opts.tools) {
    for (const tool of opts.tools) {
      parts.push({
        id: `part-${id}-tool-${tool}`,
        sessionID: "s1",
        messageID: id,
        type: "tool",
        callID: `call-${tool}`,
        tool,
        state: {
          status: "completed",
          input: {},
          output: "done",
          title: tool,
          metadata: {},
          time: { start: 1, end: 2 },
        },
      })
    }
  }

  if (role === "user") {
    return {
      info: {
        id,
        sessionID: "s1",
        role: "user",
        excluded: opts.excluded,
        time: { created: 1 },
        agent: "default",
        model: { providerID: "test", modelID: "test" },
      },
      parts,
    }
  }
  return {
    info: {
      id,
      sessionID: "s1",
      role: "assistant",
      excluded: opts.excluded,
      time: { created: 2 },
      parentID: opts.parentID!,
      modelID: "test",
      providerID: "test",
      mode: "",
      agent: "default",
      path: { cwd: "/", root: "/" },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    parts,
  }
}

const ctx = {
  sessionID: "s1",
  messageID: "test-message",
  callID: "test-call",
  agent: "test-agent",
  abort: AbortSignal.any([]),
  messages: [] as MessageV2.WithParts[],
  metadata: () => {},
  ask: async () => {},
}

describe("tool.context", () => {
  test("list returns formatted turn summary", async () => {
    const tool = await ContextTool.init()
    const messages = [
      msg("user", "u1", { text: "Help me refactor auth" }),
      msg("assistant", "a1", { parentID: "u1", tools: ["edit", "read"] }),
      msg("user", "u2", { text: "Now add tests" }),
      msg("assistant", "a2", { parentID: "u2", tools: ["bash"] }),
    ]
    const result = await tool.execute({ action: "list" }, { ...ctx, messages })
    expect(result.output).toContain("Turn 1")
    expect(result.output).toContain("Help me refactor auth")
    expect(result.output).toContain("edit, read")
    expect(result.output).toContain("Turn 2")
    expect(result.output).toContain("Now add tests")
    expect(result.output).toContain("bash")
    expect(result.title).toBe("2 turns")
  })

  test("list shows compaction boundary", async () => {
    const tool = await ContextTool.init()
    const messages = [
      msg("user", "u1", { text: "compacted turn", compaction: true }),
      msg("assistant", "a1", { parentID: "u1" }),
    ]
    const result = await tool.execute({ action: "list" }, { ...ctx, messages })
    expect(result.output).toContain("[compaction boundary]")
  })

  test("list shows excluded turns", async () => {
    const tool = await ContextTool.init()
    const messages = [
      msg("user", "u1", { text: "excluded turn", excluded: Date.now() }),
      msg("assistant", "a1", { parentID: "u1" }),
    ]
    const result = await tool.execute({ action: "list" }, { ...ctx, messages })
    expect(result.output).toContain("[excluded]")
  })

  test("delete refuses compaction boundary turns", async () => {
    const tool = await ContextTool.init()
    const messages = [
      msg("user", "u1", { text: "compacted turn", compaction: true }),
      msg("assistant", "a1", { parentID: "u1" }),
    ]
    const result = await tool.execute({ action: "delete", turns: [1] }, { ...ctx, messages })
    expect(result.output).toContain("Cannot delete compaction boundary")
  })

  test("delete rejects out-of-range turns", async () => {
    const tool = await ContextTool.init()
    const messages = [
      msg("user", "u1", { text: "hello" }),
      msg("assistant", "a1", { parentID: "u1" }),
    ]
    const result = await tool.execute({ action: "delete", turns: [5] }, { ...ctx, messages })
    expect(result.output).toContain("out of range")
  })

  test("delete requires turns param", async () => {
    const tool = await ContextTool.init()
    const messages = [
      msg("user", "u1", { text: "hello" }),
      msg("assistant", "a1", { parentID: "u1" }),
    ]
    const result = await tool.execute({ action: "delete" }, { ...ctx, messages })
    expect(result.output).toContain("specify turn numbers")
  })

  test("single delete skips confirmation", async () => {
    const tool = await ContextTool.init()
    const ask = mock(() => Promise.resolve())
    const messages = [
      msg("user", "u1", { text: "first" }),
      msg("assistant", "a1", { parentID: "u1" }),
      msg("user", "u2", { text: "second" }),
      msg("assistant", "a2", { parentID: "u2" }),
    ]
    // will throw because Session.excludeMessage needs real storage,
    // but ask should not have been called before that point
    try {
      await tool.execute({ action: "delete", turns: [1] }, { ...ctx, messages, ask })
    } catch {}
    expect(ask).not.toHaveBeenCalled()
  })

  test("multi delete requires confirmation", async () => {
    const tool = await ContextTool.init()
    const ask = mock(() => Promise.resolve())
    const messages = [
      msg("user", "u1", { text: "first" }),
      msg("assistant", "a1", { parentID: "u1" }),
      msg("user", "u2", { text: "second" }),
      msg("assistant", "a2", { parentID: "u2" }),
    ]
    try {
      await tool.execute({ action: "delete", turns: [1, 2] }, { ...ctx, messages, ask })
    } catch {}
    expect(ask).toHaveBeenCalledTimes(1)
  })

  test("toModelMessages skips excluded messages", () => {
    const messages: MessageV2.WithParts[] = [
      msg("user", "u1", { text: "first turn" }),
      msg("assistant", "a1", { parentID: "u1", text: "response 1" }),
      msg("user", "u2", { text: "second turn", excluded: Date.now() }),
      msg("assistant", "a2", { parentID: "u2", text: "response 2", excluded: Date.now() }),
      msg("user", "u3", { text: "third turn" }),
      msg("assistant", "a3", { parentID: "u3", text: "response 3" }),
    ]
    const model = {
      id: "test",
      providerID: "test",
      api: { npm: "@ai-sdk/anthropic", id: "test" },
    } as unknown as Provider.Model
    const result = MessageV2.toModelMessages(messages, model)
    const text = JSON.stringify(result)
    expect(text).toContain("first turn")
    expect(text).not.toContain("second turn")
    expect(text).not.toContain("response 2")
    expect(text).toContain("third turn")
  })
})
