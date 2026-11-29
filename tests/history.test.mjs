import assert from "node:assert/strict"
import { test } from "node:test"
import { CONTEXT_BUDGET_CHARS, MAX_MESSAGE_CHARS } from "../src/context.mjs"
import {
  buildHistory,
  clipText,
  foldSystemIntoFirstUser,
  mergeAdjacent,
  partsFromMessages,
  textOfContent,
  toDuckMessages,
  trimParts,
} from "../src/history.mjs"

const IMAGE_PART = { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }

function textOf(part) {
  return part.content.map((content) => content.text).join("")
}

test("textOfContent: strings, parts, tool calls, file parts, objects", () => {
  assert.equal(textOfContent("hello"), "hello")
  assert.equal(textOfContent(42), "42")
  assert.equal(textOfContent([{ type: "text", text: "a" }, { type: "input_text", text: "b" }]), "a\nb")
  assert.equal(textOfContent([{ type: "output_text", text: "c" }]), "c")
  assert.equal(
    textOfContent([{ type: "tool_call", tool_call: { name: "bash", arguments: '{"cmd":"ls"}' } }]),
    '[调用工具 bash：{"cmd":"ls"}]',
  )
  assert.equal(textOfContent([{ type: "file", file: { filename: "a.pdf" } }]), "")
  assert.equal(textOfContent({ text: "obj" }), "obj")
  assert.equal(textOfContent({ content: [{ type: "text", text: "nested" }] }), "nested")
  assert.equal(textOfContent(null), "")
  assert.equal(textOfContent(undefined), "")
})

test("partsFromMessages: roles normalise, tool results are marked, empty turns drop", () => {
  const parts = partsFromMessages([
    { role: "developer", content: "rules" },
    { role: "user", content: "hi" },
    { role: "tool", content: "result" },
    { role: "assistant", content: "", tool_calls: [{ function: { name: "f", arguments: "{}" } }] },
    { role: "user", content: "" },
  ])
  assert.deepEqual(
    parts.map((part) => part.role),
    ["system", "user", "user", "assistant"],
  )
  assert.match(parts[2].text, /^\[工具结果\]/)
  assert.match(parts[3].text, /调用工具 f/)
  assert.equal(parts.every((part) => typeof part.text === "string"), true)
})

test("system turns fold into the first user turn", () => {
  const folded = foldSystemIntoFirstUser([
    { role: "system", text: "be brief", images: 0, files: 0 },
    { role: "system", text: "answer in Chinese", images: 0, files: 0 },
    { role: "user", text: "hello", images: 0, files: 0 },
    { role: "assistant", text: "hi", images: 0, files: 0 },
  ])
  assert.equal(folded.length, 2, "both system turns disappear")
  assert.equal(folded[0].role, "user")
  assert.equal(folded[0].text, "be brief\n\nanswer in Chinese\n\nhello")
  assert.equal(folded[1].role, "assistant")
})

test("a system-only request becomes one user turn, not zero", () => {
  const folded = foldSystemIntoFirstUser([{ role: "system", text: "only rules", images: 0, files: 0 }])
  assert.equal(folded.length, 1)
  assert.equal(folded[0].role, "user")
  assert.equal(folded[0].text, "only rules")
})

test("no system turn means the list is only copied", () => {
  const parts = [{ role: "user", text: "a", images: 0, files: 0 }]
  const folded = foldSystemIntoFirstUser(parts)
  assert.deepEqual(folded, parts)
  assert.notEqual(folded, parts, "the copy must not alias the input")
})

test("adjacent turns of the same role merge, images and files add up", () => {
  const merged = mergeAdjacent([
    { role: "user", text: "a", images: 1, files: 0 },
    { role: "user", text: "b", images: 1, files: 1 },
    { role: "assistant", text: "c", images: 0, files: 0 },
  ])
  assert.equal(merged.length, 2)
  assert.equal(merged[0].text, "a\n\nb")
  assert.equal(merged[0].images, 2)
  assert.equal(merged[0].files, 1)
})

