import z from "zod"
import { Tool } from "./tool"
import { Session } from "../session"
import { MessageV2 } from "../session/message-v2"
import DESCRIPTION from "./context.txt"

interface Turn {
  number: number
  user: MessageV2.WithParts
  assistants: MessageV2.WithParts[]
  compaction: boolean
  excluded: boolean
}

function turns(messages: MessageV2.WithParts[]): Turn[] {
  const result: Turn[] = []
  let number = 0
  for (const msg of messages) {
    if (msg.info.role !== "user") continue
    number++
    const compaction = msg.parts.some((p) => p.type === "compaction")
    const assistants = messages.filter((m) => m.info.role === "assistant" && m.info.parentID === msg.info.id)
    result.push({
      number,
      user: msg,
      assistants,
      compaction,
      excluded: !!msg.info.excluded,
    })
  }
  return result
}

function describe(turn: Turn) {
  const text = turn.user.parts
    .filter((p) => p.type === "text")
    .map((p) => (p as MessageV2.TextPart).text)
    .join(" ")
  const preview = text.length > 100 ? text.slice(0, 100) + "..." : text
  const tools = turn.assistants
    .flatMap((a) => a.parts)
    .filter((p) => p.type === "tool")
    .map((p) => (p as MessageV2.ToolPart).tool)
  const unique = [...new Set(tools)]
  const parts = [`Turn ${turn.number}: ${preview || "(no text)"}`]
  if (unique.length) parts.push(`  tools: ${unique.join(", ")}`)
  if (turn.compaction) parts.push("  [compaction boundary]")
  if (turn.excluded) parts.push("  [excluded]")
  return parts.join("\n")
}

export const ContextTool = Tool.define("context", {
  description: DESCRIPTION,
  parameters: z.object({
    action: z.enum(["list", "delete"]),
    turns: z.array(z.number()).optional(),
  }),
  async execute(params, ctx) {
    const all = turns(ctx.messages)

    if (params.action === "list") {
      const lines = all.map(describe)
      return {
        title: `${all.length} turns`,
        output: lines.join("\n\n"),
        metadata: { excluded: [] as number[] },
      }
    }

    if (!params.turns?.length) {
      return {
        title: "no turns specified",
        output: "Please specify turn numbers to delete. Use action: 'list' to see available turns.",
        metadata: { excluded: [] as number[] },
      }
    }

    const invalid = params.turns.filter((n) => n < 1 || n > all.length)
    if (invalid.length) {
      return {
        title: "invalid turns",
        output: `Turn numbers out of range: ${invalid.join(", ")}. Valid range is 1-${all.length}.`,
        metadata: { excluded: [] as number[] },
      }
    }

    const selected = params.turns.map((n) => all[n - 1])
    const blocked = selected.filter((t) => t.compaction)
    if (blocked.length) {
      return {
        title: "cannot delete compaction boundary",
        output: `Cannot delete compaction boundary turns: ${blocked.map((t) => t.number).join(", ")}. These anchor conversation history.`,
        metadata: { excluded: [] as number[] },
      }
    }

    const descriptions = selected.map(describe)
    if (selected.length > 1) {
      await ctx.ask({
        permission: "context",
        patterns: descriptions,
        always: [],
        metadata: { turns: params.turns },
      })
    }

    for (const turn of selected) {
      await Session.excludeMessage({
        sessionID: ctx.sessionID,
        messageID: turn.user.info.id,
      })
      for (const assistant of turn.assistants) {
        await Session.excludeMessage({
          sessionID: ctx.sessionID,
          messageID: assistant.info.id,
        })
      }
    }

    // self-delete: exclude the current turn's user message
    // (the assistant message is in-flight so its excluded flag would be
    // overwritten by the processor — toModelMessages and the UI derive
    // assistant exclusion from the parent user message instead)
    const last = ctx.messages.findLast((m) => m.info.role === "user")
    if (last) {
      await Session.excludeMessage({
        sessionID: ctx.sessionID,
        messageID: last.info.id,
      })
    }

    return {
      title: `excluded ${selected.length} turn${selected.length > 1 ? "s" : ""}`,
      output: `Excluded turns: ${params.turns.join(", ")}\n\n${descriptions.join("\n\n")}`,
      metadata: { excluded: params.turns },
    }
  },
})
