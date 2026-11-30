import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { commentsIn } from "../scripts/comments.mjs"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")

test("the comment scanner finds line and block comments", () => {
  assert.deepEqual(commentsIn("const a = 1").length, 0)
  assert.deepEqual(commentsIn("// one\nconst a = 1").map((comment) => comment.line), [1])
  assert.deepEqual(commentsIn("/* one */\n\nconst a = 1").map((comment) => comment.line), [1])
  assert.deepEqual(commentsIn("const a =\n  2 // two\n").map((comment) => comment.line), [2])
  assert.equal(commentsIn("// tail\n/* block */").length, 2)
})

test("the scanner does not mistake string literals for comments", () => {
  assert.deepEqual(commentsIn('const accept = "*/*"').length, 0)
  assert.deepEqual(commentsIn('const accept = "text/event-stream"').length, 0)
  assert.deepEqual(commentsIn("const url = 'https://duck.ai/'").length, 0)
  assert.deepEqual(commentsIn('const both = "a // b" + "/* c */"').length, 0)
  assert.deepEqual(commentsIn("const escaped = 'it\\'s // fine'").length, 0)
  assert.deepEqual(commentsIn("const template = `see // this /* and this */`").length, 0)
})

test("the scanner does not mistake regex literals for comments", () => {
  assert.deepEqual(commentsIn("const trimmed = value.replace(/\\/+$/, \"\")").length, 0)
  assert.deepEqual(commentsIn("const slug = /^[A-Za-z0-9+/_-]+={0,2}$/.test(text)").length, 0)
  assert.deepEqual(commentsIn("const split = line.match(/\\/\\*/g)").length, 0)
  assert.deepEqual(commentsIn("if (/^data:image\\//.test(icon)) return true").length, 0)
})

test("the scanner still sees a comment that follows a string or a regex", () => {
  const source = [
    'const accept = "*/*"',
    "const slug = /^[a-z]+$/.test(name)",
    "// this one counts",
  ].join("\n")
  assert.deepEqual(commentsIn(source).map((comment) => comment.line), [3])
})

test("no source file in this repo carries a comment", () => {
  const files = ["index.mjs", ...readdirSync(join(ROOT, "src")).filter((name) => name.endsWith(".mjs")).map((name) => `src/${name}`)]
  assert.ok(files.length > 1)
  for (const rel of files) {
    const found = commentsIn(readFileSync(join(ROOT, rel), "utf8"))
    assert.deepEqual(found, [], `${rel}: ${found.map((comment) => comment.line).join(",")}`)
  }
})

test("the scanner really sees the tricky string in the upstream module", () => {
  const source = readFileSync(join(ROOT, "src/upstream.mjs"), "utf8")
  assert.ok(source.includes("https://duck.ai/chat"), "the fixture string must still be there for this test to mean anything")
  assert.deepEqual(commentsIn(source), [])
  assert.deepEqual(commentsIn(`${source}\n// a real comment\n`).map((comment) => comment.line).length, 1)
})
