// Tandem Phase 2 (migrations/add_tandem_outcomes.sql; owner-approved
// samples 2026-12-03): after each call, ask what happened and a 5-star
// rating; record who didn't come; let a partner postpone; and pause
// tandems for whoever misses too many calls.
//
// Rules (owner, 2026-12-03):
// - 15 minutes after a call ends, each partner is asked, depending on who
//   opened the video call (tandem_calls *_joined_at): both did → rate it;
//   only you did → "Did X come?"; nobody did → "Did you meet?".
// - "No, they didn't come", or 24 hours without an answer when the record
//   shows only one of them joined, counts a missed call for the other.
// - Postponing is free until 1 hour before the start; later, it counts like
//   a missed call.
// - 2 missed calls in 30 days: no tandems for 14 days.
// - Before proposing or accepting the next time with a partner, you answer
//   the question about your last call with them.
const { createClient } = require('@supabase/supabase-js')
const { renderEmail } = require('./emailTemplate')
const { FRONTEND_URL } = require('./frontendUrl')
const { sendEmail } = require('./mailer')
const { pushNotifications } = require('./push')
const { tell, callTimes } = require('./tandemCalls')
const { TANDEM_CALL_MINUTES, agreeWindowEnd } = require('./tandem')

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY)

const MIN = 60 * 1000
const DAY = 24 * 60 * MIN
const ASK_AFTER_MS = (TANDEM_CALL_MINUTES + 15) * MIN
const AUTO_RESOLVE_MS = DAY
const LATE_POSTPONE_MS = 60 * MIN
const PAUSE_AFTER = 2
const PAUSE_WINDOW_MS = 30 * DAY
const PAUSE_MS = 14 * DAY
// Only recent calls are asked about, so the first run doesn't ask about
// calls from before this existed.
const ASK_LOOKBACK_MS = 3 * DAY

const sideOf = (tandem, userId) => (userId === tandem.requester_id ? 'requester' : 'partner')
const otherSide = side => (side === 'requester' ? 'partner' : 'requester')
const idOf = (tandem, side) => tandem[`${side}_id`]

// Pure. What `userId` is asked about `call`, or null.
//   rate: rate the call (both joined, or you said you met another way)
//   came: you joined and they didn't: did they come?
//   met:  nobody joined: did you meet?
function questionFor(call, tandem, userId) {
  if (!call?.asked_at) return null
  const me = sideOf(tandem, userId)
  if (call[`${me}_answered_at`]) return null
  if (call.outcome === 'met' || call.outcome === 'met_other') return 'rate'
  if (call.outcome) return null
  const mine = Boolean(call[`${me}_joined_at`])
  const theirs = Boolean(call[`${otherSide(me)}_joined_at`])
  if (mine && !theirs) return 'came'
  if (!mine && !theirs) return 'met'
  if (mine && theirs) return 'rate'
  return null // they joined, you didn't: nothing to ask you
}

// Pure. A call as `userId` sees it, for History.
function statusFor(call, tandem, userId, now = new Date()) {
  const me = idOf(tandem, sideOf(tandem, userId))
  if (call.outcome === 'postponed') return call.missed_by === me ? 'you_postponed_late' : 'postponed'
  if (call.outcome === 'missed') return call.missed_by === me ? 'you_missed' : 'partner_missed'
  if (call.outcome) return call.outcome // met, met_other, not_met
  if (new Date(call.starts_at).getTime() > now.getTime()) return 'upcoming'
  return 'pending'
}

// Pure. A member's pause end, if they're paused now.
function pausedUntil(user, now = new Date()) {
  const until = user?.tandem_paused_until && new Date(user.tandem_paused_until)
  return until && until > now ? until.toISOString() : null
}

const isLate = (startsAt, now = new Date()) => new Date(startsAt).getTime() - now.getTime() < LATE_POSTPONE_MS

