const express = require('express')
const router = express.Router()
const { createClient } = require('@supabase/supabase-js')
const { requireAuth, requireAdmin, isAdmin, requireVerifiedPhone } = require('../middleware/auth')
const { sendEmail } = require('../utils/mailer')
const { renderEmail } = require('../utils/emailTemplate')
const { FRONTEND_URL } = require('../utils/frontendUrl')
const { buildSessionDates } = require('../utils/sessionDates')
const { hasFutureSession, cancelClass } = require('../utils/classCancellation')
const { sortBySoonest, hasUpcomingSession } = require('../utils/classSearch')
const { notifyAdminsOfFirstClass } = require('../utils/adminNotify')
const { publicGetLimiter } = require('../middleware/rateLimit')
const { isValidClassSize, CLASS_SIZE_ERROR } = require('../utils/classSize')
const { decodePdf } = require('../utils/pdfUpload')
const { fail } = require('../utils/failure')
const { notifyClassAlerts, LANGUAGE_NAMES } = require('../utils/classAlerts')
const { countFor } = require('../utils/freeTimes')
const { teachDemand } = require('../utils/teachNudge')
const { logAdminAction } = require('../utils/adminLog')
const { checkDelay } = require('../utils/classDelay')
const { pushNotifications } = require('../utils/push')
const { grantFirstClassBonus, openOffer } = require('../utils/firstClassBonus')
const { openJoinOffer } = require('../utils/firstJoinBonus')
const { teachLangs } = require('../utils/profileFields')

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_KEY
)

const CLASS_MATERIALS_BUCKET = 'class-materials'

// GET /api/classes — all filters compose (AND together). q does a simple
// case-insensitive substring match on title/description; full-text-search
// infra would be overkill at this scale. Default (and only) sort is
// soonest-upcoming-session-first, computed in utils/classSearch.js since
// PostgREST can't order a parent query by a child table's aggregate.
router.get('/', publicGetLimiter, async (req, res) => {
  try {
    let query = supabase
      .from('classes')
      .select('*, teacher:users!teacher_id(id, first_name, last_name, photo_url), class_sessions(id, session_date, zoom_meeting_link, status, delayed_minutes)')
      .order('session_date', { foreignTable: 'class_sessions', ascending: true })

    // A teacher's own list includes finished classes, which close themselves
    // as 'completed' (utils/classCompletion.js); browsing only ever shows
    // approved ones.
    if (req.query.teacher_id) {
      query = query.eq('teacher_id', req.query.teacher_id).in('status', ['approved', 'completed'])
    } else {
      query = query.eq('status', 'approved')
    }
    if (req.query.language_code) {
      query = query.eq('language_code', req.query.language_code)
    }
    if (req.query.level) {
      query = query.eq('level', req.query.level)
    }
    if (req.query.q) {
      // strip characters that have special meaning in PostgREST's .or() filter syntax
      const term = `%${req.query.q.replace(/[(),]/g, '')}%`
      query = query.or(`title.ilike.${term},description.ilike.${term}`)
    }

    const { data, error } = await query
    if (error) return fail(res, 400, 'Could not fetch classes', error)
    const sorted = sortBySoonest(data || [])

    // Browsing drops classes nobody can join any more; a teacher-scoped query
    // keeps them, because the dashboard, teacher profiles, the history page
    // and StreakCalendar all rely on finished classes coming back.
    const list = req.query.teacher_id ? sorted : sorted.filter(cls => hasUpcomingSession(cls))

    await addTaken(list)
    res.json(list)
  } catch (e) {
    res.status(500).json({ error: 'Could not fetch classes' })
  }
})

// GET /api/classes/teach-demand — for the dashboard's "people want to learn
// your language" card: other members learning the language this member
// teaches, and the classes in it coming up (utils/teachNudge.js).
router.get('/teach-demand', requireAuth, async (req, res) => {
  try {
    const { data: me } = await supabase.from('users')
      .select('teach_language, teach_languages, created_at, first_class_bonus_at').eq('id', req.userId).single()
    const code = teachLangs(me || {})[0]
    if (!code) return res.json({ language_code: null })
    // The first-class bonus offer (utils/firstClassBonus.js), for the welcome
    // screen and the dashboard countdown.
    const { count } = await supabase.from('classes').select('id', { count: 'exact', head: true }).eq('teacher_id', req.userId)
    const first_class_offer = openOffer({ createdAt: me.created_at, bonusAt: me.first_class_bonus_at, classCount: count || 0 })
    res.json({ language_code: code, ...await teachDemand(code, req.userId), first_class_offer })
  } catch (e) {
    fail(res, 500, 'Could not load teaching demand', e)
  }
})

