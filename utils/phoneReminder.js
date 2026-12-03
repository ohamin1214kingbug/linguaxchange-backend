// "One step left" (owner-approved sample, 2026-12-04): one email, once, to
// members who signed up but never verified a phone, a day or more after
// signing up. Without the phone step they have no bananas (utils/startMember.js
// opens the account), so they can't join a class. On 2026-12-04, 25 of 58
// Google sign-ups had stopped there. Members our SMS can't reach are told to
// write in for the admin's "Verify by hand".
const { createClient } = require('@supabase/supabase-js')
const { sendEmail } = require('./mailer')
const { renderEmail, CONTACT } = require('./emailTemplate')
const { FRONTEND_URL } = require('./frontendUrl')
const { SIGNUP_CREDIT_GRANT } = require('./startMember')

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY)

const DAY = 24 * 60 * 60 * 1000
// ponytail: 20 per cron run (every 5-10 minutes), so the first-day backlog
// of 25 takes two runs.
const BATCH = 20

// Pure.
function phoneReminderEmail({ first_name }) {
  return {
    subject: `One step left: your ${SIGNUP_CREDIT_GRANT} free bananas are waiting`,
    ...renderEmail({
      heading: `One step left, ${first_name || 'there'}!`,
      paragraphs: [
        `You signed up for GongbuLeng but haven't verified your phone yet. It takes about a minute, and then you get ${SIGNUP_CREDIT_GRANT} free bananas: enough for ${SIGNUP_CREDIT_GRANT} classes.`,
        'We ask for a phone so everyone gets the free bananas only once. Your number is never shown to other members.',
      ],
      box: [['✅', 'Join classes: 1 banana each'], ['✅', 'Teach your language and earn bananas'], ['✅', 'Find a tandem partner']],
      button: { label: 'Verify my phone', url: `${FRONTEND_URL}/auth/verify-phone` },
      footnote: `No text message arriving where you live? Write to ${CONTACT} and we'll activate your account by hand. This is the only reminder we'll send.`,
    }),
  }
}

// Pure. Who is due: unverified, signed up a day or more ago, never reminded,
// a real address, not suspended.
function isDue(u, now = new Date()) {
  return u.phone_verified === false && !u.phone_reminder_sent_at && !u.deleted_at
    && Boolean(u.email) && !u.email.endsWith('.invalid')
    && now - new Date(u.created_at) >= DAY
    && !(u.suspended_until && new Date(u.suspended_until) > now)
}

// The cron. Each member is claimed (phone_reminder_sent_at) before the email
// goes, so two runs can't both send. Returns how many were sent.
async function runPhoneReminders(now = new Date()) {
  const { data: users, error } = await supabase.from('users')
    .select('id, email, first_name, phone_verified, phone_reminder_sent_at, deleted_at, suspended_until, created_at')
    .eq('phone_verified', false).is('phone_reminder_sent_at', null).is('deleted_at', null)
    .lte('created_at', new Date(now.getTime() - DAY).toISOString())
    .limit(BATCH * 2)
  if (error) { console.error('[PHONE_REMINDER]', error.message); return 0 }
  let sent = 0
  for (const user of (users || []).filter(u => isDue(u, now)).slice(0, BATCH)) {
    const { data: claimed } = await supabase.from('users').update({ phone_reminder_sent_at: now.toISOString() })
      .eq('id', user.id).is('phone_reminder_sent_at', null).select('id')
    if (!claimed?.length) continue
    await sendEmail({ to: user.email, ...phoneReminderEmail(user) }).then(() => sent++).catch(e => console.error('[PHONE_REMINDER] email', e.message))
  }
  return sent
}

module.exports = { phoneReminderEmail, isDue, runPhoneReminders }
