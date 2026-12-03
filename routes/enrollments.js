const express = require('express')
const { grantFirstJoinBonus } = require('../utils/firstJoinBonus')
const router = express.Router()
const { createClient } = require('@supabase/supabase-js')
const { recordCreditTransaction } = require('../utils/creditLedger')
const { sendEmail } = require('../utils/mailer')
const { renderEmail } = require('../utils/emailTemplate')
const { FRONTEND_URL } = require('../utils/frontendUrl')
const { requireAuth } = require('../middleware/auth')
const { pickNextUnjoinedSession } = require('../utils/pickSession')
const { maybeSendLowCreditNudge } = require('../utils/lowCreditNudge')
const { blocksSpend, hasEverTaught } = require('../utils/creditSpendGate')
const { canConfirmAttendance } = require('../utils/attendanceConfirm')
const { claimTeacherPayout, payTeacher, releaseClaim } = require('../utils/attendancePayout')
const { rewardReferral } = require('../utils/referrals')
const { canRefundCancellation, canCancelBooking } = require('../utils/enrollmentCancel')
const { isSessionFullError } = require('../utils/enrollmentCapacity')
const { fail } = require('../utils/failure')
const { pushNotifications } = require('../utils/push')

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_KEY
)

// POST /api/enrollments - enroll in a class
router.post('/', requireAuth, async (req, res) => {
  const { class_id } = req.body
  const user_id = req.userId
  try {
    const { data: classRow } = await supabase
      .from('classes')
      .select('teacher_id')
      .eq('id', class_id)
      .single()

    if (classRow?.teacher_id === user_id) {
      return res.status(400).json({ error: "You can't join your own class" })
    }

    // Three missed classes in 30 days: one booked class at a time for 14
    // days (utils/noShow.js).
    const { data: limits } = await supabase.from('users').select('booking_limited_until').eq('id', user_id).single()
    if (limits?.booking_limited_until && new Date(limits.booking_limited_until) > new Date()) {
      const { data: upcoming } = await supabase.from('class_enrollments')
        .select('id, class_sessions!inner(session_date)')
        .eq('user_id', user_id).eq('status', 'confirmed')
        .gt('class_sessions.session_date', new Date().toISOString())
        .limit(1)
      if (upcoming?.length) {
        return res.status(403).json({ error: `You missed several classes you booked, so until ${limits.booking_limited_until.slice(0, 10)} you can book one class at a time.` })
      }
    }

    const { data: credit } = await supabase
      .from('credits')
      .select('balance')
      .eq('user_id', user_id)
      .single()

    if (!credit || credit.balance < 1) {
      return res.status(400).json({ error: 'Not enough credits' })
    }

    // Don't let a purely-consuming user drain their entire starting grant
    // without ever teaching — this would be their last credit
    if (blocksSpend(credit.balance - 1, await hasEverTaught(user_id))) {
      return res.status(400).json({
        error: "This would use your last credit. Teach a class first to keep earning credits — head to Classes to create one."
      })
    }

    // Find the earliest scheduled session for this class the student hasn't already joined
    // (a recurring class has multiple sessions, so this lets a student book each occurrence in turn)
    // session_date is selected, not just id: a session keeps status
    // 'scheduled' after it happens, so pickNextUnjoinedSession needs the
    // date to avoid handing back a class that already finished.
    const { data: sessions, error: sessionError } = await supabase
      .from('class_sessions')
      .select('id, session_date')
      .eq('class_id', parseInt(class_id))
      .eq('status', 'scheduled')
      .order('session_date', { ascending: true })

    if (sessionError) {
      return fail(res, 400, 'Could not find a session for this class', sessionError)
    }
    if (!sessions || sessions.length === 0) {
      return res.status(400).json({ error: 'No scheduled session for this class' })
    }

    const { data: myEnrollments } = await supabase
      .from('class_enrollments')
      .select('class_session_id')
      .eq('user_id', user_id)
      .in('class_session_id', sessions.map(s => s.id))

    const enrolledIds = (myEnrollments || []).map(e => e.class_session_id)
    const session = pickNextUnjoinedSession(sessions, enrolledIds)

    if (!session) {
      // Two different dead ends: nothing left to join because they took
      // every occurrence, versus nothing left because the class is over.
      // Telling someone they "already joined" a class they never attended
      // would just be confusing.
      const anyUpcoming = pickNextUnjoinedSession(sessions, [])
      return res.status(400).json({
        error: anyUpcoming
          ? 'Already joined all upcoming occurrences of this class'
          : 'This class has already happened'
      })
    }

    // Enroll student. Capacity is enforced by a trigger on this insert
    // (migrations/enforce_class_capacity.sql) rather than by counting seats
    // here, since a count-then-insert in app code lets two simultaneous
    // joins both pass. Note this runs BEFORE the credit deduction below, so
    // a rejected seat costs the student nothing.
    const { data, error } = await supabase
      .from('class_enrollments')
      .insert([{
        class_session_id: session.id,
        user_id,
        status: 'confirmed',
        attended: false
      }])
      .select()
      .single()

    if (error) {
      if (isSessionFullError(error)) {
        return res.status(400).json({ error: 'This class is already full.' })
      }
      return fail(res, 400, 'Could not join this class', error)
    }

    // Deduct 1 credit atomically. The balance read above is only an advisory
    // pre-check for the messages up top — two simultaneous joins can both
    // pass it, so the actual spend must be conditional in the DB. If it can't
    // cover the credit (lost the race for the user's last one), undo the seat
    // just taken so the student isn't enrolled for free.
    const { data: newBalance, error: spendError } = await supabase
      .rpc('spend_credit', { p_user_id: user_id, p_amount: 1 })

    if (spendError || newBalance === null) {
      await supabase.from('class_enrollments').delete().eq('id', data.id)
      return res.status(400).json({ error: 'Not enough credits' })
    }

    await recordCreditTransaction(supabase, {
      user_id,
      amount: -1,
      type: 'spent',
      description: 'Joined a class'
    })

    // Credit was just spent (not an admin/refund adjustment) — the right
    // trigger point for the low-credit nudge
    await maybeSendLowCreditNudge(user_id, newBalance)

    const { data: cls } = await supabase
      .from('classes')
      .select('title, teacher_id')
      .eq('id', class_id)
      .single()

    const { data: teacher } = await supabase
      .from('users')
      .select('email, first_name')
      .eq('id', cls?.teacher_id)
      .single()

    const { data: student } = await supabase
      .from('users')
      .select('first_name, email')
      .eq('id', user_id)
      .single()

    await sendEmail({
      to: teacher?.email,
      subject: `A student joined '${cls?.title}'`,
      ...renderEmail({
        heading: 'A student joined your class',
        paragraphs: [`Hi ${teacher?.first_name}, ${student?.first_name} has joined '${cls?.title}'.`],
        button: { label: 'Open your dashboard', url: `${FRONTEND_URL}/dashboard` },
      }),
    })

    if (cls?.teacher_id) {
      const rows = [{
        user_id: cls.teacher_id,
        type: 'student_joined',
        class_session_id: session.id,
        message: `${student?.first_name || 'A student'} joined '${cls?.title}'`
      }]
      await supabase.from('notifications').insert(rows)
      pushNotifications(rows)
    }

    res.status(201).json(data)
  } catch (e) {
    fail(res, 500, 'Could not join this class', e)
  }
})