// GET /api/classes/join-offer — the first-join bonus offer (attend your
// first class or tandem call in your first week, +1 banana;
// utils/firstJoinBonus.js), for the welcome screen and the dashboard.
router.get('/join-offer', requireAuth, async (req, res) => {
  try {
    const { data: me } = await supabase.from('users').select('created_at, first_join_bonus_at').eq('id', req.userId).single()
    res.json({ first_join_offer: openJoinOffer({ createdAt: me?.created_at, bonusAt: me?.first_join_bonus_at }) })
  } catch (e) {
    fail(res, 500, 'Could not load the offer', e)
  }
})

// How many places each session has taken, for spots-left displays (Explore
// cards, the class page, its share preview). A count only: no names leave
// these public routes. Sets session.taken in place.
async function addTaken(list) {
  const sessionIds = list.flatMap(cls => (cls.class_sessions || []).map(s => s.id))
  if (!sessionIds.length) return
  const { data: booked } = await supabase.from('class_enrollments')
    .select('class_session_id').in('class_session_id', sessionIds).neq('status', 'cancelled')
  const taken = {}
  for (const b of booked || []) taken[b.class_session_id] = (taken[b.class_session_id] || 0) + 1
  for (const cls of list) for (const s of cls.class_sessions || []) s.taken = taken[s.id] || 0
}

// GET /api/classes/:id — one class, for its own detail page. Public, and
// deliberately carries no student identities; the roster is a separate
// authenticated route below.
// GET /api/classes/free-times?language=KO&tz=Europe/Madrid — for the
// create-class page: how many members learning that language are free in
// each part of the week, in the teacher's time zone (utils/freeTimes.js).
// Counts only, never names.
router.get('/free-times', requireAuth, async (req, res) => {
  try {
    const code = String(req.query.language || '').toUpperCase()
    if (!LANGUAGE_NAMES[code]) return res.status(400).json({ error: 'Unknown language' })
    const { data: learners, error } = await supabase.from('users').select('free_times, timezone')
      .contains('learn_languages', [code]).is('deleted_at', null).neq('id', req.userId)
    if (error) return fail(res, 500, 'Could not load free times', error)
    const told = (learners || []).filter(l => l.free_times?.length)
    res.json({ learners: (learners || []).length, total: told.length, counts: countFor(told, String(req.query.tz || 'Europe/Madrid')) })
  } catch (e) {
    fail(res, 500, 'Could not load free times', e)
  }
})

router.get('/:id', publicGetLimiter, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('classes')
      .select('*, teacher:users!teacher_id(id, first_name, last_name, photo_url), class_sessions(id, session_date, zoom_meeting_link, status, delayed_minutes)')
      .eq('id', req.params.id)
      .single()

    if (error || !data) return res.status(404).json({ error: 'Class not found' })
    // Spots left on the class page and its share preview (count only).
    await addTaken([data])
    res.json(data)
  } catch (e) {
    res.status(500).json({ error: 'Could not fetch class' })
  }
})

