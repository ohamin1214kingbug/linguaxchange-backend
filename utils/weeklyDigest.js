// "Your week on GongbuLeng" (participation plan 3; owner-approved sample
// 2026-12-03): on Mondays from 09:00 Madrid time, each member learning a
// language gets one email with this week's classes in their languages
// (with seats left), tandem partners looking, open class requests, and
// their streak, plus "✨ New on GongbuLeng" lines (utils/whatsNew.js).
// Nothing to show = no email. Opt-out in Settings
// (notification_preferences.weekly_digest). English, like every email.
const { createClient } = require('@supabase/supabase-js')
const { sendEmail } = require('./mailer')
const { renderEmail } = require('./emailTemplate')
const { FRONTEND_URL } = require('./frontendUrl')
const { LANGUAGE_NAMES } = require('./classAlerts')
const { teachLangs } = require('./profileFields')
const { newsFor } = require('./whatsNew')

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY)

const DAY = 24 * 60 * 60 * 1000
const MAX_CLASSES = 5
// ponytail: up to 40 emails per cron run (every 5-10 minutes), so 70
// members take two runs; raise it if Monday mornings run long.
const BATCH = 40
const FLAGS = { KO: '🇰🇷', ES: '🇪🇸', DE: '🇩🇪', EN: '🇬🇧', PT: '🇧🇷', FR: '🇫🇷', IT: '🇮🇹', ZH: '🇨🇳', JA: '🇯🇵' }
const name = code => LANGUAGE_NAMES[code] || code
const joinNames = names => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`)

// Pure. Is it Monday, 09:00 or later, in Madrid?
function isDigestTime(now = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Madrid', weekday: 'short', hour: 'numeric', hourCycle: 'h23' })
    .formatToParts(now).map(p => [p.type, p.value]))
  return parts.weekday === 'Mon' && Number(parts.hour) >= 9
}

const when = (iso, tz) => new Intl.DateTimeFormat('en-GB', {
  timeZone: tz || 'Europe/Madrid', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
}).format(new Date(iso))

// Pure. The email for one member, or null when there's nothing to show.
// sessions: [{ session_date, taken, cls: { language_code, level, title, max_students, teacher_id, teacher_name } }]
// lookers: tandem-open members [{ id, teach_language, teach_languages }]
// requests: open class requests [{ student_id, language_code }]
// news: whatsNew entries this member hasn't had [{ title, text, url }]
function digestFor(user, { sessions = [], lookers = [], requests = [], news = [] }) {
  const learn = (user.learn_languages || []).filter(Boolean)
  if (!learn.length) return null
  const classes = sessions
    .filter(s => learn.includes(s.cls.language_code) && s.cls.teacher_id !== user.id && s.cls.max_students - (s.taken || 0) > 0)
    .sort((a, b) => new Date(a.session_date) - new Date(b.session_date))
    .slice(0, MAX_CLASSES)
  const others = lookers.filter(p => p.id !== user.id && teachLangs(p).some(l => learn.includes(l)))
  const tandemLangs = learn.filter(l => others.some(p => teachLangs(p).includes(l)))
  const asked = requests.filter(r => r.student_id !== user.id && learn.includes(r.language_code))
  if (!classes.length && !others.length && !asked.length && !news.length) return null

  const langs = joinNames(learn.map(name))
  const paragraphs = [`Hi ${user.first_name || 'there'}, here's what's on this week in ${langs}.`]
  for (const n of news) paragraphs.push(`✨ New on GongbuLeng: ${n.title}. ${n.text}`)
  if (others.length) paragraphs.push(`🤝 ${others.length} ${others.length === 1 ? 'member who speaks' : 'members who speak'} ${joinNames(tandemLangs.map(name))} ${others.length === 1 ? 'is' : 'are'} looking for a tandem partner.`)
  if (asked.length) {
    const askedLangs = [...new Set(asked.map(r => name(r.language_code)))]
    paragraphs.push(`🙋 ${asked.length === 1 ? 'Someone asked' : `${asked.length} members asked`} for a class in ${joinNames(askedLangs)}: +1 it so a teacher sees it.`)
  }
  if (user.current_streak > 0) paragraphs.push(`🔥 You're on a ${user.current_streak}-week streak: join one class this week to keep it.`)
  if (classes.length) paragraphs.push('Classes this week in your languages:')
  const box = classes.length ? classes.map(s => {
    const left = s.cls.max_students - (s.taken || 0)
    return [`${when(s.session_date, user.timezone)} ·`,
      `${FLAGS[s.cls.language_code] || ''} ${name(s.cls.language_code)} ${s.cls.level || ''} · ${s.cls.title}${s.cls.teacher_name ? ` with ${s.cls.teacher_name}` : ''} · ${left} ${left === 1 ? 'seat' : 'seats'} left`]
  }) : undefined

  return {
    subject: classes.length ? `Your week: ${classes.length} ${classes.length === 1 ? 'class' : 'classes'} in ${langs}` : 'Your week on GongbuLeng',
    ...renderEmail({
      heading: 'Your week on GongbuLeng',
      paragraphs,
      box,
      button: classes.length ? { label: "See this week's classes", url: `${FRONTEND_URL}/classes` }
        : others.length || !news.length ? { label: 'Find a tandem partner', url: `${FRONTEND_URL}/tandem` }
          : { label: 'Take a look', url: news[0].url },
      footnote: `You get this every Monday because you're learning ${langs}. Turn it off in Settings.`,
    }),
  }
}

