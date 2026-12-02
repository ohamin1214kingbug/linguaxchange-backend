// Tandem call reminders (utils/tandemCalls.js): who is told their partner
// is waiting, when a call row is still the tandem's call, and what the
// emails say. A partner once missed an agreed call (owner, 2026-12-02).
jest.mock('@supabase/supabase-js', () => ({ createClient: () => ({}) }))
jest.mock('../utils/mailer', () => ({ sendEmail: jest.fn() }))
jest.mock('../utils/push', () => ({ pushNotifications: jest.fn() }))

const { callTimes, languagePair, isCurrentCall, waitingTarget, agreedMessage, waitingMessage } = require('../utils/tandemCalls')

const daniel = { id: 1, first_name: 'Daniel', timezone: 'Europe/Madrid', teach_languages: ['ES'], learn_languages: ['KO'] }
const sofia = { id: 2, first_name: 'Sofía', timezone: 'Asia/Seoul', teach_languages: ['KO'], learn_languages: ['ES'] }
const START = '2026-12-02T11:00:00.000Z' // 12:00 in Madrid, 20:00 in Seoul
const tandem = { id: 9, status: 'accepted', agreed_time: '2026-12-02T11:00:00+00:00', requester_id: 1, partner_id: 2 }
const at = minutes => new Date(new Date(START).getTime() + minutes * 60000)

test('the partner\'s own time is shown only when they live in another time zone', () => {
  expect(callTimes(START, daniel, sofia).theirs).toMatch(/8:00|20:00/)
  expect(callTimes(START, daniel, sofia).theirs).toContain('Seoul time')
  expect(callTimes(START, daniel, { ...sofia, timezone: 'Europe/Madrid' }).theirs).toBeNull()
  expect(callTimes(START, daniel, { ...sofia, timezone: null }).theirs).toBeNull()
})

test('the language line is what I teach them, then what they teach me', () => {
  expect(languagePair(daniel, sofia)).toBe('Spanish ⇄ Korean')
  expect(languagePair(sofia, daniel)).toBe('Korean ⇄ Spanish')
  expect(languagePair(daniel, { ...sofia, learn_languages: ['DE'] })).toBeNull()
})

test('a call row only counts while it is still the tandem\'s agreed call', () => {
  expect(isCurrentCall({ starts_at: START }, tandem)).toBe(true)
  expect(isCurrentCall({ starts_at: START }, { ...tandem, status: 'ended' })).toBe(false)
  expect(isCurrentCall({ starts_at: START }, { ...tandem, agreed_time: '2026-12-05T11:00:00Z' })).toBe(false)
  expect(isCurrentCall({ starts_at: START }, { ...tandem, agreed_time: null })).toBe(false)
})

test('"your partner is waiting" goes to the one who is not in the call, once, during the call', () => {
  const call = { starts_at: START, requester_joined_at: '2026-12-02T10:58:00Z', partner_joined_at: null, waiting_sent_at: null }
  expect(waitingTarget(call, tandem, at(1))).toEqual({ waitingId: 1, absentId: 2, joinedAt: call.requester_joined_at })
  expect(waitingTarget({ ...call, requester_joined_at: null, partner_joined_at: START }, tandem, at(5)).absentId).toBe(1)
  // Joined early: nothing before the start time.
  expect(waitingTarget(call, tandem, at(-3))).toBeNull()
  // After the call is over, both in, nobody in, or already told: nothing.
  expect(waitingTarget(call, tandem, at(61))).toBeNull()
  expect(waitingTarget({ ...call, partner_joined_at: START }, tandem, at(5))).toBeNull()
  expect(waitingTarget({ ...call, requester_joined_at: null }, tandem, at(5))).toBeNull()
  expect(waitingTarget({ ...call, waiting_sent_at: START }, tandem, at(5))).toBeNull()
  expect(waitingTarget(call, { ...tandem, status: 'ended' }, at(5))).toBeNull()
})

test('the emails name the partner and give the time in both zones', () => {
  const agreed = agreedMessage(daniel, sofia, START, 9)
  expect(agreed.subject).toContain('Your tandem with Sofía is on')
  expect(agreed.email.text).toContain('(your time)')
  expect(agreed.email.text).toContain('For Sofía:')
  expect(agreed.email.text).toContain('Spanish ⇄ Korean')
  expect(agreed.email.text).toContain('/tandem/9')
  const waiting = waitingMessage(sofia, daniel, '2026-12-02T11:01:00Z', 9)
  expect(waiting.subject).toBe('Daniel is waiting for you in the video call')
  expect(waiting.email.text).toContain('20:01')
})