// GET /api/classes/:id/roster — who actually joined, per session. Teacher
// (or admin) only: this is the one place student names attach to a class,
// so it stays off the public detail route above.
//
// Enrollments hang off class_sessions, not classes, so a recurring class
// has a separate roster per occurrence — returned grouped that way rather
// than flattened, which would double-count a student who joined twice.
router.get('/:id/roster', requireAuth, async (req, res) => {
  try {
    const { data: cls, error } = await supabase
      .from('classes')
      .select('id, teacher_id, max_students')
      .eq('id', req.params.id)
      .single()

    if (error || !cls) return res.status(404).json({ error: 'Class not found' })
    if (req.userId !== cls.teacher_id && !(await isAdmin(req.userId))) {
      return res.status(403).json({ error: 'Only the teacher who created this class (or an admin) can see who joined' })
    }

    const { data: sessions } = await supabase
      .from('class_sessions')
      .select('id, session_date, status')
      .eq('class_id', cls.id)
      .order('session_date', { ascending: true })

    const sessionIds = (sessions || []).map(s => s.id)
    const { data: enrollments } = sessionIds.length
      ? await supabase
          .from('class_enrollments')
          .select('class_session_id, status, attended, no_show_at, student:users!user_id(id, first_name, last_name, photo_url, learn_details)')
          .in('class_session_id', sessionIds)
      : { data: [] }
    // Who opened the room, for "joined / never joined" after class.
    const { data: joins } = sessionIds.length
      ? await supabase.from('room_joins').select('session_id, user_id').in('session_id', sessionIds)
      : { data: [] }
    const joined = new Set((joins || []).map(j => `${j.session_id}|${j.user_id}`))

    res.json({
      max_students: cls.max_students,
      sessions: (sessions || []).map(s => ({
        ...s,
        students: (enrollments || [])
          .filter(e => e.class_session_id === s.id)
          .map(e => ({ ...e.student, status: e.status, attended: e.attended, no_show: Boolean(e.no_show_at), joined: joined.has(`${e.class_session_id}|${e.student?.id}`) }))
      }))
    })
  } catch (e) {
    console.error(e)
    res.status(500).json({ error: 'Could not fetch roster' })
  }
})

// Copies a teacher's own class PDF onto their new class. Null when there is
// nothing to copy or it fails: the class is created either way.
async function copyLessonPdf(sourceId, cls, userId) {
  try {
    const { data: src } = await supabase.from('classes').select('id, teacher_id, lesson_plan_url').eq('id', sourceId).maybeSingle()
    if (!src?.lesson_plan_url || src.teacher_id !== userId) return null
    const to = `class-${cls.id}.pdf`
    const { error } = await supabase.storage.from(CLASS_MATERIALS_BUCKET).copy(`class-${src.id}.pdf`, to)
    if (error) { console.error('[COPY_PDF]', error.message); return null }
    const { data: { publicUrl } } = supabase.storage.from(CLASS_MATERIALS_BUCKET).getPublicUrl(to)
    const { data } = await supabase.from('classes').update({ lesson_plan_url: `${publicUrl}?v=${Date.now()}` }).eq('id', cls.id).select().single()
    return data
  } catch (e) {
    console.error('[COPY_PDF]', e.message)
    return null
  }
}

