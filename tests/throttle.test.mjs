import assert from "node:assert/strict"
import { test } from "node:test"
import { classifyUpstream } from "../src/errors.mjs"
import { createThrottle } from "../src/throttle.mjs"

function steered(overrides = {}) {
  const state = { time: 0, waits: [] }
  const gate = createThrottle({
    minimumGapMs: 0,
    penaltyBaseMs: 1_000,
    penaltyCapMs: 5_000,
    clientRejectedFloorMs: 30_000,
    now: () => state.time,
    sleep: async (milliseconds) => {
      state.waits.push(milliseconds)
      state.time += milliseconds
    },
    random: () => 0,
    ...overrides,
  })
  return { gate, state, advance: (milliseconds) => (state.time += milliseconds) }
}

test("requests are serialised: the second one waits out the minimum gap", async () => {
  const { gate, state } = steered({ minimumGapMs: 1_000 })
  const order = []
  await Promise.all([
    gate().then(() => order.push("first")),
    gate().then(() => order.push("second")),
    gate().then(() => order.push("third")),
  ])
  assert.deepEqual(order, ["first", "second", "third"])
  assert.deepEqual(state.waits, [1_000, 1_000], "each later request waits the full gap")
  assert.equal(gate.readyInMs(), 1_000, "the last turn reserves the gap for the next caller")
})

test("a zero gap never sleeps", async () => {
  const gate = createThrottle({
    minimumGapMs: 0,
    now: () => 0,
    sleep: async () => {
      throw new Error("must not sleep")
    },
  })
  await gate()
  await gate()
})

test("coolDown blocks the next request and reports the remaining time", async () => {
  const { gate, state } = steered()
  assert.equal(gate.readyInMs(), 0)
  const remaining = gate.coolDown(4_000)
  assert.equal(remaining, 4_000)
  assert.equal(gate.readyInMs(), 4_000)
  await gate()
  assert.deepEqual(state.waits, [4_000])
  assert.equal(gate.readyInMs(), 0)
})

test("coolDown never shortens an existing cooldown", () => {
  const { gate } = steered()
  gate.coolDown(9_000)
  gate.coolDown(1_000)
  assert.equal(gate.readyInMs(), 9_000)
  gate.coolDown(0)
  assert.equal(gate.readyInMs(), 9_000)
})

test("the penalty ladder doubles, then caps", () => {
  const { gate } = steered()
  assert.equal(gate.penalise("rate-limited"), 1_000)
  assert.equal(gate.strikes(), 1)
  assert.equal(gate.penalise("rate-limited"), 2_000)
  assert.equal(gate.penalise("rate-limited"), 4_000)
  assert.equal(gate.penalise("rate-limited"), 5_000, "the cap wins over the doubled value")
  assert.equal(gate.penalise("rate-limited"), 5_000)
  assert.equal(gate.readyInMs(), 5_000)
})

test("jitter only ever lengthens the penalty", () => {
  const low = steered({ random: () => 0 })
  const high = steered({ random: () => 1 })
  assert.equal(low.gate.penalise("upstream"), 1_000)
  assert.equal(high.gate.penalise("upstream"), 2_000)
})

test("a client rejection has its own long floor", () => {
  const { gate } = steered()
  assert.equal(gate.penalise("client-rejected"), 30_000, "the floor wins over the base")
  assert.equal(gate.readyInMs(), 30_000)

  const raised = steered({ clientRejectedFloorMs: 0 })
  assert.equal(raised.gate.penalise("client-rejected"), 1_000, "a zero floor falls back to the base")
})

test("reasons outside the ladder change nothing", () => {
  const { gate } = steered()
  assert.equal(gate.penalise("challenge"), 0)
  assert.equal(gate.penalise(""), 0)
  assert.equal(gate.penalise("something-else"), 0)
  assert.equal(gate.strikes(), 0)
  assert.equal(gate.readyInMs(), 0)
  assert.equal(gate.penalise(), 0)
})

test("recover clears the strikes so the next failure starts at the base", () => {
  const { gate } = steered()
  gate.penalise("rate-limited")
  gate.penalise("rate-limited")
  assert.equal(gate.strikes(), 2)
  gate.recover()
  assert.equal(gate.strikes(), 0)
  assert.equal(gate.penalise("rate-limited"), 1_000)
})

test("a failing sleep does not jam the gate for later requests", async () => {
  let failed = false
  const { gate } = steered({
    minimumGapMs: 500,
    sleep: async () => {
      if (!failed) {
        failed = true
        throw new Error("sleep blew up")
      }
    },
  })
  await gate()
  await assert.rejects(() => gate(), /sleep blew up/)
  await gate()
})

test("every rate-limit shape from the upstream shares one ladder", () => {
  const shapes = [
    ["status 429", classifyUpstream(429, "")],
    ["status 500", classifyUpstream(500, "")],
    ["ERR_RATE_LIMIT", classifyUpstream(429, JSON.stringify({ type: "ERR_RATE_LIMIT" }))],
    ["ERR_USER_LIMIT", classifyUpstream(429, JSON.stringify({ type: "ERR_USER_LIMIT" }))],
    ["ERR_SERVICE_LIMIT", classifyUpstream(429, JSON.stringify({ type: "ERR_SERVICE_LIMIT" }))],
  ]
  for (const [label, mapped] of shapes) {
    assert.ok(["rate-limited", "upstream"].includes(mapped.retryHint), label)
    const { gate } = steered()
    assert.equal(gate.penalise(mapped.retryHint), 1_000, `${label} must enter the ladder at the base`)
    assert.equal(gate.penalise(mapped.retryHint), 2_000, `${label} must double`)
  }
})

test("a reason outside the ladder costs no cooldown", () => {
  const mapped = classifyUpstream(418, JSON.stringify({ type: "ERR_CHALLENGE" }))
  assert.equal(mapped.retryHint, undefined, "a human challenge cannot be waited out")
  const { gate } = steered()
  assert.equal(gate.penalise(mapped.retryHint), 0)
  assert.equal(gate.penalise("challenge"), 0)
  assert.equal(gate.readyInMs(), 0)
})

test("readyInMs is never negative", () => {
  const { gate, advance } = steered()
  gate.coolDown(1_000)
  advance(5_000)
  assert.equal(gate.readyInMs(), 0)
})