// What everyone's email is built from, read once per run.
async function loadWeek(now) {
  const to = new Date(now.getTime() + 7 * DAY).toISOString()
  const [{ data: sessions }, { data: lookers }, { data: requests }] = await Promise.all([
    supabase.from('class_sessions').select('id, session_date, classes!inner(id, language_code, level, title, max_students, teacher_id, status)')
      .eq('status', 'scheduled').gt('session_date', now.toISOString()).lte('session_date', to)
      .not('classes.status', 'in', '(cancelled,rejected)'),
    supabase.from('users').select('id, teach_language, teach_languages').eq('tandem_open', true).is('deleted_at', null),
    supabase.from('class_requests').select('student_id, language_code').is('fulfilled_class_id', null).gt('expires_at', now.toISOString()),
  ])
  const rows = sessions || []
  const ids = rows.map(s => s.id)
  const teacherIds = [...new Set(rows.map(s => s.classes.teacher_id))]
  const [{ data: enrolled }, { data: teachers }] = await Promise.all([
    ids.length ? supabase.from('class_enrollments').select('class_session_id').in('class_session_id', ids).eq('status', 'confirmed') : { data: [] },
    teacherIds.length ? supabase.from('users').select('id, first_name').in('id', teacherIds) : { data: [] },
  ])
  const taken = {}
  for (const e of enrolled || []) taken[e.class_session_id] = (taken[e.class_session_id] || 0) + 1
  const teacherName = Object.fromEntries((teachers || []).map(u => [u.id, u.first_name]))
  return {
    sessions: rows.map(s => ({ session_date: s.session_date, taken: taken[s.id] || 0, cls: { ...s.classes, teacher_name: teacherName[s.classes.teacher_id] } })),
    lookers: lookers || [],
    requests: requests || [],
  }
}

// The cron: on Monday from 09:00 Madrid, send to members not sent to in the
// last 6 days. Each member is claimed (weekly_digest_sent_at) before the
// email goes, so two runs can't both send. Returns how many were sent.
async function runWeeklyDigest(now = new Date()) {
  if (!isDigestTime(now)) return 0
  const since = new Date(now.getTime() - 6 * DAY).toISOString()
  const { data: users, error } = await supabase.from('users')
    .select('id, email, first_name, timezone, learn_languages, current_streak, notification_preferences, weekly_digest_sent_at')
    .is('deleted_at', null).not('learn_languages', 'is', null)
    .or(`weekly_digest_sent_at.is.null,weekly_digest_sent_at.lt.${since}`)
    .limit(BATCH * 3)
  if (error) { console.error('[WEEKLY_DIGEST]', error.message); return 0 }
  const due = (users || []).filter(u => u.email && !u.email.endsWith('.invalid') && u.notification_preferences?.weekly_digest !== false
    && (u.learn_languages || []).some(Boolean)).slice(0, BATCH)
  if (!due.length) return 0
  const week = await loadWeek(now)
  let sent = 0
  for (const user of due) {
    const { data: claimed } = await supabase.from('users').update({ weekly_digest_sent_at: now.toISOString() })
      .eq('id', user.id).or(`weekly_digest_sent_at.is.null,weekly_digest_sent_at.lt.${since}`).select('id')
    if (!claimed?.length) continue
    const email = digestFor(user, { ...week, news: newsFor(user.weekly_digest_sent_at, now) })
    if (!email) continue
    await sendEmail({ to: user.email, ...email }).then(() => sent++).catch(e => console.error('[WEEKLY_DIGEST] email', e.message))
  }
  return sent
}

module.exports = { isDigestTime, digestFor, runWeeklyDigest }