router.post('/', requireAuth, requireVerifiedPhone, async (req, res) => {
  const {
    language_code, level, topic,
    title, description, max_students, duration_minutes,
    format, recurrence_type, recurrence_end_date, materials, scheduled_at, meeting_link,
    copy_pdf_from
  } = req.body

  if (!language_code || !level || !topic || !title) {
    return res.status(400).json({ error: 'language_code, level, topic, and title are required' })
  }
  if (!scheduled_at || isNaN(new Date(scheduled_at).getTime())) {
    return res.status(400).json({ error: 'A valid scheduled_at is required', field: 'scheduled_at' })
  }
  if (new Date(scheduled_at).getTime() <= Date.now()) {
    return res.status(400).json({ error: 'This time has already passed. Please pick a future time.', field: 'scheduled_at' })
  }
  // Bounded, not just positive: without the ceiling this passed anything
  // over 1 straight through to the database's CHECK constraint, which came
  // back to the teacher as a raw "violates check constraint" string.
  if (!isValidClassSize(max_students)) {
    return res.status(400).json({ error: CLASS_SIZE_ERROR })
  }
  if (!Number.isInteger(parseInt(duration_minutes)) || parseInt(duration_minutes) < 1) {
    return res.status(400).json({ error: 'duration_minutes must be a positive number' })
  }
  if (format === 'recurring') {
    if (!recurrence_type) {
      return res.status(400).json({ error: 'recurrence_type is required for recurring classes' })
    }
    if (!recurrence_end_date || isNaN(new Date(recurrence_end_date).getTime())) {
      return res.status(400).json({ error: 'A valid recurrence_end_date is required for recurring classes' })
    }
    if (new Date(recurrence_end_date).getTime() <= new Date(scheduled_at).getTime()) {
      return res.status(400).json({ error: 'recurrence_end_date must be after scheduled_at' })
    }
  }

  try {
    // Two missed classes in 30 days pause posting new ones (utils/noShow.js).
    const { data: limits } = await supabase.from('users').select('teaching_paused_until').eq('id', req.userId).single()
    if (limits?.teaching_paused_until && new Date(limits.teaching_paused_until) > new Date()) {
      return res.status(403).json({ error: `You missed classes you were teaching, so you can post new classes again on ${limits.teaching_paused_until.slice(0, 10)}.` })
    }

    const { data: cls, error } = await supabase
      .from('classes')
      .insert([{
        teacher_id: req.userId,
        language_code,
        level,
        topic,
        title,
        description,
        max_students: parseInt(max_students),
        duration_minutes: parseInt(duration_minutes),
        format,
        recurrence_type: format === 'recurring' ? recurrence_type : null,
        recurrence_end_date: format === 'recurring' ? new Date(recurrence_end_date).toISOString() : null,
        materials: materials || null,
        zoom_meeting_link: meeting_link || null,
        // No approval step (owner decision, 2026-11-19): a verified phone is
        // required to post (requireVerifiedPhone), and the admin is told
        // about every new teacher's first class and can hide it.
        status: 'approved',
        // "Call it off if fewer than 2 students" (utils/minTwo.js).
        min_two: req.body.min_two === true,
      }])
      .select()
      .single()

    if (error) {
      return fail(res, 400, 'Could not create the class', error)
    }

    // A recurring series is anchored to the teacher's timezone, so a 19:00
    // class stays 19:00 for the people attending it after the clocks change.
    // Only fetched on the recurring path — a single class has nothing to step,
    // so it shouldn't pay for the round trip. A null timezone falls back to
    // UTC inside buildSessionDates.
    let teacherTimeZone = null
    if (format === 'recurring') {
      const { data: teacher } = await supabase
        .from('users')
        .select('timezone')
        .eq('id', req.userId)
        .single()
      teacherTimeZone = teacher?.timezone || null
    }

    const sessionDates = format === 'recurring'
      ? buildSessionDates(scheduled_at, recurrence_type, recurrence_end_date, teacherTimeZone)
      : [new Date(scheduled_at)]

    const { error: sessionError } = await supabase
      .from('class_sessions')
      .insert(sessionDates.map(date => ({
        class_id: cls.id,
        session_date: date.toISOString(),
        zoom_meeting_link: meeting_link || null,
        status: 'scheduled'
      })))

    if (sessionError) {
      return fail(res, 400, 'Could not schedule the class sessions', sessionError)
    }

    // "Teach it again" reuses the PDF of the class it was copied from.
    const created = (copy_pdf_from && await copyLessonPdf(copy_pdf_from, cls, req.userId)) || cls
    // +1 banana for a first class posted within 7 days of joining
    // (utils/firstClassBonus.js); the page shows it on the success screen.
    const first_class_bonus = await grantFirstClassBonus(req.userId, cls.id).catch(e => {
      console.error('[FIRST_CLASS_BONUS]', e.message)
      return 0
    })
    res.status(201).json({ ...created, sessionCount: sessionDates.length, first_class_bonus })
    // After the response: the teacher shouldn't wait on other members' email.
    notifyClassAlerts(cls)
    const { count } = await supabase.from('classes').select('id', { count: 'exact', head: true }).eq('teacher_id', req.userId)
    if (count === 1) {
      const { data: teacher } = await supabase.from('users').select('first_name, last_name, email').eq('id', req.userId).single()
      notifyAdminsOfFirstClass(teacher, cls).catch(e => console.error('[FIRST_CLASS_NOTIFY]', e.message))
    }
  } catch (e) {
    console.log('CATCH ERROR:', e.message)
    fail(res, 500, 'Could not approve class', e)
  }
})