test("buildHistory: multi-turn keeps the order and uses text parts", () => {
  const { history, characters } = buildHistory([
    { role: "user", content: "first" },
    { role: "assistant", content: "answer" },
    { role: "user", content: [{ type: "text", text: "second" }] },
  ])
  assert.deepEqual(
    history.map((message) => message.role),
    ["user", "assistant", "user"],
  )
  assert.deepEqual(history[0].content, [{ type: "text", text: "first" }])
  assert.equal(textOf(history[2]), "second")
  assert.equal(characters, "first".length + "answer".length + "second".length)
})

test("buildHistory: images degrade to a note and never become an upload", () => {
  const { history, notes } = buildHistory([
    { role: "user", content: [{ type: "text", text: "look at this" }, IMAGE_PART] },
  ])
  assert.equal(history.length, 1)
  assert.match(textOf(history[0]), /look at this/)
  assert.match(textOf(history[0]), /图片已省略/)
  assert.equal(notes.length, 1)
  assert.match(notes[0], /dropped 1 image part/)
  assert.deepEqual(history[0].content.map((part) => part.type), ["text"])
})

test("buildHistory: several images and file parts are counted in the note", () => {
  const { history, notes } = buildHistory([
    {
      role: "user",
      content: [
        { type: "text", text: "three" },
        IMAGE_PART,
        IMAGE_PART,
        { type: "file", file: { filename: "a.pdf" } },
      ],
    },
  ])
  assert.match(textOf(history[0]), /2 张图片已省略/)
  assert.match(textOf(history[0]), /附件已省略/)
  assert.equal(notes.length, 2)
  assert.match(notes.join(" "), /dropped 2 image part/)
  assert.match(notes.join(" "), /dropped 1 file part/)
})

test("buildHistory: an empty conversation yields nothing to send", () => {
  for (const messages of [[], null, undefined, [{ role: "user", content: "" }]]) {
    const built = buildHistory(messages)
    assert.deepEqual(built.history, [], JSON.stringify(messages))
    assert.equal(built.characters, 0)
  }
})

test("clipText keeps head and tail and marks the cut", () => {
  const text = "A".repeat(100) + "B".repeat(100)
  const clipped = clipText(text, 60)
  assert.ok(clipped.length <= 60)
  assert.match(clipped, /中间省略/)
  assert.ok(clipped.startsWith("AAA"))
  assert.ok(clipped.endsWith("BBB"))
  assert.equal(clipText("short", 60), "short")
  assert.equal(clipText("anything", 0), "")
  assert.equal(clipText("anything", -5), "")
  assert.ok(clipText("x".repeat(50), 10).length <= 10)
})

test("trimParts: inside the budget nothing changes, outside it drops the oldest", () => {
  const parts = [
    { role: "user", text: "a", images: 0, files: 0 },
    { role: "assistant", text: "b", images: 0, files: 0 },
  ]
  assert.deepEqual(trimParts(parts, { budget: 1000 }), parts)

  const big = [
    { role: "assistant", text: "S".repeat(50), images: 0, files: 0 },
    { role: "user", text: "old".repeat(100), images: 0, files: 0 },
    { role: "user", text: "latest question", images: 0, files: 0 },
  ]
  const trimmed = trimParts(big, { budget: 120, maxMessage: 1000 })
  assert.equal(trimmed[trimmed.length - 1].text, "latest question", "the newest turn must survive")
  assert.ok(trimmed.length < big.length)
})

test("trimParts: one oversized message is clipped, not dropped", () => {
  const trimmed = trimParts([{ role: "user", text: "x".repeat(500), images: 0, files: 0 }], {
    budget: 100,
    maxMessage: 120,
  })
  assert.equal(trimmed.length, 1)
  assert.ok(trimmed[0].text.length <= 200, "a single oversized turn is clipped to the room left")
})

test("buildHistory: a single huge turn stays under the limits", () => {
  const { history, characters } = buildHistory([{ role: "user", content: "x".repeat(MAX_MESSAGE_CHARS * 4) }])
  assert.ok(history.length === 1)
  assert.ok(characters <= CONTEXT_BUDGET_CHARS)
  assert.ok(textOf(history[0]).length <= MAX_MESSAGE_CHARS)
})

test("toDuckMessages always produces one text part per turn", () => {
  const messages = toDuckMessages([{ role: "user", text: "a", images: 0, files: 0 }])
  assert.deepEqual(messages, [{ role: "user", content: [{ type: "text", text: "a" }] }])
})