// POST /api/enrollments/:id/confirm
router.post('/:id/confirm', requireAuth, async (req, res) => {
  const user_id = req.userId
  try {
    // The teacher is read here, before the lock below, not after it: once
    // the lock lands nothing can retry this request, so everything the
    // payout needs has to be in hand first.
    const { data: existing, error: fetchError } = await supabase
      .from('class_enrollments')
      .select('id, class_session_id, class_sessions(session_date, classes(teacher_id))')
      .eq('id', req.params.id)
      .eq('user_id', user_id)
      .single()

    if (fetchError || !existing) return res.status(400).json({ error: 'Enrollment not found' })
    if (!canConfirmAttendance(existing.class_sessions.session_date)) {
      return res.status(400).json({ error: "This class hasn't happened yet" })
    }

    // Only the first confirm transitions 'confirmed' -> 'attended'. A repeat
    // call matches no row, so the teacher credit granted below can't be minted
    // again by replaying /confirm on the same enrollment. Without this guard,
    // a student could re-confirm a past class N times for N teacher credits.
    const { data: enrollment, error } = await supabase
      .from('class_enrollments')
      .update({ attended: true, status: 'attended' })
      .eq('id', req.params.id)
      .eq('user_id', user_id)
      .eq('status', 'confirmed')
      .select()
      .maybeSingle()

    if (error) return fail(res, 400, 'Could not confirm attendance', error)
    // Already confirmed once — the credit below has already been paid out.
    if (!enrollment) return res.json({ success: true, already: true })

    // An invited member's first class pays them and whoever invited them.
    await rewardReferral(user_id)
    // Their first class within a week of joining: +1 banana (utils/firstJoinBonus.js).
    const first_join_bonus = await grantFirstJoinBonus(user_id, existing.class_sessions?.session_date).catch(e => {
      console.error('[FIRST_JOIN_BONUS]', e.message)
      return 0
    })

    const teacherId = existing.class_sessions?.classes?.teacher_id

    // The attendance lock above records that the student came; the payout has
    // its own lock (teacher_paid_at), shared with the automatic payout 72h
    // after class. If that already paid the teacher, the claim comes back
    // empty and nothing is paid twice. A payout that doesn't apply is
    // un-claimed so the automatic sweep retries it.
    const claim = await claimTeacherPayout(enrollment.id)
    if (claim.error) {
      console.error('[CREDIT_LEDGER] attendance payout claim failed for teacher', teacherId, 'enrollment', enrollment.id, claim.error.message)
    } else if (claim.claimed) {
      const payout = await payTeacher(teacherId, 'Student confirmed attendance')
      if (!payout.ok) {
        console.error('[CREDIT_LEDGER] attendance payout not applied for teacher', teacherId, 'enrollment', enrollment.id, payout.reason, '— the automatic sweep will retry')
        await releaseClaim(enrollment.id)
      }
    }

    res.json({ success: true, ...(first_join_bonus ? { first_join_bonus } : {}) })
  } catch (e) {
    console.error(e)
    res.status(500).json({ error: 'Could not confirm attendance' })
  }
})

