// Participation plans 2 and 3: the first-join bonus window and the Monday
// email (utils/firstJoinBonus.js, utils/weeklyDigest.js).
jest.mock('@supabase/supabase-js', () => ({ createClient: () => ({}) }))
jest.mock('../utils/push', () => ({ pushNotifications: jest.fn() }))
jest.mock('../utils/mailer', () => ({ sendEmail: jest.fn() }))

const { openJoinOffer, inFirstWeek } = require('../utils/firstJoinBonus')
const { isDigestTime, digestFor } = require('../utils/weeklyDigest')

test('the first-join offer lasts 7 days and counts a class held inside that week', () => {
  const now = new Date('2026-12-03T12:00:00Z')
  expect(openJoinOffer({ createdAt: '2026-12-03T10:00:00Z', bonusAt: null }, now)).toEqual({ until: '2026-12-10T10:00:00.000Z', days_left: 7 })
  expect(openJoinOffer({ createdAt: '2026-11-25T10:00:00Z', bonusAt: null }, now)).toBeNull()
  expect(openJoinOffer({ createdAt: '2026-12-02T10:00:00Z', bonusAt: '2026-12-03T09:00:00Z' }, now)).toBeNull()
  // The class's start decides, not when "I attended" was pressed.
  expect(inFirstWeek('2026-12-01T10:00:00Z', '2026-12-08T09:00:00Z')).toBe(true)
  expect(inFirstWeek('2026-12-01T10:00:00Z', '2026-12-08T11:00:00Z')).toBe(false)
  expect(inFirstWeek(null, '2026-12-02T10:00:00Z')).toBe(false)
})

test('the Monday email goes out from 09:00 Madrid time on Mondays only', () => {
  expect(isDigestTime(new Date('2026-12-07T08:00:00Z'))).toBe(true) // Mon 09:00 Madrid
  expect(isDigestTime(new Date('2026-12-07T07:59:00Z'))).toBe(false) // Mon 08:59
  expect(isDigestTime(new Date('2026-12-08T08:00:00Z'))).toBe(false) // Tuesday
})

const ana = { id: 1, first_name: 'Ana', timezone: 'Europe/Madrid', learn_languages: ['ES', 'KO'], current_streak: 3 }
const cls = extra => ({ session_date: '2026-12-09T18:00:00Z', taken: 1, cls: { language_code: 'ES', level: 'A2', title: 'Coffee chat', max_students: 3, teacher_id: 7, teacher_name: 'Lucía', ...extra } })

test('the Monday email lists classes with seats in the member\'s languages, and the rest of their week', () => {
  const email = digestFor(ana, {
    sessions: [cls(), cls({ language_code: 'DE' }), cls({ teacher_id: 1 }), { ...cls(), taken: 3 }],
    lookers: [{ id: 9, teach_languages: ['KO'] }, { id: 1, teach_languages: ['KO'] }],
    requests: [{ student_id: 4, language_code: 'KO' }, { student_id: 1, language_code: 'ES' }],
  })
  expect(email.subject).toBe('Your week: 1 class in Spanish and Korean')
  expect(email.text).toContain('Coffee chat with Lucía · 2 seats left')
  expect(email.text).not.toContain('German')
  expect(email.text).toContain('1 member who speaks Korean is looking for a tandem partner')
  expect(email.text).toContain('Someone asked for a class in Korean')
  expect(email.text).toContain('3-week streak')
})

test('no email when there is nothing to show, or nothing they learn', () => {
  expect(digestFor(ana, { sessions: [cls({ language_code: 'DE' })], lookers: [], requests: [] })).toBeNull()
  expect(digestFor({ ...ana, learn_languages: [] }, { sessions: [cls()] })).toBeNull()
})

test('new things go out once each, in the next Monday email, even in a week with nothing else', () => {
  const { newsFor } = require('../utils/whatsNew')
  const list = [{ at: '2026-12-03T19:00:00Z', title: 'Progress tab', text: 'Track it.', url: 'https://x/p' }, { at: '2026-11-01T10:00:00Z', title: 'Old', text: '', url: '' }]
  const mon = new Date('2026-12-07T08:00:00Z')
  expect(newsFor('2026-11-30T08:00:00Z', mon, list).map(n => n.title)).toEqual(['Progress tab'])
  expect(newsFor(null, mon, list).map(n => n.title)).toEqual(['Progress tab']) // never emailed: last 14 days only
  expect(newsFor('2026-12-07T08:00:00Z', new Date('2026-12-14T08:00:00Z'), list)).toEqual([]) // already told
  expect(newsFor('2026-11-30T08:00:00Z', new Date('2026-12-02T08:00:00Z'), list)).toEqual([]) // not live yet
  const email = digestFor(ana, { sessions: [], lookers: [], requests: [], news: [list[0]] })
  expect(email.text).toContain('✨ New on GongbuLeng: Progress tab. Track it.')
  expect(email.text).toContain('Take a look: https://x/p')
})