const CALL = 'id, tandem_id, starts_at, outcome, missed_by, postponed_by, asked_at, resolved_at, requester_joined_at, partner_joined_at, requester_rating, partner_rating, requester_comment, partner_comment, requester_answered_at, partner_answered_at'
const TANDEM = 'id, status, agreed_time, chat_open_until, requester_id, partner_id'
const link = tandemId => `${FRONTEND_URL}/tandem/${tandemId}`

// --- After the call -------------------------------------------------------

const questionBell = (kind, other) => ({
  rate: `🗣️ How was your tandem with ${other.first_name}? Rate it in your tandem chat.`,
  came: `🗣️ Did ${other.first_name} come to your tandem?`,
  met: `🗣️ Did your tandem with ${other.first_name} happen?`,
}[kind])

// Bell + phone notification only: the question also waits on the tandem
// page and in History.
async function bell(rows) {
  if (!rows.length) return
  const { error } = await supabase.from('notifications').insert(rows)
  if (error) console.error('[TANDEM_OUTCOME] bell', error.message)
  else pushNotifications(rows)
}

async function people(tandem) {
  const { data } = await supabase.from('users').select('id, first_name, email, timezone, time_format, deleted_at')
    .in('id', [tandem.requester_id, tandem.partner_id])
  return Object.fromEntries((data || []).map(u => [u.id, u]))
}

// The cron: 15 minutes after a call ends, ask both partners.
async function askAfterCalls(now = new Date()) {
  const { data: calls, error } = await supabase.from('tandem_calls').select(`${CALL}, tandems(${TANDEM})`)
    .is('asked_at', null).is('outcome', null)
    .lte('starts_at', new Date(now.getTime() - ASK_AFTER_MS).toISOString())
    .gte('starts_at', new Date(now.getTime() - ASK_LOOKBACK_MS).toISOString())
  if (error) { console.error('[TANDEM_ASK]', error.message); return 0 }
  let asked = 0
  for (const call of calls || []) {
    const tandem = call.tandems
    if (!tandem) continue
    const both = call.requester_joined_at && call.partner_joined_at
    const { data: claimed } = await supabase.from('tandem_calls')
      .update({ asked_at: now.toISOString(), ...(both ? { outcome: 'met', resolved_at: now.toISOString() } : {}) })
      .eq('id', call.id).is('asked_at', null).select(CALL)
    if (!claimed?.length) continue
    const who = await people(tandem)
    const rows = []
    for (const side of ['requester', 'partner']) {
      const me = idOf(tandem, side), other = who[idOf(tandem, otherSide(side))]
      const kind = questionFor(claimed[0], tandem, me)
      if (kind && other && who[me] && !who[me].deleted_at) rows.push({ user_id: me, type: 'tandem_time', message: questionBell(kind, other) })
    }
    await bell(rows)
    asked += rows.length
  }
  return asked
}

function missedEmail(me, other, startsAt, count, tandemId) {
  const t = callTimes(startsAt, me, other)
  return {
    subject: `You missed your tandem with ${other.first_name}`,
    ...renderEmail({
      heading: `You missed your tandem with ${other.first_name}`,
      paragraphs: [
        `${other.first_name} waited in your video call on ${t.mine}, but you didn't join.`,
        count >= PAUSE_AFTER
          ? `That's ${count} missed tandems in the last 30 days, so tandems are paused for you for 14 days. Classes aren't affected.`
          : `This is your 1st missed tandem in the last 30 days. After ${PAUSE_AFTER}, tandems pause for 14 days, so partners can count on each other.`,
        'Something went wrong on our side, or you did meet another way? Reply to this email and tell us.',
      ],
      button: { label: `Message ${other.first_name}`, url: link(tandemId) },
    }),
  }
}

async function missedCount(userId, now) {
  const { count } = await supabase.from('tandem_calls').select('id', { count: 'exact', head: true })
    .eq('missed_by', userId).gte('starts_at', new Date(now.getTime() - PAUSE_WINDOW_MS).toISOString())
  return count || 0
}

