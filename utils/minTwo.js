// "Call it off if fewer than 2 students have joined 24 hours before"
// (owner-approved sample, 2026-12-04). 9 of the 13 sessions in the 30 days
// before had nobody, and a teacher alone in an empty room rarely posts
// again. For classes posted with min_two, each session is checked once,
// about 24 hours before it starts: under 2 confirmed students and it is
// cancelled, whoever joined gets their banana back, and teacher and students
// get an email. Sessions posted less than 24 hours ahead are never checked.
const { createClient } = require('@supabase/supabase-js')
const { sendEmail } = require('./mailer')
const { renderEmail } = require('./emailTemplate')
const { FRONTEND_URL } = require('./frontendUrl')
const { recordCreditTransaction } = require('./creditLedger')
const { countFor, bestText } = require('./freeTimes')
const { LANGUAGE_NAMES } = require('./classAlerts')

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY)
const DAY = 24 * 60 * 60 * 1000

const when = (iso, tz) => new Intl.DateTimeFormat('en-GB', {
  timeZone: tz || 'Europe/Madrid', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
}).format(new Date(iso))

// Pure. Should this session be called off? Only when it was posted more than
// a day ahead (else nobody had time to join).
function shouldCallOff({ sessionDate, classCreatedAt, joined }) {
  return new Date(sessionDate) - new Date(classCreatedAt) > DAY && joined < 2
}

// Pure. The two emails.
function teacherEmail({ firstName, title, at, joined, langName, best }) {
  return {
    subject: `'${title}' is called off: fewer than 2 students`,
    ...renderEmail({
      heading: 'Your class tomorrow is called off',
      paragraphs: [
        `Hi ${firstName || 'there'}, ${joined === 0 ? 'nobody had' : 'only 1 student had'} joined "${title}" (${at}) by 24 hours before, so we called it off as you chose. Nobody will be waiting in the room.`,
        best ? `${langName} learners are most often free on ${best}. Want to try again?` : 'Want to try another time?',
      ],
      button: { label: 'Post it again', url: `${FRONTEND_URL}/classes/create` },
      footnote: 'You chose "call it off if fewer than 2 students" when you posted it.',
    }),
  }
}
function studentEmail({ firstName, title, at, teacherName, langName, code }) {
  return {
    subject: `'${title}' is called off: your banana is back`,
    ...renderEmail({
      heading: 'Your class tomorrow is called off',
      paragraphs: [
        `Hi ${firstName || 'there'}, "${title}" (${at}) needed at least 2 students and only you had joined, so it won't happen. Your banana is back in your account.`,
        `We told ${teacherName || 'the teacher'} when ${langName} learners are free, so a new date may come soon. You can also ask for a class at a time that suits you.`,
      ],
      button: { label: `See ${langName} classes`, url: `${FRONTEND_URL}/classes?language=${code}` },
    }),
  }
}

async function runMinTwo(now = new Date()) {
  const { data: sessions, error } = await supabase.from('class_sessions')
    .select('id, session_date, classes!inner(id, title, language_code, teacher_id, created_at, min_two, status)')
    .eq('status', 'scheduled').is('min_checked_at', null).eq('classes.min_two', true)
    .gt('session_date', now.toISOString()).lte('session_date', new Date(now.getTime() + DAY).toISOString())
  if (error) { console.error('[MIN_TWO]', error.message); return 0 }
  let calledOff = 0
  for (const s of sessions || []) {
    const cls = s.classes
    const { data: claimed } = await supabase.from('class_sessions').update({ min_checked_at: now.toISOString() })
      .eq('id', s.id).is('min_checked_at', null).select('id')
    if (!claimed?.length || cls.status === 'cancelled') continue
    const { data: bookings } = await supabase.from('class_enrollments')
      .select('id, user_id, users(email, first_name, timezone)').eq('class_session_id', s.id).eq('status', 'confirmed')
    if (!shouldCallOff({ sessionDate: s.session_date, classCreatedAt: cls.created_at, joined: (bookings || []).length })) continue

    await supabase.from('class_sessions').update({ status: 'cancelled', called_off_for_min: true }).eq('id', s.id)
    calledOff++
    const { data: teacher } = await supabase.from('users').select('email, first_name, timezone').eq('id', cls.teacher_id).single()
    const langName = LANGUAGE_NAMES[cls.language_code] || cls.language_code
    for (const b of bookings || []) {
      try {
        const { data: done } = await supabase.from('class_enrollments').update({ status: 'cancelled' }).eq('id', b.id).eq('status', 'confirmed').select('id')
        if (!done?.length) continue
        const { data: balance, error: refundError } = await supabase.rpc('add_credit', { p_user_id: b.user_id, p_amount: 1 })
        if (refundError) {
          await supabase.from('class_enrollments').update({ status: 'confirmed' }).eq('id', b.id)
          throw new Error(refundError.message)
        }
        if (balance !== null) await recordCreditTransaction(supabase, { user_id: b.user_id, amount: 1, type: 'refunded', description: 'Class called off: fewer than 2 students', related_class_id: cls.id })
        await supabase.from('notifications').insert([{ user_id: b.user_id, type: 'credit_added', message: `'${cls.title}' was called off (fewer than 2 students). Your banana is back.` }])
        if (b.users?.email) await sendEmail({ to: b.users.email, ...studentEmail({ firstName: b.users.first_name, title: cls.title, at: when(s.session_date, b.users.timezone), teacherName: teacher?.first_name, langName, code: cls.language_code }) })
      } catch (e) {
        console.error('[MIN_TWO] REFUND FAILED, needs a manual refund: enrollment', b.id, e.message)
      }
    }
    if (teacher?.email) {
      const { data: learners } = await supabase.from('users').select('free_times, timezone')
        .contains('learn_languages', [cls.language_code]).is('deleted_at', null).neq('id', cls.teacher_id)
      const best = bestText(countFor((learners || []).filter(l => l.free_times?.length), teacher.timezone, now))
      await sendEmail({ to: teacher.email, ...teacherEmail({ firstName: teacher.first_name, title: cls.title, at: when(s.session_date, teacher.timezone), joined: (bookings || []).length, langName, best }) })
        .catch(e => console.error('[MIN_TWO] teacher email', e.message))
    }
  }
  return calledOff
}

module.exports = { shouldCallOff, teacherEmail, studentEmail, runMinTwo }
