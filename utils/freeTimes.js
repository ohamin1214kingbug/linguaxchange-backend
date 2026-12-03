// "When are you usually free?" (owner-approved sample, 2026-12-04). Members
// tick parts of the week, stored as keys like '1-evening' (weekday 0 =
// Monday) in their own time zone. Teachers posting a class see, per part of
// the week in their time zone, how many learners of that language are free.
const PARTS = { morning: [9, 13], afternoon: [13, 17], evening: [17, 21], night: [21, 24] }
const KEY = /^([0-6])-(morning|afternoon|evening|night)$/
const WEEK = 168

// Pure. A clean, de-duplicated list, or null when anything is not a key.
function cleanFreeTimes(keys) {
  if (!Array.isArray(keys) || keys.length > 28 || !keys.every(k => typeof k === 'string' && KEY.test(k))) return null
  return [...new Set(keys)]
}

// Pure. Minutes a time zone is ahead of UTC at `at`; 0 for a bad zone.
// ponytail: the offset of today is used for the whole week, so a learner
// and a teacher on different DST dates are an hour apart for a week or two.
function offsetMinutes(tz, at = new Date()) {
  try {
    const local = new Date(at.toLocaleString('en-US', { timeZone: tz || 'Europe/Madrid' }))
    const utc = new Date(at.toLocaleString('en-US', { timeZone: 'UTC' }))
    return Math.round((local - utc) / 60000)
  } catch { return 0 }
}

const partOf = hour => Object.keys(PARTS).find(p => hour >= PARTS[p][0] && hour < PARTS[p][1])

// Pure. learners: [{ free_times, timezone }]. Counts per key in the
// teacher's zone: a learner counts once in every part of the teacher's week
// that one of their free hours falls in.
function countFor(learners, teacherTz, at = new Date()) {
  const teacherOffset = offsetMinutes(teacherTz, at) / 60
  const counts = {}
  for (const l of learners) {
    const shift = teacherOffset - offsetMinutes(l.timezone, at) / 60
    const seen = new Set()
    for (const key of l.free_times || []) {
      const m = KEY.exec(key)
      if (!m) continue
      const [from, to] = PARTS[m[2]]
      for (let h = from; h < to; h++) {
        const w = ((Number(m[1]) * 24 + h + shift) % WEEK + WEEK) % WEEK
        const part = partOf(Math.floor(w) % 24)
        if (part) seen.add(`${Math.floor(w / 24)}-${part}`)
      }
    }
    for (const k of seen) counts[k] = (counts[k] || 0) + 1
  }
  return counts
}

const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']
// Pure. "Tuesday and Thursday evenings" style text for the top 2, or ''.
function bestText(counts) {
  const top = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 2).map(([k]) => k.split('-'))
  if (!top.length) return ''
  if (top.length === 2 && top[0][1] === top[1][1]) return `${DAYS[top[0][0]]} and ${DAYS[top[1][0]]} ${top[0][1]}s`
  return top.map(([d, p]) => `${DAYS[d]} ${p}`).join(' and ')
}

module.exports = { cleanFreeTimes, offsetMinutes, countFor, bestText, PARTS }
