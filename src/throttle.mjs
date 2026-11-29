import { CLIENT_REJECTED_FLOOR_MS, RATE_LIMIT_BASE_MS, RATE_LIMIT_CAP_MS } from "./context.mjs"

const PENALTY_REASONS = new Set(["rate-limited", "upstream", "client-rejected"])

export function createThrottle({
  minimumGapMs = 0,
  penaltyBaseMs = RATE_LIMIT_BASE_MS,
  penaltyCapMs = RATE_LIMIT_CAP_MS,
  clientRejectedFloorMs = CLIENT_REJECTED_FLOOR_MS,
  now = () => Date.now(),
  sleep,
  random = Math.random,
} = {}) {
  const wait = sleep || ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)))
  let chain = Promise.resolve()
  let readyAt = 0
  let strikes = 0

  const take = () => {
    const turn = chain.then(async () => {
      const remaining = Math.max(0, readyAt - now())
      if (remaining > 0) await wait(remaining)
      readyAt = now() + Math.max(0, minimumGapMs)
    })
    chain = turn.catch(() => {})
    return turn
  }

  take.coolDown = (milliseconds) => {
    const duration = Number.isFinite(milliseconds) && milliseconds > 0 ? milliseconds : 0
    readyAt = Math.max(readyAt, now() + duration)
    return Math.max(0, readyAt - now())
  }

  take.penalise = (reason = "") => {
    if (!PENALTY_REASONS.has(reason)) return 0
    strikes += 1
    const exponential = Math.min(penaltyBaseMs * 2 ** (strikes - 1), penaltyCapMs)
    const floor = reason === "client-rejected" ? clientRejectedFloorMs : 0
    const base = Math.max(exponential, floor)
    const jittered = Math.round(base + random() * base)
    readyAt = Math.max(readyAt, now() + jittered)
    return jittered
  }

  take.recover = () => {
    strikes = 0
  }

  take.readyInMs = () => Math.max(0, readyAt - now())

  take.strikes = () => strikes

  return take
}
