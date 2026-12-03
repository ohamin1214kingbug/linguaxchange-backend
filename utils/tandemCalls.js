// Tandem calls (migrations/add_tandem_calls.sql): one row per agreed video
// call. A partner once never came to an agreed call, having only had a bell
// notification (owner, 2026-12-02). Now both partners get an email, a bell
// and a phone notification when the time is agreed, about 1 hour and about
// 10 minutes before, and "X is waiting for you" when one of them is in the
// call and the other isn't. Owner-approved samples, 2026-12-02.
const { createClient } = require('@supabase/supabase-js')
const { sendEmail } = require('./mailer')
const { renderEmail } = require('./emailTemplate')
const { FRONTEND_URL } = require('./frontendUrl')
const { pushNotifications } = require('./push')
const { formatSessionTime } = require('./classReminder')
const { teachLangs } = require('./profileFields')
const { LANGUAGE_NAMES } = require('./classAlerts')
const { TANDEM_CALL_MINUTES } = require('./tandem')
const { grantFirstJoinBonus } = require('./firstJoinBonus')

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY)

const MIN = 60 * 1000
// Same windows as the class reminders: the cron runs every 5-10 minutes, so
// a 10-minute window can't fall between two runs. "Exactly 5 minutes
// before" would need the cron every minute (owner chose 10, 2026-12-02).
const HOUR_WINDOW = [55, 65]
const SOON_WINDOW = [8, 13]
const PEOPLE = 'id, email, first_name, timezone, time_format, teach_language, teach_languages, learn_languages, deleted_at'

const cityOf = tz => String(tz || '').split('/').pop().replace(/_/g, ' ')
const clock = (iso, tz, fmt) => new Intl.DateTimeFormat('en-GB', {
  timeZone: tz || 'UTC', timeStyle: 'short', hour12: fmt ? fmt === '12h' : undefined,
}).format(new Date(iso))

// Pure. The time as `me` reads it, plus the partner's own time when they
// live in another time zone (people get the hour wrong across zones).
function callTimes(startsAt, me, other) {
  const mine = formatSessionTime(startsAt, me.timezone, me.time_format)
  const theirs = other.timezone && me.timezone && other.timezone !== me.timezone
    ? `${formatSessionTime(startsAt, other.timezone, me.time_format).display} (${cityOf(other.timezone)} time)`
    : null
  return { mine: mine.display, note: mine.note, theirs }
}

// Pure. "Spanish ⇄ Korean": what I teach them, then what they teach me.
function languagePair(me, other) {
  const name = code => LANGUAGE_NAMES[code] || code
  const give = teachLangs(me).find(l => (other.learn_languages || []).includes(l))
  const get = teachLangs(other).find(l => (me.learn_languages || []).includes(l))
  return give && get ? `${name(give)} ⇄ ${name(get)}` : null
}

// Pure. A call row still describes the tandem's current call: the tandem is
// live and its agreed time is still this one ("Meet again" can replace it).
function isCurrentCall(call, tandem) {
  return tandem?.status === 'accepted' && Boolean(tandem.agreed_time)
    && new Date(tandem.agreed_time).getTime() === new Date(call.starts_at).getTime()
}

// Pure. Whom to tell "your partner is waiting": the call has started and
// isn't over, exactly one of them opened the room, and nobody was told yet.
function waitingTarget(call, tandem, now = new Date()) {
  if (call.waiting_sent_at || !isCurrentCall(call, tandem)) return null
  const start = new Date(call.starts_at).getTime()
  if (now.getTime() < start || now.getTime() > start + TANDEM_CALL_MINUTES * MIN) return null
  const requesterIn = Boolean(call.requester_joined_at)
  if (requesterIn === Boolean(call.partner_joined_at)) return null
  return requesterIn
    ? { waitingId: tandem.requester_id, absentId: tandem.partner_id, joinedAt: call.requester_joined_at }
    : { waitingId: tandem.partner_id, absentId: tandem.requester_id, joinedAt: call.partner_joined_at }
}

// The messages. Each returns what `me` gets about a call with `other`.
const link = tandemId => `${FRONTEND_URL}/tandem/${tandemId}`

