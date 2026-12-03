// The one "verify your phone" reminder (utils/phoneReminder.js).
jest.mock('@supabase/supabase-js', () => ({ createClient: () => ({}) }))
jest.mock('../utils/mailer', () => ({ sendEmail: jest.fn() }))
const { isDue, phoneReminderEmail } = require('../utils/phoneReminder')

const now = new Date('2026-12-05T10:00:00Z')
const u = { email: 'a@x.com', phone_verified: false, created_at: '2026-12-03T10:00:00Z' }

test('goes once, a day after signup, only to unverified members with a real address', () => {
  expect(isDue(u, now)).toBe(true)
  expect(isDue({ ...u, created_at: '2026-12-04T12:00:00Z' }, now)).toBe(false) // under a day
  expect(isDue({ ...u, phone_reminder_sent_at: '2026-12-04T10:00:00Z' }, now)).toBe(false)
  expect(isDue({ ...u, phone_verified: true }, now)).toBe(false)
  expect(isDue({ ...u, email: 'deleted-7@gongbuleng.invalid' }, now)).toBe(false)
  expect(isDue({ ...u, suspended_until: '2026-12-10T00:00:00Z' }, now)).toBe(false)
  expect(isDue({ ...u, deleted_at: '2026-12-04T00:00:00Z' }, now)).toBe(false)
})

test('the email points to the phone step and to the by-hand route', () => {
  const e = phoneReminderEmail({ first_name: 'Ana' })
  expect(e.subject).toBe('One step left: your 3 free bananas are waiting')
  expect(e.text).toContain('Verify my phone: ')
  expect(e.text).toContain('/auth/verify-phone')
  expect(e.text).toContain("activate your account by hand")
})
