const { createClient } = require('@supabase/supabase-js')

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_KEY
)

const DAY_MS = 24 * 60 * 60 * 1000
const WEEK_MS = 7 * DAY_MS

// Monday (UTC midnight) that starts the ISO week containing `date`, as 'YYYY-MM-DD'.
// UTC is used consistently app-wide so streaks don't depend on server or user timezone.
function getWeekStart(date) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()))
  const isoDay = d.getUTCDay() || 7 // Sunday (0) -> 7, so Mon=1..Sun=7
  d.setUTCDate(d.getUTCDate() - (isoDay - 1))
  return d.toISOString().slice(0, 10)
}

const shiftWeek = (week, n) => new Date(new Date(week + 'T00:00:00Z').getTime() + n * WEEK_MS).toISOString().slice(0, 10)

// Pure. The streak from the days with activity (owner, 2026-11-30): weeks in
// a row with at least one class taught or attended, computed from history
// rather than credited event by event. The old credit only fired when a
// student pressed "confirm attendance" or a whole class was marked
// completed, so the calendar showed activity every week while the streak
// stayed at 1; and a broken streak never went back to 0.
//
// A streak is still alive during a week that has no activity yet (it ends
// last week); it drops to 0 once a whole week passes with none.
function streakFromDays(days, now = new Date()) {
  const weeks = new Set((days || []).filter(d => new Date(d.date) <= now).map(d => getWeekStart(new Date(d.date))))
  const thisWeek = getWeekStart(now)
  let start = weeks.has(thisWeek) ? thisWeek : weeks.has(shiftWeek(thisWeek, -1)) ? shiftWeek(thisWeek, -1) : null
  let current = 0
  while (start && weeks.has(start)) { current++; start = shiftWeek(start, -1) }
  let longest = 0, run = 0, prev = null
  for (const w of [...weeks].sort()) {
    run = prev && shiftWeek(prev, 1) === w ? run + 1 : 1
    longest = Math.max(longest, run)
    prev = w
  }
  return { current, longest, this_week: weeks.has(thisWeek), at_risk: current > 0 && !weeks.has(thisWeek) }
}

const ended = (sessionDate, minutes, now) => new Date(sessionDate).getTime() + (minutes || 60) * 60 * 1000 <= now.getTime()

// Every class this member taught (ended, not cancelled, at least one
// student booked) or attended (ended, booking not cancelled, not marked a
// no-show), as [{ date, kind, title, class_id }], oldest first.
async function activityDays(userId, now = new Date()) {
  const [taught, attended] = await Promise.all([
    supabase.from('class_sessions')
      .select('session_date, status, classes!inner(id, title, teacher_id, duration_minutes), class_enrollments(status)')
      .eq('classes.teacher_id', userId).neq('status', 'cancelled').lte('session_date', now.toISOString()),
    supabase.from('class_enrollments')
      .select('status, no_show_at, class_sessions!inner(session_date, status, classes(id, title, duration_minutes))')
      .eq('user_id', userId).neq('status', 'cancelled').is('no_show_at', null)
      .lte('class_sessions.session_date', now.toISOString()),
  ])
  if (taught.error) throw taught.error
  if (attended.error) throw attended.error
  const days = [
    ...(taught.data || [])
      .filter(s => ended(s.session_date, s.classes.duration_minutes, now) && (s.class_enrollments || []).some(e => e.status !== 'cancelled'))
      .map(s => ({ date: s.session_date, kind: 'taught', title: s.classes.title, class_id: s.classes.id })),
    ...(attended.data || [])
      .filter(e => e.class_sessions.status !== 'cancelled' && ended(e.class_sessions.session_date, e.class_sessions.classes?.duration_minutes, now))
      .map(e => ({ date: e.class_sessions.session_date, kind: 'attended', title: e.class_sessions.classes?.title || '', class_id: e.class_sessions.classes?.id })),
  ]
  return days.sort((a, b) => new Date(a.date) - new Date(b.date))
}