function agreedMessage(me, other, startsAt, tandemId) {
  const t = callTimes(startsAt, me, other)
  const pair = languagePair(me, other)
  return {
    subject: `Your tandem with ${other.first_name} is on: ${t.mine}`,
    bell: `📅 Your tandem with ${other.first_name} is on: ${t.mine}.`,
    email: renderEmail({
      heading: `Your tandem with ${other.first_name} is on`,
      paragraphs: [`You and ${other.first_name} agreed a time for your video call.`, t.note],
      box: [
        ['When:', `${t.mine} (your time)`],
        t.theirs && [`For ${other.first_name}:`, t.theirs],
        pair && ['Languages:', pair],
        ['Length:', `${TANDEM_CALL_MINUTES} minutes`],
      ].filter(Boolean),
      button: { label: 'Open the tandem', url: link(tandemId) },
      footnote: `We'll remind you 1 hour and 10 minutes before. Can't make it? Tell ${other.first_name} in the chat so they don't wait. The video call opens 10 minutes before the start.`,
    }),
  }
}

function hourMessage(me, other, startsAt, tandemId) {
  const t = callTimes(startsAt, me, other)
  const at = clock(startsAt, me.timezone, me.time_format)
  return {
    subject: `Your tandem with ${other.first_name} starts in 1 hour`,
    bell: `⏰ Your tandem with ${other.first_name} starts in 1 hour (${at}).`,
    email: renderEmail({
      heading: `Your tandem with ${other.first_name} starts in 1 hour`,
      paragraphs: [
        `At ${t.mine} your time${t.theirs ? ` (${t.theirs} for ${other.first_name})` : ''}.`,
        t.note,
        `Can't make it? Postpone it on the tandem page now (free until 1 hour before), so ${other.first_name} doesn't wait for you.`,
      ],
      button: { label: 'Open the tandem', url: link(tandemId) },
    }),
  }
}

function soonMessage(me, other, startsAt, tandemId) {
  return {
    subject: `Your tandem with ${other.first_name} starts in 10 minutes`,
    bell: `🎥 Your tandem with ${other.first_name} starts in 10 minutes. The video call is open.`,
    email: renderEmail({
      heading: `Your tandem with ${other.first_name} starts in 10 minutes`,
      paragraphs: [`The video call is open. Join a few minutes early so ${other.first_name} isn't waiting.`],
      button: { label: 'Join the video call', url: link(tandemId) },
    }),
  }
}

function waitingMessage(me, other, joinedAt, tandemId) {
  return {
    subject: `${other.first_name} is waiting for you in the video call`,
    bell: `👋 ${other.first_name} is waiting for you in the video call.`,
    email: renderEmail({
      heading: `${other.first_name} is waiting for you`,
      paragraphs: [`${other.first_name} joined your tandem video call at ${clock(joinedAt, me.timezone, me.time_format)}. Join now, or tell them in the chat if you can't come.`],
      button: { label: 'Join the video call', url: link(tandemId) },
    }),
  }
}

// Email + bell + phone notification to each of `toIds`. `build(me, other)`
// returns the message for `me`. Deleted members get nothing. Returns how
// many people were told.
async function tell(tandem, toIds, build) {
  const { data: people } = await supabase.from('users').select(PEOPLE).in('id', [tandem.requester_id, tandem.partner_id])
  const byId = Object.fromEntries((people || []).map(p => [p.id, p]))
  const rows = []
  for (const id of toIds) {
    const me = byId[id]
    const other = byId[id === tandem.requester_id ? tandem.partner_id : tandem.requester_id]
    if (!me || !other || me.deleted_at) continue
    const msg = build(me, other)
    rows.push({ user_id: id, type: 'tandem_time', message: msg.bell })
    if (me.email) {
      await sendEmail({ to: me.email, subject: msg.subject, ...msg.email })
        .catch(e => console.error('[TANDEM_CALL] email', e.message))
    }
  }
  if (rows.length) {
    const { error } = await supabase.from('notifications').insert(rows)
    if (error) console.error('[TANDEM_CALL] bell', error.message)
    else pushNotifications(rows)
  }
  return rows.length
}

const both = tandem => [tandem.requester_id, tandem.partner_id]

// routes/tandems.js /agree: save the call, then tell both partners.
async function startCall(tandem, startsAt) {
  // A new time agreed while another call was still to come replaces it:
  // that one is moved, not missed (utils/tandemOutcomes.js).
  await supabase.from('tandem_calls').update({ outcome: 'postponed', resolved_at: new Date().toISOString() })
    .eq('tandem_id', tandem.id).is('outcome', null).neq('starts_at', startsAt).gt('starts_at', new Date().toISOString())
  const { error } = await supabase.from('tandem_calls')
    .upsert([{ tandem_id: tandem.id, starts_at: startsAt }], { onConflict: 'tandem_id,starts_at', ignoreDuplicates: true })
  if (error) console.error('[TANDEM_CALL] save', error.message)
  return tell(tandem, both(tandem), (me, other) => agreedMessage(me, other, startsAt, tandem.id))
}

