// First-join bonus (participation plan 2; owner-approved sample 2026-12-03):
// attend your first class or tandem call within 7 days of joining and get
// +1 banana, which gives back the one joining cost. "Attended" means the
// member pressed "I attended" or opened the class's video room; a tandem
// call counts when both partners opened it. Once per member. Logged as
// 'bonus' so it never unlocks the last banana (utils/creditSpendGate.js).
const { createClient } = require('@supabase/supabase-js')
const { recordCreditTransaction } = require('./creditLedger')
const { pushNotifications } = require('./push')

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY)

const DAY = 24 * 60 * 60 * 1000
const OFFER_DAYS = 7

// Pure. The offer a member still has, or null.
function openJoinOffer({ createdAt, bonusAt }, now = new Date()) {
  if (!createdAt || bonusAt) return null
  const until = new Date(new Date(createdAt).getTime() + OFFER_DAYS * DAY)
  return until > now ? { until: until.toISOString(), days_left: Math.ceil((until - now) / DAY) } : null
}

// Pure. Did the class or call happen inside the member's first week?
const inFirstWeek = (createdAt, happenedAt) =>
  Boolean(createdAt && happenedAt) && new Date(happenedAt).getTime() <= new Date(createdAt).getTime() + OFFER_DAYS * DAY

// Pays the bonus if `happenedAt` (the class or call's start) falls in the
// member's first week and they haven't had it. Returns the bananas given.
// The claim on first_join_bonus_at makes it once-only from every path.
async function grantFirstJoinBonus(userId, happenedAt, now = new Date()) {
  const { data: user } = await supabase.from('users').select('created_at, first_join_bonus_at').eq('id', userId).maybeSingle()
  if (!user || user.first_join_bonus_at || !inFirstWeek(user.created_at, happenedAt)) return 0
  const { data: claimed } = await supabase.from('users').update({ first_join_bonus_at: now.toISOString() })
    .eq('id', userId).is('first_join_bonus_at', null).select('id')
  if (!claimed?.length) return 0
  const { data: balance, error } = await supabase.rpc('add_credit', { p_user_id: userId, p_amount: 1 })
  if (error || balance === null) {
    console.error('[FIRST_JOIN_BONUS] not applied for user', userId, error?.message || 'no credits row')
    return 0
  }
  await recordCreditTransaction(supabase, { user_id: userId, amount: 1, type: 'bonus', description: 'First-join bonus: you went to your first class' })
  const rows = [{ user_id: userId, type: 'credit_added', message: '🎁 +1 banana: you went to your first class! Keep going to start a streak.' }]
  const { error: bellError } = await supabase.from('notifications').insert(rows)
  if (!bellError) pushNotifications(rows)
  return 1
}

module.exports = { OFFER_DAYS, openJoinOffer, inFirstWeek, grantFirstJoinBonus }
