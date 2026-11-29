export function createThrottle({ minimumGapMs = 0, cooldownMs = 0, now = () => Date.now(), sleep } = {}) {
  const wait = sleep || ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)))
  let chain = Promise.resolve()
  let readyAt = 0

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
    const duration = Number.isFinite(milliseconds) && milliseconds > 0 ? milliseconds : Math.max(0, cooldownMs)
    readyAt = Math.max(readyAt, now() + duration)
    return Math.max(0, readyAt - now())
  }

  take.readyInMs = () => Math.max(0, readyAt - now())

  return take
}