// The cron (routes/cron.js): the 1-hour and 10-minute reminders. Each call
// is claimed (reminded_*_at set where still empty) before sending, so two
// overlapping runs can't both send.
async function sendTandemReminders(now = new Date()) {
  let told = 0
  for (const [column, [from, to], build] of [
    ['reminded_hour_at', HOUR_WINDOW, hourMessage],
    ['reminded_soon_at', SOON_WINDOW, soonMessage],
  ]) {
    const { data: calls, error } = await supabase.from('tandem_calls')
      .select('id, starts_at, tandems(id, status, agreed_time, requester_id, partner_id)')
      .is(column, null)
      .gte('starts_at', new Date(now.getTime() + from * MIN).toISOString())
      .lte('starts_at', new Date(now.getTime() + to * MIN).toISOString())
    if (error) { console.error('[TANDEM_REMINDER]', error.message); continue }
    for (const call of calls || []) {
      if (!isCurrentCall(call, call.tandems)) continue
      const { data: claimed } = await supabase.from('tandem_calls')
        .update({ [column]: now.toISOString() }).eq('id', call.id).is(column, null).select('id')
      if (!claimed?.length) continue
      told += await tell(call.tandems, both(call.tandems), (me, other) => build(me, other, call.starts_at, call.tandems.id))
        .catch(e => { console.error('[TANDEM_REMINDER]', e.message); return 0 })
    }
  }
  return told
}

async function tellWaiting(call, tandem, now) {
  const target = waitingTarget(call, tandem, now)
  if (!target) return 0
  const { data: claimed } = await supabase.from('tandem_calls')
    .update({ waiting_sent_at: now.toISOString() }).eq('id', call.id).is('waiting_sent_at', null).select('id')
  if (!claimed?.length) return 0
  return tell(tandem, [target.absentId], (me, other) => waitingMessage(me, other, target.joinedAt, tandem.id))
}

const CALL_FIELDS = 'id, starts_at, waiting_sent_at, requester_joined_at, partner_joined_at'

// The cron: someone joined before the start time and is still alone once
// the call has started.
async function sendWaitingAlerts(now = new Date()) {
  const { data: calls, error } = await supabase.from('tandem_calls')
    .select(`${CALL_FIELDS}, tandems(id, status, agreed_time, requester_id, partner_id)`)
    .is('waiting_sent_at', null)
    .lte('starts_at', now.toISOString())
    .gte('starts_at', new Date(now.getTime() - TANDEM_CALL_MINUTES * MIN).toISOString())
  if (error) { console.error('[TANDEM_WAITING]', error.message); return 0 }
  let told = 0
  for (const call of calls || []) {
    told += await tellWaiting(call, call.tandems, now).catch(e => { console.error('[TANDEM_WAITING]', e.message); return 0 })
  }
  return told
}

// routes/video.js: someone opened the tandem's video room. Records the
// first time each partner joined (Phase 2's no-shows and history read it),
// and if the call has started and the other partner isn't in, tells them now.
async function recordTandemJoin(tandem, userId, now = new Date()) {
  const column = userId === tandem.requester_id ? 'requester_joined_at' : 'partner_joined_at'
  // A call agreed before tandem_calls existed has no row yet.
  await supabase.from('tandem_calls')
    .upsert([{ tandem_id: tandem.id, starts_at: tandem.agreed_time }], { onConflict: 'tandem_id,starts_at', ignoreDuplicates: true })
  await supabase.from('tandem_calls').update({ [column]: now.toISOString() })
    .eq('tandem_id', tandem.id).eq('starts_at', tandem.agreed_time).is(column, null)
  const { data: call } = await supabase.from('tandem_calls').select(CALL_FIELDS)
    .eq('tandem_id', tandem.id).eq('starts_at', tandem.agreed_time).maybeSingle()
  // Both partners in the call: it counts as a first tandem for the
  // first-join bonus (utils/firstJoinBonus.js).
  if (call?.requester_joined_at && call?.partner_joined_at) {
    for (const id of [tandem.requester_id, tandem.partner_id]) {
      await grantFirstJoinBonus(id, call.starts_at, now).catch(e => console.error('[FIRST_JOIN_BONUS]', e.message))
    }
  }
  return call ? tellWaiting(call, tandem, now) : 0
}

module.exports = {
  callTimes, languagePair, isCurrentCall, waitingTarget,
  agreedMessage, hourMessage, soonMessage, waitingMessage,
  startCall, sendTandemReminders, sendWaitingAlerts, recordTandemJoin, tell,
}
