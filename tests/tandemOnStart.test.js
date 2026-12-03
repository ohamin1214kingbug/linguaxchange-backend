// New members start on the tandem list (owner, 2026-12-04); the email that
// tells them their account is active says so and how to switch it off.
jest.mock('@supabase/supabase-js', () => ({ createClient: () => ({}) }))
jest.mock('../utils/mailer', () => ({ sendEmail: jest.fn(() => Promise.resolve()) }))
const { sendEmail } = require('../utils/mailer')
const { sendWelcomeEmail, handVerifiedEmail } = require('../utils/startMember')

test('the first email tells a new member they are on the tandem list', async () => {
  await sendWelcomeEmail({ email: 'a@x.com', first_name: 'Ana' })
  expect(sendEmail.mock.calls[0][0].text).toContain('Turn off “Find me a partner”')
  expect(handVerifiedEmail({ first_name: 'Ana' }, 3).text).toContain('Turn off “Find me a partner”')
  expect(handVerifiedEmail({ first_name: 'Ana' }, 3, 'es').text).toContain('Desactiva “Buscarme un compañero”')
})
