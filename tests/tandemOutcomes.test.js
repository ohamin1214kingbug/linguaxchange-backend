// Tandem Phase 2 rules (utils/tandemOutcomes.js): who is asked what after a
// call, how History labels it, postponing late, and the pause.
jest.mock('@supabase/supabase-js', () => ({ createClient: () => ({}) }))
jest.mock('../utils/mailer', () => ({ sendEmail: jest.fn() }))
jest.mock('../utils/push', () => ({ pushNotifications: jest.fn() }))

const { questionFor, statusFor, pausedUntil, isLate, checkAnswer, missedEmail } = require('../utils/tandemOutcomes')

const tandem = { id: 9, requester_id: 1, partner_id: 2 }
const START = '2026-12-02T11:00:00Z'
const call = extra => ({ starts_at: START, asked_at: '2026-12-02T12:15:00Z', outcome: null, ...extra })
const IN = '2026-12-02T11:01:00Z'

test('the question depends on who opened the video call', () => {
  const both = call({ requester_joined_at: IN, partner_joined_at: IN, outcome: 'met' })
  expect(questionFor(both, tandem, 1)).toBe('rate')
  expect(questionFor(both, tandem, 2)).toBe('rate')

  const onlyRequester = call({ requester_joined_at: IN })
  expect(questionFor(onlyRequester, tandem, 1)).toBe('came')
  expect(questionFor(onlyRequester, tandem, 2)).toBeNull() // the absent one isn't asked

  const nobody = call({})
  expect(questionFor(nobody, tandem, 1)).toBe('met')
  expect(questionFor(nobody, tandem, 2)).toBe('met')
})

test('nothing is asked before the cron asks, after you answer, or once it is settled', () => {
  expect(questionFor(call({ asked_at: null }), tandem, 1)).toBeNull()
  expect(questionFor(call({ outcome: 'met', requester_answered_at: IN }), tandem, 1)).toBeNull()
  expect(questionFor(call({ outcome: 'met', requester_answered_at: IN }), tandem, 2)).toBe('rate')
  expect(questionFor(call({ outcome: 'missed', missed_by: 2 }), tandem, 1)).toBeNull()
  expect(questionFor(call({ outcome: 'not_met' }), tandem, 1)).toBeNull()
  expect(questionFor(call({ outcome: 'postponed' }), tandem, 1)).toBeNull()
  // "We met another way" turns into a rating question for both.
  expect(questionFor(call({ outcome: 'met_other', requester_joined_at: IN }), tandem, 2)).toBe('rate')
})

test('History labels a call from each partner\'s side', () => {
  const now = new Date('2026-12-03T00:00:00Z')
  expect(statusFor(call({ outcome: 'missed', missed_by: 2 }), tandem, 1, now)).toBe('partner_missed')
  expect(statusFor(call({ outcome: 'missed', missed_by: 2 }), tandem, 2, now)).toBe('you_missed')
  expect(statusFor(call({ outcome: 'postponed', postponed_by: 1 }), tandem, 1, now)).toBe('postponed')
  expect(statusFor(call({ outcome: 'postponed', postponed_by: 1, missed_by: 1 }), tandem, 1, now)).toBe('you_postponed_late')
  expect(statusFor(call({ outcome: 'postponed', postponed_by: 1, missed_by: 1 }), tandem, 2, now)).toBe('postponed')
  expect(statusFor(call({ outcome: 'met' }), tandem, 2, now)).toBe('met')
  expect(statusFor(call({}), tandem, 1, now)).toBe('pending')
  expect(statusFor(call({ starts_at: '2026-12-09T11:00:00Z' }), tandem, 1, now)).toBe('upcoming')
})

test('postponing less than 1 hour before is late', () => {
  const now = new Date('2026-12-02T10:00:00Z')
  expect(isLate('2026-12-02T10:59:00Z', now)).toBe(true)
  expect(isLate('2026-12-02T11:00:00Z', now)).toBe(false)
  expect(isLate('2026-12-03T11:00:00Z', now)).toBe(false)
})

test('a pause only counts while it lasts', () => {
  const now = new Date('2026-12-03T00:00:00Z')
  expect(pausedUntil({ tandem_paused_until: '2026-12-17T00:00:00Z' }, now)).toBe('2026-12-17T00:00:00.000Z')
  expect(pausedUntil({ tandem_paused_until: '2026-12-01T00:00:00Z' }, now)).toBeNull()
  expect(pausedUntil({ tandem_paused_until: null }, now)).toBeNull()
  expect(pausedUntil(null, now)).toBeNull()
})

test('only the answers that fit the question are accepted', () => {
  expect(checkAnswer('rate', { answer: 'rate', rating: 5 })).toBeNull()
  expect(checkAnswer('rate', { answer: 'rate', rating: 0 })).toBe('Pick 1 to 5 stars')
  expect(checkAnswer('rate', { answer: 'rate', rating: 3.5 })).toBe('Pick 1 to 5 stars')
  expect(checkAnswer('came', { answer: 'rate', rating: 4 })).toBe('Answer the question first')
  // Only the one who was there can say the other didn't come.
  expect(checkAnswer('came', { answer: 'missed' })).toBeNull()
  expect(checkAnswer('met', { answer: 'missed' })).not.toBeNull()
  expect(checkAnswer('rate', { answer: 'missed' })).not.toBeNull()
  expect(checkAnswer('came', { answer: 'met_other' })).toBeNull()
  expect(checkAnswer('met', { answer: 'not_met' })).toBeNull()
  expect(checkAnswer(null, { answer: 'rate', rating: 5 })).toBe('Nothing to answer for this call')
})

test('the missed-call email says how close the pause is', () => {
  const lucas = { first_name: 'Lucas', timezone: 'Europe/Paris' }
  const daniel = { first_name: 'Daniel', timezone: 'Europe/Madrid' }
  const first = missedEmail(lucas, daniel, START, 1, 9)
  expect(first.subject).toBe('You missed your tandem with Daniel')
  expect(first.text).toContain('1st missed tandem')
  expect(missedEmail(lucas, daniel, START, 2, 9).text).toContain('paused for you for 14 days')
})
