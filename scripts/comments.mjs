const OPERAND_POSITION_END = new Set([
  "",
  "(",
  ",",
  "=",
  ":",
  "[",
  "!",
  "&",
  "|",
  "?",
  "{",
  "}",
  ";",
  "+",
  "-",
  "*",
  "%",
  "<",
  ">",
  "~",
  "^",
])

function lineOf(source, offset) {
  let line = 1
  for (let index = 0; index < offset; index += 1) if (source[index] === "\n") line += 1
  return line
}

function skipQuoted(source, index) {
  const quote = source[index]
  let cursor = index + 1
  while (cursor < source.length) {
    const ch = source[cursor]
    if (ch === "\\") {
      cursor += 2
      continue
    }
    if (ch === quote) return cursor + 1
    cursor += 1
  }
  return source.length
}

function skipRegex(source, index) {
  let cursor = index + 1
  let inClass = false
  while (cursor < source.length) {
    const ch = source[cursor]
    if (ch === "\n") return index + 1
    if (ch === "\\") {
      cursor += 2
      continue
    }
    if (ch === "[") inClass = true
    else if (ch === "]") inClass = false
    else if (ch === "/" && !inClass) return cursor + 1
    cursor += 1
  }
  return index + 1
}

export function commentsIn(source) {
  const comments = []
  let index = 0
  let previous = ""
  while (index < source.length) {
    const ch = source[index]
    if (ch === "/" && source[index + 1] === "/") {
      const end = source.indexOf("\n", index)
      comments.push({ line: lineOf(source, index), text: source.slice(index, end < 0 ? source.length : end) })
      index = end < 0 ? source.length : end
      continue
    }
    if (ch === "/" && source[index + 1] === "*") {
      const end = source.indexOf("*/", index + 2)
      comments.push({ line: lineOf(source, index), text: source.slice(index, end < 0 ? source.length : end + 2) })
      index = end < 0 ? source.length : end + 2
      continue
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      index = skipQuoted(source, index)
      previous = ch
      continue
    }
    if (ch === "/" && OPERAND_POSITION_END.has(previous)) {
      index = skipRegex(source, index)
      previous = "/"
      continue
    }
    if (!/\s/.test(ch)) previous = ch
    index += 1
  }
  return comments
}