// Approving is refused when every session has already happened.
//
// The status flip on its own would be invisible: browse filters on
// hasUpcomingSession, so a class with no future date stays hidden however
// it is marked. The email is the real problem — it tells the teacher their
// class "is now live and students can join", which would be false, and it
// goes to a real address.
//
// This is a guard, not a sweep. One class reached that state in two months;
// a cron to expire them would be machinery for a queue one person reads.
router.post('/:id/approve', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { data: existing, error: findError } = await supabase
      .from('classes')
      .select('id, class_sessions(session_date, status)')
      .eq('id', req.params.id)
      .single()
    if (findError || !existing) return res.status(404).json({ error: 'Class not found' })
    if (!hasUpcomingSession(existing)) {
      return res.status(400).json({
        error: 'This class has no upcoming session. Ask the teacher to schedule a new date before approving.'
      })
    }

    const { data: cls, error } = await supabase
      .from('classes')
      .update({ status: 'approved' })
      .eq('id', req.params.id)
      .select('id, title, teacher_id, language_code, level')
      .single()
    if (error) return fail(res, 400, 'Could not approve class', error)

    const { data: teacher } = await supabase
      .from('users')
      .select('email, first_name')
      .eq('id', cls.teacher_id)
      .single()

    await sendEmail({
      to: teacher?.email,
      subject: `Your class '${cls.title}' has been approved!`,
      ...renderEmail({
        heading: 'Your class is live',
        paragraphs: [`Hi ${teacher?.first_name}, '${cls.title}' is approved. Students can join it now.`],
        button: { label: 'Open your dashboard', url: `${FRONTEND_URL}/dashboard` },
      }),
    })

    await logAdminAction(req.userId, 'approve_class', { targetType: 'class', targetId: Number(req.params.id) })
    res.json({ success: true })
    notifyClassAlerts(cls)
  } catch (e) {
    res.status(500).json({ error: 'Could not approve class' })
  }
})

router.post('/:id/reject', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { error } = await supabase
      .from('classes')
      .update({ status: 'rejected' })
      .eq('id', req.params.id)
    if (error) return fail(res, 400, 'Could not reject class', error)
    await logAdminAction(req.userId, 'reject_class', { targetType: 'class', targetId: Number(req.params.id) })
    res.json({ success: true })
  } catch (e) {
    res.status(500).json({ error: 'Could not reject class' })
  }
})

// Who may change a class: its own teacher (or an admin), and only while the
// class isn't cancelled. Shared by PATCH and the materials upload below so a
// change to the rule can't apply to one and miss the other.
//
// requireFuture gates the extra "and it hasn't happened yet" rule, which
// applies to what the class *is* — title, description — because rewriting
// those after the fact misrepresents something students already attended.
// Materials are deliberately exempt: handing out a recap, homework, or a
// corrected worksheet after the session is normal teaching, not rewriting
// history.
async function editableClassOr(classId, userId, { requireFuture = true } = {}) {
  const { data: cls, error } = await supabase
    .from('classes')
    .select('id, teacher_id, status')
    .eq('id', classId)
    .single()

  if (error || !cls) return { status: 404, error: 'Class not found' }
  if (userId !== cls.teacher_id && !(await isAdmin(userId))) {
    return { status: 403, error: 'Only the teacher who created this class (or an admin) can edit it' }
  }
  // Materials stay editable after a cancellation too (owner, 2026-11-27):
  // the chat and the PDF are how a teacher still helps the students.
  if (cls.status === 'cancelled' && requireFuture) {
    return { status: 400, error: 'This class has been cancelled and cannot be edited' }
  }

  if (requireFuture) {
    const { data: sessions } = await supabase
      .from('class_sessions')
      .select('id, session_date, status')
      .eq('class_id', cls.id)

    if (!hasFutureSession(sessions)) {
      return { status: 400, error: 'This class has already happened and cannot be edited' }
    }
  }
  return { cls }
}