// POST /api/enrollments/:id/cancel — student cancels their own upcoming
// booking. Refunds the credit only if done 24h+ before the session (see
// utils/enrollmentCancel.js); deletes the row either way so the seat frees
// up and a later re-join isn't blocked by a stale enrollment.
router.post('/:id/cancel', requireAuth, async (req, res) => {
  const user_id = req.userId
  try {
    const { data: enrollment, error: fetchError } = await supabase
      .from('class_enrollments')
      .select('id, status, class_sessions(session_date, delayed_minutes)')
      .eq('id', req.params.id)
      .eq('user_id', user_id)
      .single()

    if (fetchError || !enrollment) return res.status(404).json({ error: 'Enrollment not found' })
    if (enrollment.status === 'cancelled') {
      return res.status(400).json({ error: 'This class was cancelled and your banana is already back' })
    }
    if (enrollment.status !== 'confirmed' || !canCancelBooking(enrollment.class_sessions.session_date)) {
      return res.status(400).json({ error: 'This class has already started, so it can no longer be cancelled' })
    }

    // A class the teacher moved later always refunds: the change was theirs.
    const refund = (enrollment.class_sessions.delayed_minutes || 0) > 0 || canRefundCancellation(enrollment.class_sessions.session_date)

    // Delete only while still 'confirmed', and let only the call that
    // actually removed the row continue to the refund below. A concurrent
    // double-cancel would otherwise both read 'confirmed' and both refund
    // the same booking. Same deleted-row-gates-refund trick as
    // classRequests.js DELETE /:id. See tests/enrollmentCancel.test.js.
    const { data: removed, error: deleteError } = await supabase
      .from('class_enrollments')
      .delete()
      .eq('id', enrollment.id)
      .eq('user_id', user_id)
      .eq('status', 'confirmed')
      .select('id')

    if (deleteError) return fail(res, 400, 'Could not cancel enrollment', deleteError)
    // Another request already cancelled it — don't refund twice.
    if (!removed || removed.length === 0) {
      return res.status(404).json({ error: 'Enrollment not found' })
    }

    // Only a refund that actually moved a balance is recorded or reported,
    // the same rule as the attendance payout. The add used to go unchecked,
    // so a failed one still wrote a 'refunded' row and told the student
    // their credit was back.
    let refunded = false
    if (refund) {
      const { data: refundedBalance, error: refundError } = await supabase
        .rpc('add_credit', { p_user_id: user_id, p_amount: 1 })

      if (refundError || refundedBalance === null) {
        console.error('[CREDIT_LEDGER] cancellation refund not applied for user', user_id, refundError?.message || 'no credits row')
      } else {
        refunded = true
        await recordCreditTransaction(supabase, {
          user_id,
          amount: 1,
          type: 'refunded',
          description: (enrollment.class_sessions.delayed_minutes || 0) > 0 ? 'Cancelled a class the teacher moved later' : 'Cancelled class 24h+ before start'
        })
      }
    }

    res.json({ success: true, refunded })
  } catch (e) {
    console.error(e)
    res.status(500).json({ error: 'Could not cancel enrollment' })
  }
})

// GET /api/enrollments
// Each session also carries who else joined it (classmates), for the class
// history page. First name and photo only, and only for sessions this
// member is enrolled in: the people they were in a video call with, not a
// roster of strangers. Cancelled places are dropped, and so is the member
// themselves.
router.get('/', requireAuth, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('class_enrollments')
      .select('*, class_sessions(*, classes(*, teacher:users!teacher_id(id, first_name, last_name, photo_url)), class_enrollments(status, student:users!user_id(id, first_name, photo_url)))')
      .eq('user_id', req.userId)
      .order('created_at', { ascending: false })

    if (error) return fail(res, 400, 'Could not fetch enrollments', error)
    res.json((data || []).map(e => withClassmates(e, req.userId)))
  } catch (e) {
    res.status(500).json({ error: 'Could not fetch enrollments' })
  }
})

// Pure: swaps the session's raw enrollment list for its classmates.
function withClassmates(enrollment, userId) {
  const session = enrollment.class_sessions
  if (!session) return enrollment
  const { class_enrollments: others = [], ...rest } = session
  const classmates = others
    .filter(o => o.status !== 'cancelled' && o.student && o.student.id !== userId)
    .map(o => o.student)
  return { ...enrollment, class_sessions: { ...rest, classmates } }
}

module.exports = router
module.exports.withClassmates = withClassmates
