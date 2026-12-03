// "When are you usually free?" and the minimum of 2 students
// (utils/freeTimes.js, utils/minTwo.js, utils/firstClassBonus.js).
jest.mock('@supabase/supabase-js', () => ({ createClient: () => ({}) }))
jest.mock('../utils/mailer', () => ({ sendEmail: jest.fn() }))
const { cleanFreeTimes, countFor, bestText } = require('../utils/freeTimes')
const { shouldCallOff, teacherEmail, studentEmail } = require('../utils/minTwo')
const { calledOff } = require('../utils/firstClassBonus')

const winter = new Date('2026-12-04T12:00:00Z')

test('only real week parts are kept', () => {
  expect(cleanFreeTimes(['1-evening', '1-evening', '6-morning'])).toEqual(['1-evening', '6-morning'])
  expect(cleanFreeTimes(['7-evening'])).toBeNull()
  expect(cleanFreeTimes('1-evening')).toBeNull()
})

test('learners are counted in the teacher\'s time zone, once per part', () => {
  const madrid = [{ free_times: ['1-evening', '3-evening'], timezone: 'Europe/Madrid' }, { free_times: ['1-evening'], timezone: 'Europe/Madrid' }]
  expect(countFor(madrid, 'Europe/Madrid', winter)).toEqual({ '1-evening': 2, '3-evening': 1 })
  // Seoul is 8 hours ahead of Madrid in December: Tue 17-21 Madrid is Wed 01-05 Seoul, outside every part.
  expect(countFor([{ free_times: ['1-evening'], timezone: 'Europe/Madrid' }], 'Asia/Seoul', winter)).toEqual({})
  // A Seoul learner free Wed morning (09-13) is Wed 01-05 Madrid: nothing; Wed evening Seoul = Wed 09-13 Madrid: morning.
  expect(countFor([{ free_times: ['2-evening'], timezone: 'Asia/Seoul' }], 'Europe/Madrid', winter)).toEqual({ '2-morning': 1 })
  expect(bestText({ '1-evening': 8, '3-evening': 7, '5-afternoon': 4 })).toBe('Tuesday and Thursday evenings')
})

test('a session is called off with under 2 students, only if posted more than a day ahead', () => {
  expect(shouldCallOff({ sessionDate: '2026-12-09T18:00:00Z', classCreatedAt: '2026-12-04T10:00:00Z', joined: 1 })).toBe(true)
  expect(shouldCallOff({ sessionDate: '2026-12-09T18:00:00Z', classCreatedAt: '2026-12-04T10:00:00Z', joined: 2 })).toBe(false)
  expect(shouldCallOff({ sessionDate: '2026-12-05T10:00:00Z', classCreatedAt: '2026-12-04T20:00:00Z', joined: 0 })).toBe(false)
  expect(teacherEmail({ firstName: 'Minji', title: 'Food', at: 'Tue 9 Dec, 19:00', joined: 1, langName: 'Korean', best: 'Tuesday and Thursday evenings' }).text)
    .toContain('Korean learners are most often free on Tuesday and Thursday evenings')
  expect(studentEmail({ firstName: 'Ana', title: 'Food', at: 'x', teacherName: 'Minji', langName: 'Korean', code: 'KO' }).text).toContain('Your banana is back')
})

test('a first-class bonus is kept when the class was called off for having under 2 students', () => {
  const now = new Date('2026-12-10T00:00:00Z')
  expect(calledOff({ status: 'approved' }, [{ session_date: '2026-12-09T18:00:00Z', status: 'cancelled', called_off_for_min: true }], now)).toBe(false)
  expect(calledOff({ status: 'approved' }, [{ session_date: '2026-12-09T18:00:00Z', status: 'cancelled' }], now)).toBe(true)
})