// PATCH /api/classes/:id — title/description only. Time changes aren't
// supported here: with bookings possible and classes.status not having a
// per-time-slot concept once a class is recurring, the safer v1 answer is
// to force cancel + repost instead of allowing a time edit that could
// silently pull the rug out from under someone who already booked a slot.
router.patch('/:id', requireAuth, async (req, res) => {
  const { title, description, materials } = req.body
  try {
    // Only title/description carry the "not yet happened" rule; a
    // materials-only edit stays open after the session.
    const rewritesTheClass = title !== undefined || description !== undefined
    const gate = await editableClassOr(req.params.id, req.userId, { requireFuture: rewritesTheClass })
    if (gate.error) return res.status(gate.status).json({ error: gate.error })
    const cls = gate.cls

    const updates = {}
    if (title !== undefined) updates.title = title
    if (description !== undefined) updates.description = description
    // Empty string means "cleared", which is a real choice — store NULL for
    // it rather than an empty string so "no materials" is one state, not two.
    if (materials !== undefined) updates.materials = materials || null

    const { data: updated, error: updateError } = await supabase
      .from('classes')
      .update(updates)
      .eq('id', cls.id)
      .select()
      .single()

    if (updateError) return fail(res, 400, 'Could not update class', updateError)
    res.json(updated)
  } catch (e) {
    console.error(e)
    res.status(500).json({ error: 'Could not update class' })
  }
})

// POST /api/classes/:id/materials-pdf — replaces the class's materials PDF,
// or removes it when sent { pdf: null }.
//
// Base64 in a JSON body, mirroring the avatar upload in routes/users.js, so
// the browser never needs the anon key and storage policies can stay shut.
// The bucket independently enforces PDF-only and a 10MB ceiling, but both
// are re-checked here so a bad request fails with a useful message rather
// than a storage error.
router.post('/:id/materials-pdf', requireAuth, async (req, res) => {
  try {
    const gate = await editableClassOr(req.params.id, req.userId, { requireFuture: false })
    if (gate.error) return res.status(gate.status).json({ error: gate.error })
    const cls = gate.cls

    const path = `class-${cls.id}.pdf`

    // Explicit null clears it. Undefined would be an accident; only an
    // outright null counts as "remove this".
    if (req.body.pdf === null) {
      await supabase.storage.from(CLASS_MATERIALS_BUCKET).remove([path])
      const { data, error } = await supabase
        .from('classes')
        .update({ lesson_plan_url: null })
        .eq('id', cls.id)
        .select()
        .single()
      if (error) return fail(res, 400, 'Could not upload the PDF', error)
      return res.json(data)
    }

    const decoded = decodePdf(req.body.pdf)
    if (!decoded.ok) return res.status(400).json({ error: decoded.error })
    const buffer = decoded.buffer

    const { error: uploadError } = await supabase.storage
      .from(CLASS_MATERIALS_BUCKET)
      .upload(path, buffer, { contentType: 'application/pdf', upsert: true })
    if (uploadError) return fail(res, 400, 'Could not upload the PDF', uploadError)

    const { data: { publicUrl } } = supabase.storage
      .from(CLASS_MATERIALS_BUCKET)
      .getPublicUrl(path)

    // Cache-bust: the path is stable across re-uploads, so without this a
    // replaced PDF would keep serving the old cached copy.
    const versioned = `${publicUrl}?v=${Date.now()}`

    const { data, error } = await supabase
      .from('classes')
      .update({ lesson_plan_url: versioned })
      .eq('id', cls.id)
      .select()
      .single()

    if (error) return fail(res, 400, 'Could not upload the PDF', error)
    res.json(data)
  } catch (e) {
    console.error(e)
    res.status(500).json({ error: 'Could not upload the PDF' })
  }
})