// Pause `userId` if they've now missed enough calls. Returns the count.
async function checkPause(userId, now) {
  const count = await missedCount(userId, now)
  if (count >= PAUSE_AFTER) {
    const until = new Date(now.getTime() + PAUSE_MS).toISOString()
    const { data: paused } = await supabase.from('users').update({ tandem_paused_until: until, tandem_open: false })
      .eq('id', userId).or(`tandem_paused_until.is.null,tandem_paused_until.lt.${now.toISOString()}`).select('id')
    if (paused?.length) {
      await bell([{ user_id: userId, type: 'tandem_time', message: `⏸️ Tandems are paused for you until ${until.slice(0, 10)}: ${count} missed calls in 30 days. Classes aren't affected.` }])
    }
  }
  return count
}

// Record that `absentId` didn't come. Claims the call first (outcome still
// empty), so it can't be counted twice.
async function recordMissed(call, tandem, absentId, now) {
  const { data: claimed } = await supabase.from('tandem_calls')
    .update({ outcome: 'missed', missed_by: absentId, resolved_at: now.toISOString() })
    .eq('id', call.id).is('outcome', null).select('id')
  if (!claimed?.length) return false
  const presentId = absentId === tandem.requester_id ? tandem.partner_id : tandem.requester_id
  const count = await checkPause(absentId, now)
  const who = await people(tandem)
  const absent = who[absentId], present = who[presentId]
  if (absent && present && !absent.deleted_at) {
    await bell([
      { user_id: absentId, type: 'tandem_time', message: `⚠️ You missed your tandem with ${present.first_name}. ${Math.min(count, PAUSE_AFTER)} of ${PAUSE_AFTER} missed calls in 30 days.` },
      { user_id: presentId, type: 'tandem_time', message: `😕 Sorry ${absent.first_name} didn't come. It's recorded as a missed call for them, not you.` },
    ])
    if (absent.email && !absent.email.endsWith('.invalid')) {
      await sendEmail({ to: absent.email, ...missedEmail(absent, present, call.starts_at, count, tandem.id) })
        .catch(e => console.error('[TANDEM_MISSED] email', e.message))
    }
  }
  return true
}

// The cron: 24 hours after asking, a call nobody resolved is decided by
// the video call record.
async function autoResolve(now = new Date()) {
  const { data: calls, error } = await supabase.from('tandem_calls').select(`${CALL}, tandems(${TANDEM})`)
    .is('outcome', null).not('asked_at', 'is', null)
    .lte('asked_at', new Date(now.getTime() - AUTO_RESOLVE_MS).toISOString())
  if (error) { console.error('[TANDEM_RESOLVE]', error.message); return 0 }
  let resolved = 0
  for (const call of calls || []) {
    const tandem = call.tandems
    if (!tandem) continue
    const r = Boolean(call.requester_joined_at), p = Boolean(call.partner_joined_at)
    if (r !== p) {
      if (await recordMissed(call, tandem, r ? tandem.partner_id : tandem.requester_id, now)) resolved++
    } else {
      const { data } = await supabase.from('tandem_calls').update({ outcome: r ? 'met' : 'not_met', resolved_at: now.toISOString() })
        .eq('id', call.id).is('outcome', null).select('id')
      if (data?.length) resolved++
    }
  }
  return resolved
}

// Pure. Checks an answer against the question; returns an error or null.
// answer: rate {rating 1-5, comment?} | missed | met_other | not_met
function checkAnswer(kind, body = {}) {
  const answer = body.answer
  if (!kind) return 'Nothing to answer for this call'
  if (answer === 'rate') {
    const rating = Number(body.rating)
    if (kind !== 'rate') return 'Answer the question first'
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) return 'Pick 1 to 5 stars'
    return null
  }
  if (answer === 'missed') return kind === 'came' ? null : 'Not possible for this call'
  if (answer === 'met_other') return kind === 'came' || kind === 'met' ? null : 'Not possible for this call'
  if (answer === 'not_met') return kind === 'met' ? null : 'Not possible for this call'
  return 'Unknown answer'
}