// Banana stamp card (owner, 2026-11-30): every class taught to at least one
// student or attended (the same days the streak counts) adds a stamp; every
// 3 stamps pay 1 banana. Only classes from launch count, so existing history
// doesn't pay out all at once.
const STAMPS_FROM = new Date('2026-11-30T00:00:00Z')
const STAMPS_PER_BANANA = 3

// Pure. { stamps on the current card, bananas earned in all, still to pay }.
function stampCard(days, paid = 0, from = STAMPS_FROM) {
  const stamps = (days || []).filter(d => new Date(d.date) >= from).length
  const earned = Math.floor(stamps / STAMPS_PER_BANANA)
  return { stamps: stamps % STAMPS_PER_BANANA, per: STAMPS_PER_BANANA, earned, due: Math.max(0, earned - paid) }
}

// Pays any stamp bananas due. The claim on stamp_bananas (only if it still
// holds the value we read) makes it once-only, whichever page load runs it
// first. A banana that fails to land is handed back to the counter, so the
// next load retries it. Never throws.
async function payStamps(userId, days, now = new Date()) {
  try {
    if (stampCard(days).earned === 0) return { paid: 0, awarded_at: null }
    const { data: u, error } = await supabase.from('users').select('stamp_bananas, stamp_awarded_at').eq('id', userId).single()
    if (error || !u) return { paid: 0, awarded_at: null }
    const card = stampCard(days, u.stamp_bananas)
    if (!card.due) return { paid: u.stamp_bananas, awarded_at: u.stamp_awarded_at }
    const { data: claimed } = await supabase.from('users')
      .update({ stamp_bananas: card.earned, stamp_awarded_at: now.toISOString() })
      .eq('id', userId).eq('stamp_bananas', u.stamp_bananas).select('id')
    if (!claimed?.length) return { paid: u.stamp_bananas, awarded_at: u.stamp_awarded_at }
    const { grantBonus } = require('./referrals')
    let failed = 0
    for (let i = 0; i < card.due; i++) if (!(await grantBonus(userId, 'Stamp card: 3 classes'))) failed++
    if (failed) {
      await supabase.from('users').update({ stamp_bananas: card.earned - failed }).eq('id', userId)
      console.error('[STAMPS] banana not applied, will retry', userId, failed)
    }
    if (failed < card.due) {
      const rows = [{ user_id: userId, type: 'credit_added', message: '🍌 3 classes done: a free banana for you!' }]
      const { error: nErr } = await supabase.from('notifications').insert(rows)
      if (nErr) console.error('[STAMPS] notification not saved', nErr.message)
      else require('./push').pushNotifications(rows)
    }
    return { paid: card.earned - failed, awarded_at: now.toISOString() }
  } catch (e) {
    console.error('[STAMPS]', userId, e.message)
    return { paid: 0, awarded_at: null }
  }
}

// The member's streak and the days behind it. The stored columns are
// brought up to date when they differ, so the admin list and the data
// export show the same numbers.
// ponytail: two queries per profile read; store and refresh on the cron tick
// if profile reads ever get heavy.
async function loadStreak(userId, stored = null, now = new Date()) {
  const days = await activityDays(userId, now)
  const streak = streakFromDays(days, now)
  const stamps = await payStamps(userId, days, now)
  if (stored && (stored.current_streak !== streak.current || stored.longest_streak !== streak.longest)) {
    const { error } = await supabase.from('users').update({ current_streak: streak.current, longest_streak: streak.longest }).eq('id', userId)
    if (error) console.error('[STREAK] could not store', userId, error.message)
  }
  const card = stampCard(days, stamps.paid)
  return { ...streak, days, stamps: { count: card.stamps, per: card.per, awarded_at: stamps.awarded_at } }
}

module.exports = { getWeekStart, streakFromDays, activityDays, loadStreak, stampCard, STAMPS_FROM }