// POST /api/classes/sessions/:sessionId/delay {minutes: 5|10|15} — the
// teacher is running late (owner, 2026-11-27). Moves the start, up to 15
// minutes in total (utils/classDelay.js), so the no-show cutoff moves with
// it, and tells every booked student; a student who can't stay may cancel
// with a refund (routes/enrollments.js). The 'class_starting_soon' type is
// reused because notifications.type is a closed CHECK list.
router.post('/sessions/:sessionId/delay', requireAuth, async (req, res) => {
  try {
    const { data: s, error } = await supabase.from('class_sessions')
      .select('id, session_date, status, delayed_minutes, teacher_checked_at, classes(id, title, teacher_id)')
      .eq('id', req.params.sessionId).maybeSingle()
    if (error) return fail(res, 400, 'Could not move the class', error)
    if (!s?.classes) return res.status(404).json({ error: 'Class not found' })
    if (s.classes.teacher_id !== req.userId) return res.status(403).json({ error: 'Only the teacher can move the start' })

    const minutes = Number(req.body?.minutes)
    const check = checkDelay({ sessionDate: s.session_date, delayedMinutes: s.delayed_minutes || 0, minutes,
      status: s.status, teacherCheckedAt: s.teacher_checked_at })
    if (!check.ok) return res.status(400).json({ error: check.error })

    // Only if nothing changed since the read: two quick presses must not
    // both add their minutes on top of the same start.
    const { data: moved, error: moveError } = await supabase.from('class_sessions')
      .update({ session_date: check.newDate.toISOString(), delayed_minutes: check.delayedMinutes })
      .eq('id', s.id).eq('session_date', s.session_date).eq('delayed_minutes', s.delayed_minutes || 0).select('id')
    if (moveError) return fail(res, 400, 'Could not move the class', moveError)
    if (!moved?.length) return res.status(409).json({ error: 'The start was just changed. Reload and try again.' })

    res.json({ session_date: check.newDate.toISOString(), delayed_minutes: check.delayedMinutes })

    // Tell the booked students; after the reply, so a slow email can't hold the teacher up.
    const { data: bookings } = await supabase.from('class_enrollments')
      .select('user_id, users(email, first_name, timezone)').eq('class_session_id', s.id).eq('status', 'confirmed')
    const rows = (bookings || []).map(b => ({ user_id: b.user_id, type: 'class_starting_soon', class_session_id: s.id,
      message: `⏰ '${s.classes.title}' starts ${minutes} minutes later. The teacher is running late. Can't make it now? Cancel and your banana comes back.` }))
    if (rows.length) {
      const { error: nError } = await supabase.from('notifications').insert(rows)
      if (nError) console.error('[CLASS_DELAY] notification failed', nError.message)
      else pushNotifications(rows)
    }
    for (const b of bookings || []) {
      const when = check.newDate.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: b.users?.timezone || 'Europe/Madrid' })
      await sendEmail({
        to: b.users?.email,
        subject: `'${s.classes.title}' starts ${minutes} minutes later: ${when}`,
        ...renderEmail({
          heading: `Your class starts at ${when} ⏰`,
          paragraphs: [
            `Hi ${b.users?.first_name || 'there'}, the teacher of '${s.classes.title}' is running a little late, so the class now starts ${minutes} minutes later, at ${when}.`,
            'Can\'t make the new time? Cancel the class and your banana comes back.',
          ],
          button: { label: 'See the class', url: `${FRONTEND_URL}/classes/${s.classes.id}` },
        }),
      })
    }
  } catch (e) {
    console.error('[CLASS_DELAY]', e.message)
    if (!res.headersSent) res.status(500).json({ error: 'Could not move the class' })
  }
})

// POST /api/classes/:id/cancel
// Idempotent — cancelling an already-cancelled class just returns success
// with refundedCount: 0 rather than erroring or refunding a second time
// (see utils/classCancellation.js). Side effects (refund, notify, cascade
// to class_sessions so the reminder cron stops picking these up) all live
// there rather than in a plain status-field PATCH, since cancellation does
// a lot more than flip one column.
router.post('/:id/cancel', requireAuth, async (req, res) => {
  try {
    const { data: cls, error } = await supabase
      .from('classes')
      .select('id, title, teacher_id, status')
      .eq('id', req.params.id)
      .single()

    if (error || !cls) return res.status(404).json({ error: 'Class not found' })

    if (req.userId !== cls.teacher_id && !(await isAdmin(req.userId))) {
      return res.status(403).json({ error: 'Only the teacher who created this class (or an admin) can cancel it' })
    }

    if (cls.status !== 'cancelled') {
      const { data: sessions } = await supabase
        .from('class_sessions')
        .select('id, session_date, status')
        .eq('class_id', cls.id)

      if (!hasFutureSession(sessions)) {
        return res.status(400).json({ error: 'This class has already happened and cannot be cancelled' })
      }
    }

    // An admin cancelling someone else's class must not tell its students
    // "cancelled by the teacher": the teacher did not cancel anything.
    const result = await cancelClass(cls.id, cls, { byPlatform: req.userId !== cls.teacher_id })
    res.json({ success: true, ...result })
  } catch (e) {
    console.error(e)
    res.status(500).json({ error: 'Could not cancel class' })
  }
})

module.exports = router
