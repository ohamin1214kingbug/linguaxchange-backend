// getWeekStart/streakFromDays are pure, but the module also creates a Supabase
// client at import time — mock it out so this stays a fast, isolated unit test.
jest.mock('@supabase/supabase-js', () => ({
  createClient: () => ({})
}))

const { getWeekStart, streakFromDays, stampCard } = require('../utils/streak')

describe('getWeekStart', () => {
  test('returns the Monday of the same week for a mid-week date', () => {
    expect(getWeekStart(new Date('2026-07-22T10:00:00Z'))).toBe('2026-07-20') // Wednesday -> Monday
  })

  test('a Monday maps to itself', () => {
    expect(getWeekStart(new Date('2026-07-20T00:00:00Z'))).toBe('2026-07-20')
  })

  test('a Sunday maps to the Monday that started its week', () => {
    expect(getWeekStart(new Date('2026-07-26T23:59:00Z'))).toBe('2026-07-20')
  })
})

const day = date => ({ date, kind: 'taught' })
// Mondays of four weeks in a row: 2 Nov, 9 Nov, 16 Nov, 23 Nov 2026.
describe('streakFromDays', () => {
  const now = new Date('2026-11-25T12:00:00Z') // Wednesday of the week of 23 Nov

  test('counts weeks in a row up to this week, several days in one week count once', () => {
    const r = streakFromDays([day('2026-11-03T18:00:00Z'), day('2026-11-10T18:00:00Z'), day('2026-11-12T18:00:00Z'), day('2026-11-17T18:00:00Z'), day('2026-11-24T18:00:00Z')], now)
    expect(r).toEqual({ current: 4, longest: 4, this_week: true, at_risk: false })
  })

  test('still alive in a week with no activity yet, and flagged at risk', () => {
    const r = streakFromDays([day('2026-11-10T18:00:00Z'), day('2026-11-17T18:00:00Z')], now)
    expect(r).toEqual({ current: 2, longest: 2, this_week: false, at_risk: true })
  })

  test('back to 0 once a whole week passed with nothing (the old counter never reset)', () => {
    const r = streakFromDays([day('2026-08-25T18:00:00Z'), day('2026-09-01T18:00:00Z'), day('2026-11-10T18:00:00Z')], now)
    expect(r.current).toBe(0)
    expect(r.longest).toBe(2)
  })

  test('a gap restarts the count; future days are ignored', () => {
    const r = streakFromDays([day('2026-11-03T18:00:00Z'), day('2026-11-17T18:00:00Z'), day('2026-11-24T10:00:00Z'), day('2026-11-28T10:00:00Z')], now)
    expect(r.current).toBe(2)
    expect(r.longest).toBe(2)
  })

  test('nothing at all', () => {
    expect(streakFromDays([], now)).toEqual({ current: 0, longest: 0, this_week: false, at_risk: false })
  })
})

describe('stampCard', () => {
  const from = new Date('2026-11-30T00:00:00Z')
  const after = n => Array.from({ length: n }, (_, i) => day(`2026-12-0${i + 1}T18:00:00Z`))

  test('only classes from launch count; 3 stamps earn a banana', () => {
    const days = [day('2026-11-24T18:00:00Z'), day('2026-11-27T18:00:00Z'), ...after(2)]
    expect(stampCard(days, 0, from)).toEqual({ stamps: 2, per: 3, earned: 0, due: 0 })
    expect(stampCard(after(3), 0, from)).toEqual({ stamps: 0, per: 3, earned: 1, due: 1 })
  })

  test('what was already paid is not due again; 7 classes = 2 bananas and 1 stamp', () => {
    expect(stampCard(after(7), 2, from)).toEqual({ stamps: 1, per: 3, earned: 2, due: 0 })
    expect(stampCard(after(7), 1, from)).toEqual({ stamps: 1, per: 3, earned: 2, due: 1 })
  })
})