// POST /api/tandems/calls/:id/answer. Returns { status, body }.
async function answerCall(callId, userId, body, now = new Date()) {
  const { data: call } = await supabase.from('tandem_calls').select(`${CALL}, tandems(${TANDEM})`).eq('id', callId).maybeSingle()
  const tandem = call?.tandems
  if (!tandem || ![tandem.requester_id, tandem.partner_id].includes(userId)) return { status: 403, body: { error: 'Not your tandem' } }
  const kind = questionFor(call, tandem, userId)
  const problem = checkAnswer(kind, body)
  if (problem) return { status: 400, body: { error: problem } }
  const me = sideOf(tandem, userId)
  const stamp = now.toISOString()

  if (body.answer === 'rate') {
    const comment = typeof body.comment === 'string' ? body.comment.trim().slice(0, 500) || null : null
    const { error } = await supabase.from('tandem_calls')
      .update({ [`${me}_rating`]: Number(body.rating), [`${me}_comment`]: comment, [`${me}_answered_at`]: stamp })
      .eq('id', call.id).is(`${me}_answered_at`, null)
    if (error) return { status: 400, body: { error: 'Could not save' } }
    return { status: 200, body: { done: true } }
  }
  if (body.answer === 'missed') {
    await recordMissed(call, tandem, idOf(tandem, otherSide(me)), now)
    await supabase.from('tandem_calls').update({ [`${me}_answered_at`]: stamp }).eq('id', call.id)
    return { status: 200, body: { done: true } }
  }
  if (body.answer === 'met_other') {
    // Then they're asked to rate it, like any call that happened.
    await supabase.from('tandem_calls').update({ outcome: 'met_other', resolved_at: stamp }).eq('id', call.id).is('outcome', null)
    return { status: 200, body: { next: 'rate' } }
  }
  // not_met: nobody came, nobody is blamed.
  await supabase.from('tandem_calls').update({ outcome: 'not_met', resolved_at: stamp, [`${me}_answered_at`]: stamp })
    .eq('id', call.id).is('outcome', null)
  return { status: 200, body: { done: true } }
}

// The question waiting for `userId` in this tandem, if any: about the most
// recent call that was asked about. Also the "answer first" rule before
// the next time.
async function openQuestion(tandem, userId) {
  const { data: calls } = await supabase.from('tandem_calls').select(CALL)
    .eq('tandem_id', tandem.id).not('asked_at', 'is', null).order('starts_at', { ascending: false }).limit(1)
  const call = calls?.[0]
  const kind = call && questionFor(call, tandem, userId)
  if (!kind) return null
  return { call_id: call.id, kind, starts_at: call.starts_at, joined_at: call[`${sideOf(tandem, userId)}_joined_at`] }
}

// --- Postponing ------------------------------------------------------------

