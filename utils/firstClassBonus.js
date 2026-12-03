// First-class bonus (migrations/add_first_class_bonus.sql; owner-approved
// sample 2026-12-03, option A): post your first class within 7 days of
// joining and get +1 banana straight away. If that class is cancelled
// before any of its sessions takes place, the banana is taken back, so
// posting and cancelling earns nothing. Once per member; a verified phone
// is already needed to post, which keeps it to one per person.
//
// Logged as 'bonus' (like invite bananas), never 'earned': 'earned' means
// "has taught" and unlocks the last banana (utils/creditSpendGate.js).
const { createClient } = require('@supabase/supabase-js')
const { recordCreditTransaction } = require('./creditLedger')
const { pushNotifications } = require('./push')

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY)

const DAY = 24 * 60 * 60 * 1000
const OFFER_DAYS = 7

// Pure. When the offer ends for someone who joined at `createdAt`.
const offerEnds = createdAt => new Date(new Date(createdAt).getTime() + OFFER_DAYS * DAY)

// Pure. The offer a member still has, or null: they joined less than 7 days
// ago, never got the bonus and have never posted a class.
function openOffer({ createdAt, bonusAt, classCount }, now = new Date()) {
  if (!createdAt || bonusAt || classCount > 0) return null
  const until = offerEnds(createdAt)
  return until > now ? { until: until.toISOString(), days_left: Math.ceil((until - now) / DAY) } : null
}

// Pure. The bonus class was called off before it ever happened: the class
// is cancelled, or every session is, and no session took place.
function calledOff(cls, sessions = [], now = new Date()) {
  // A session called off for having under 2 students (utils/minTwo.js) is
  // not the teacher's doing, so it keeps the bonus like a held one.
  const held = sessions.some(s => s.called_off_for_min || (s.status !== 'cancelled' && new Date(s.session_date) <= now))
  if (held) return false
  return cls?.status === 'cancelled' || (sessions.length > 0 && sessions.every(s => s.status === 'cancelled'))
}

async function bell(userId, message) {
  const rows = [{ user_id: userId, type: 'credit_added', message }]
  const { error } = await supabase.from('notifications').insert(rows)
  if (!error) pushNotifications(rows)
}

// routes/classes.js, right after a class is posted. Returns the bananas
// given (0 or 1). The claim on first_class_bonus_at makes it once-only.
async function grantFirstClassBonus(userId, classId, now = new Date()) {
  const { count } = await supabase.from('classes').select('id', { count: 'exact', head: true })
    .eq('teacher_id', userId).neq('id', classId)
  if (count > 0) return 0
  const { data: claimed } = await supabase.from('users')
    .update({ first_class_bonus_at: now.toISOString(), first_class_bonus_class_id: classId })
    .eq('id', userId).is('first_class_bonus_at', null)
    .gt('created_at', new Date(now.getTime() - OFFER_DAYS * DAY).toISOString())
    .select('id')
  if (!claimed?.length) return 0
  const { data: balance, error } = await supabase.rpc('add_credit', { p_user_id: userId, p_amount: 1 })
  if (error || balance === null) {
    console.error('[FIRST_CLASS_BONUS] not applied for user', userId, error?.message || 'no credits row')
    return 0
  }
  await recordCreditTransaction(supabase, { user_id: userId, amount: 1, type: 'bonus', description: 'First-class bonus: you posted your first class' })
  await bell(userId, '🎁 +1 banana: thanks for posting your first class!')
  return 1
}

// The cron: take the banana back from bonus classes that were called off.
// Claimed (revoked_at set) before the banana moves, so it happens once.
async function takeBackCalledOff(now = new Date()) {
  const { data: members, error } = await supabase.from('users')
    .select('id, first_class_bonus_class_id')
    .not('first_class_bonus_class_id', 'is', null).is('first_class_bonus_revoked_at', null)
  if (error) { console.error('[FIRST_CLASS_BONUS] read', error.message); return 0 }
  if (!members?.length) return 0
  const { data: classes } = await supabase.from('classes').select('id, status, class_sessions(session_date, status, called_off_for_min)')
    .in('id', members.map(m => m.first_class_bonus_class_id))
  const byId = Object.fromEntries((classes || []).map(c => [c.id, c]))
  let taken = 0
  for (const m of members) {
    const cls = byId[m.first_class_bonus_class_id]
    if (!cls || !calledOff(cls, cls.class_sessions, now)) continue
    const { data: claimed } = await supabase.from('users').update({ first_class_bonus_revoked_at: now.toISOString() })
      .eq('id', m.id).is('first_class_bonus_revoked_at', null).select('id')
    if (!claimed?.length) continue
    // spend_credit refuses to go below 0: if the banana was already spent,
    // there is nothing left to take back, and that's accepted.
    const { data: balance } = await supabase.rpc('spend_credit', { p_user_id: m.id, p_amount: 1 })
    if (balance === null || balance === undefined) { console.log('[FIRST_CLASS_BONUS] already spent, user', m.id); continue }
    await recordCreditTransaction(supabase, { user_id: m.id, amount: -1, type: 'spent', description: 'First-class bonus taken back: the class was cancelled' })
    await bell(m.id, '↩️ Your first-class bonus banana was taken back because the class was cancelled.')
    taken++
  }
  return taken
}

module.exports = { OFFER_DAYS, offerEnds, openOffer, calledOff, grantFirstClassBonus, takeBackCalledOff }
