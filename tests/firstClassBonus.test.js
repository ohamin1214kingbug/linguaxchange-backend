// The first-class bonus (utils/firstClassBonus.js): who still has the
// offer, and when the banana comes back because the class was called off.
jest.mock('@supabase/supabase-js', () => ({ createClient: () => ({}) }))
jest.mock('../utils/push', () => ({ pushNotifications: jest.fn() }))

const { openOffer, calledOff } = require('../utils/firstClassBonus')

const now = new Date('2026-12-03T12:00:00Z')

test('the offer lasts 7 days from joining, for members who never posted a class', () => {
  expect(openOffer({ createdAt: '2026-12-03T10:00:00Z', bonusAt: null, classCount: 0 }, now))
    .toEqual({ until: '2026-12-10T10:00:00.000Z', days_left: 7 })
  expect(openOffer({ createdAt: '2026-11-26T13:00:00Z', bonusAt: null, classCount: 0 }, now).days_left).toBe(1) // 1 hour left
  expect(openOffer({ createdAt: '2026-11-26T11:00:00Z', bonusAt: null, classCount: 0 }, now)).toBeNull() // week over
  expect(openOffer({ createdAt: '2026-12-02T10:00:00Z', bonusAt: '2026-12-02T11:00:00Z', classCount: 1 }, now)).toBeNull()
  expect(openOffer({ createdAt: '2026-12-02T10:00:00Z', bonusAt: null, classCount: 1 }, now)).toBeNull()
  expect(openOffer({ createdAt: null, bonusAt: null, classCount: 0 }, now)).toBeNull()
})

test('the banana comes back only if the class was called off before it ever happened', () => {
  const future = { session_date: '2026-12-04T18:00:00Z', status: 'scheduled' }
  const pastHeld = { session_date: '2026-12-02T18:00:00Z', status: 'scheduled' }
  expect(calledOff({ status: 'cancelled' }, [{ ...future, status: 'cancelled' }], now)).toBe(true)
  expect(calledOff({ status: 'approved' }, [{ ...future, status: 'cancelled' }], now)).toBe(true)
  expect(calledOff({ status: 'approved' }, [future], now)).toBe(false)
  // A recurring class whose first session took place keeps its banana.
  expect(calledOff({ status: 'cancelled' }, [pastHeld, { ...future, status: 'cancelled' }], now)).toBe(false)
  // Hidden by the admin is not cancelled.
  expect(calledOff({ status: 'rejected' }, [future], now)).toBe(false)
})