// POST /api/tandems/:id/postpone {proposed_time, reason?}. The current call
// is off straight away (no reminders, nobody counted as missing, unless it
// is less than 1 hour away), and the new time waits in the chat for the
// partner, who accepts it like any suggested time.
async function postponeCall(tandem, userId, body = {}, now = new Date()) {
  if (!tandem.agreed_time || new Date(tandem.agreed_time) <= now) return { status: 400, body: { error: 'There is no upcoming call to postpone' } }
  const when = new Date(body.proposed_time)
  if (isNaN(when) || when <= now) return { status: 400, body: { error: 'Propose a time in the future' } }
  const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 300) : ''
  const late = isLate(tandem.agreed_time, now)
  const stamp = now.toISOString()

  // Phase 1 makes a row for every agreed call; make sure anyway.
  await supabase.from('tandem_calls')
    .upsert([{ tandem_id: tandem.id, starts_at: tandem.agreed_time }], { onConflict: 'tandem_id,starts_at', ignoreDuplicates: true })
  const { data: moved } = await supabase.from('tandem_calls')
    .update({ outcome: 'postponed', postponed_by: userId, missed_by: late ? userId : null, resolved_at: stamp })
    .eq('tandem_id', tandem.id).eq('starts_at', tandem.agreed_time).is('outcome', null).select('id')
  if (!moved?.length) return { status: 409, body: { error: 'This call was already moved' } }

  const until = new Date(Math.max(agreeWindowEnd(now).getTime(), new Date(tandem.chat_open_until || 0).getTime()))
  await supabase.from('tandems').update({ agreed_time: null, chat_open_until: until.toISOString() }).eq('id', tandem.id)
  const { data: msg, error } = await supabase.from('chat_messages')
    .insert([{ thread_type: 'tandem', thread_id: tandem.id, user_id: userId, body: reason || '🗓️', proposed_time: when.toISOString(), postponed_from: tandem.agreed_time }])
    .select('id, body, created_at, proposed_time, postponed_from, user_id, users(first_name)').single()
  if (error) console.error('[TANDEM_POSTPONE] message', error.message)

  const otherId = userId === tandem.requester_id ? tandem.partner_id : tandem.requester_id
  await tell(tandem, [otherId], (me, other) => {
    const old = callTimes(tandem.agreed_time, me, other).mine
    const next = callTimes(when.toISOString(), me, other).mine
    return {
      subject: `${other.first_name} asked to move your tandem`,
      bell: `🗓️ ${other.first_name} asked to move your tandem to ${next}.`,
      email: renderEmail({
        heading: `${other.first_name} asked to move your tandem`,
        paragraphs: [`${other.first_name} can't make it on ${old} and suggests ${next} (your time) instead.`, reason && `"${reason}"`],
        button: { label: 'Answer in the chat', url: link(tandem.id) },
        footnote: 'Until you answer, the old time is off: no reminders, and nobody gets a missed call.',
      }),
    }
  }).catch(e => console.error('[TANDEM_POSTPONE] tell', e.message))
  if (late) await checkPause(userId, now)
  return { status: 200, body: { late, until: until.toISOString(), message: msg || null } }
}

// --- History ---------------------------------------------------------------

// GET /api/tandems/history: my past and postponed calls, newest first.
async function historyFor(userId, now = new Date()) {
  const { data: tandems } = await supabase.from('tandems').select(TANDEM)
    .or(`requester_id.eq.${userId},partner_id.eq.${userId}`)
  if (!tandems?.length) return []
  const byId = Object.fromEntries(tandems.map(t => [t.id, t]))
  const { data: calls } = await supabase.from('tandem_calls').select(CALL)
    .in('tandem_id', tandems.map(t => t.id)).order('starts_at', { ascending: false }).limit(200)
  const otherIds = [...new Set(tandems.map(t => (t.requester_id === userId ? t.partner_id : t.requester_id)))]
  const { data: others } = await supabase.from('users')
    .select('id, first_name, photo_url, teach_language, teach_languages, learn_languages').in('id', otherIds)
  const person = Object.fromEntries((others || []).map(p => [p.id, p]))
  return (calls || [])
    .filter(c => c.outcome === 'postponed' || new Date(c.starts_at) <= now)
    .map(c => {
      const t = byId[c.tandem_id]
      const me = sideOf(t, userId)
      const otherId = idOf(t, otherSide(me))
      return {
        id: c.id, tandem_id: t.id, starts_at: c.starts_at, minutes: TANDEM_CALL_MINUTES,
        status: statusFor(c, t, userId, now), question: questionFor(c, t, userId),
        my_rating: c[`${me}_rating`], my_comment: c[`${me}_comment`], joined_at: c[`${me}_joined_at`],
        other: person[otherId] || { id: otherId, first_name: '' },
      }
    })
}

module.exports = {
  PAUSE_AFTER, PAUSE_MS, LATE_POSTPONE_MS,
  questionFor, statusFor, pausedUntil, isLate, checkAnswer, missedEmail,
  askAfterCalls, autoResolve, answerCall, openQuestion, postponeCall, historyFor, checkPause,
}
