// What happens once a member counts as verified: their banana account opens
// with the starting bananas. Shared by the phone step (routes/auth.js
// /add-phone) and the admin's "Verify by hand" for countries our SMS can't
// reach (routes/admin.js; Twilio stopped delivering to Cuba on 2025-09-15).
const { createClient } = require('@supabase/supabase-js')
const { sendEmail } = require('./mailer')
const { renderEmail } = require('./emailTemplate')
const { FRONTEND_URL } = require('./frontendUrl')
const { grantSurveyBanana } = require('./surveyBanana')

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY)

// Enough to attend a few classes before a new user hits 0 and needs to
// teach (or buy, once that exists) to keep participating.
const SIGNUP_CREDIT_GRANT = 3

// Both sign-up paths send this. Until 2026-11 only Google sign-ups did.
function sendWelcomeEmail({ email, first_name }) {
  return sendEmail({
    to: email,
    subject: 'Welcome to GongbuLeng!',
    ...renderEmail({
      heading: `Welcome, ${first_name}!`,
      paragraphs: [
        `You start with ${SIGNUP_CREDIT_GRANT} bananas. Joining a class costs 1, and you earn 1 for every student who attends a class you teach.`,
        'Join a class, ask for the one you want, or teach your own language: your classes go live as soon as you post them.',
      ],
      button: { label: 'Browse classes', url: `${FRONTEND_URL}/classes` },
    }),
  })
}

// Opens the banana account once. Returns the bananas granted: 0 if the
// account already existed (or a second request got there first), else the
// starting bananas plus a survey banana that was waiting for it.
async function openBananaAccount(userId) {
  const { data: existing } = await supabase.from('credits').select('user_id').eq('user_id', userId).maybeSingle()
  if (existing) return 0
  const { error } = await supabase.from('credits').insert([{ user_id: userId, balance: SIGNUP_CREDIT_GRANT }])
  if (error) return 0
  const survey = await grantSurveyBanana(userId).catch(() => 'none')
  return SIGNUP_CREDIT_GRANT + (survey === 'granted' ? 1 : 0)
}

module.exports = { SIGNUP_CREDIT_GRANT, sendWelcomeEmail, openBananaAccount }
