const { rollLucky, LUCKY_CHANCE } = require('../utils/luckyTip')

const now = new Date('2026-12-01T12:00:00Z')

test('wins only under the chance, and only for verified phones', () => {
  expect(rollLucky({ phoneVerified: true, now, rand: LUCKY_CHANCE / 2 })).toBe(true)
  expect(rollLucky({ phoneVerified: true, now, rand: LUCKY_CHANCE })).toBe(false)
  expect(rollLucky({ phoneVerified: false, now, rand: 0 })).toBe(false)
})

test('at most one lucky banana every 60 days', () => {
  expect(rollLucky({ phoneVerified: true, lastAwardAt: '2026-11-01T12:00:00Z', now, rand: 0 })).toBe(false)
  expect(rollLucky({ phoneVerified: true, lastAwardAt: '2026-09-01T12:00:00Z', now, rand: 0 })).toBe(true)
})

test('is rare: about 1 in 40 over many rolls', () => {
  let wins = 0
  for (let i = 0; i < 40000; i++) if (rollLucky({ phoneVerified: true, now })) wins++
  expect(wins).toBeGreaterThan(700)
  expect(wins).toBeLessThan(1300)
})
