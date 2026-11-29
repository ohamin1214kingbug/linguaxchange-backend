// Lucky tip (owner, 2026-11-30): now and then the daily "Did you know?" tip
// comes with a free banana. The server decides, never the browser, so it
// can't be faked: one roll per member per day (when the tip appears),
// phone-verified members only, at most one lucky banana every 60 days, and
// the offer waits 24 hours to be claimed. Rare on purpose ("more rarely").
const LUCKY_CHANCE = 1 / 40
const COOLDOWN_DAYS = 60
const CLAIM_HOURS = 24
const DAY_MS = 24 * 60 * 60 * 1000

// Pure. Does today's roll win? rand is Math.random() in production.
function rollLucky({ phoneVerified, lastAwardAt, now = new Date(), rand = Math.random() }) {
  if (!phoneVerified) return false
  if (lastAwardAt && now - new Date(lastAwardAt) < COOLDOWN_DAYS * DAY_MS) return false
  return rand < LUCKY_CHANCE
}

module.exports = { rollLucky, LUCKY_CHANCE, COOLDOWN_DAYS, CLAIM_HOURS }
