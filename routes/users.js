const express = require('express')
const { loadStreak } = require('../utils/streak')
const { rollLucky, CLAIM_HOURS } = require('../utils/luckyTip')
const { grantBonus } = require('../utils/referrals')
const { cleanInterests } = require('../utils/interests')
const { cleanFreeTimes } = require('../utils/freeTimes')
const router = express.Router()
const { createClient } = require('@supabase/supabase-js')
const { requireAuth } = require('../middleware/auth')
const { getEarnedBadges } = require('../utils/badges')
const { publicGetLimiter } = require('../middleware/rateLimit')
const { isImplicitAutoSync, isValidTimezone } = require('../utils/timezonePolicy')
const { checkAndNotifyIfAlreadyLow } = require('../utils/lowCreditNudge')
const { isValidClassSize, CLASS_SIZE_ERROR } = require('../utils/classSize')
const { fail } = require('../utils/failure')
const { decodeImage } = require('../utils/imageUpload')
const { cleanImage } = require('../utils/imageClean')
const { parseUserQuery, MAX_RESULTS, FUZZY_THRESHOLD } = require('../utils/userSearch')
const { LANGUAGES, TEACH_PICK_LEVELS: TEACH_LEVELS, PROFILE_COLORS, cleanLearnDetails, cleanTeaching, MAX_TEACH } = require('../utils/profileFields')
const { decodeCertificate, cleanFileName, certificatePaths, CERTIFICATE_BUCKET } = require('../utils/certificateUpload')

// Everything the profile screen needs. PUBLIC_FIELDS omits email; the
// owner-only responses add it. notification_preferences and the teaching
// defaults are owner-only too — no one else needs to see your settings.
const PUBLIC_FIELDS = 'id, first_name, last_name, nationality, bio, photo_url, teach_language, teach_level, teach_languages, teach_levels, learn_languages, has_certificate, certificate_explanation, certificate_uploaded_at, profile_color, is_approved, current_streak, longest_streak, timezone, timezone_source, time_format, university_domain, university_verified_at, interests'
const USER_FIELDS = 'id, email, phone_verified, first_name, last_name, nationality, bio, photo_url, teach_language, teach_level, teach_languages, teach_levels, learn_languages, has_certificate, certificate_explanation, certificate_name, certificate_uploaded_at, learn_details, profile_color, is_approved, current_streak, longest_streak, timezone, timezone_source, time_format, notification_preferences, default_class_duration_minutes, default_max_students, university_domain, university_verified_at, tandem_open, interests, free_times'

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_KEY
)

// GET /api/users/:id
// GET /api/users/search?q= — find one person by name or by their code.
//
// Declared above /:id, which would otherwise swallow "search" as an id.
//
// Signed-in only, unlike the profile it links to. The profiles themselves
// are already public, so this exposes no new kind of data — what it changes
// is enumeration: with an id you look up one person, with a name you could
// harvest the list. Behind an account, that stays costly and attributable
// to someone who can be suspended.
//
// Returns what a result row needs and nothing more. The code is included
// because finding someone by name is how you get the code you then paste
// into a report.
const SEARCH_FIELDS = 'id, first_name, last_name, photo_url, nationality, teach_language, teach_level, teach_languages, teach_levels'

router.get('/search', requireAuth, publicGetLimiter, async (req, res) => {
  const parsed = parseUserQuery(req.query.q)
  if (!parsed.ok) return res.status(400).json({ error: parsed.error })

  try {
    let query = supabase.from('users').select(SEARCH_FIELDS).is('deleted_at', null)

    if (parsed.id) {
      query = query.eq('id', parsed.id)
    } else {
      // One .or() per word, and PostgREST ANDs separate filters — so
      // "Hamin Oh" becomes (first~Hamin or last~Hamin) AND (first~Oh or
      // last~Oh), which is what makes a full name match a split column.
      for (const term of parsed.terms) {
        query = query.or(`first_name.ilike.%${term}%,last_name.ilike.%${term}%`)
      }
    }

    const { data, error } = await query.limit(MAX_RESULTS)
    if (error) return fail(res, 400, 'Could not search', error)

    if (data && data.length) return res.json(data)

    // Nothing matched literally. Fall back to trigram similarity, which
    // turns "Hamn" into "Hamin" and makes word order stop mattering.
    //
    // A fallback rather than the primary search: an exact match that already
    // works must not start competing with a near-miss for the top row. Only
    // a dead end gets replaced.
    //
    // A missing function is not an error worth failing the request over —
    // the search worked, it just found nobody, which is the honest answer if
    // the migration has not been run yet.
    const { data: fuzzy, error: fuzzyError } = await supabase
      .rpc('search_users_fuzzy', { p_query: parsed.terms.join(' '), p_limit: MAX_RESULTS, p_threshold: FUZZY_THRESHOLD })

    if (fuzzyError) {
      console.error('[SEARCH] fuzzy fallback unavailable:', fuzzyError.message)
      return res.json([])
    }

    res.json((fuzzy || []).map(({ score, ...user }) => user))
  } catch (e) {
    console.error(e)
    res.status(500).json({ error: 'Could not search' })
  }
})

// GET /api/users/me — the signed-in member's own profile, with the
// owner-only fields (learning levels, certificate name, phone status).
// The profile page used to load the public /:id view, which lacks them, so
// saved learning levels looked empty after a reload and saving again would
// have erased them. Declared above /:id, which would otherwise take "me".
// PUT /api/users/me/free-times {free_times: ['1-evening', ...]} — when the
// member is usually free (utils/freeTimes.js). Owner-only; teachers only
// ever see counts.
router.put('/me/free-times', requireAuth, async (req, res) => {
  const free_times = cleanFreeTimes(req.body?.free_times)
  if (!free_times) return res.status(400).json({ error: 'Not a valid list of times' })
  const { error } = await supabase.from('users').update({ free_times }).eq('id', req.userId)
  if (error) return fail(res, 400, 'Could not save', error)
  res.json({ free_times })
})

router.get('/me', requireAuth, async (req, res) => {
  try {
    const { data, error } = await supabase.from('users').select(USER_FIELDS).eq('id', req.userId).single()
    if (error || !data) return fail(res, 404, 'User not found', error)
    const [badges, streak] = await Promise.all([getEarnedBadges(req.userId), loadStreak(req.userId, data).catch(() => null)])
    res.json({ ...data, ...(streak ? { current_streak: streak.current, longest_streak: streak.longest } : {}), badges })
  } catch (e) {
    res.status(500).json({ error: 'Could not fetch your profile' })
  }
})

// GET /api/users/me/streak — the streak and the days behind it, for the
// streak popup: { current, longest, this_week, at_risk, days: [{ date,
// kind: 'taught'|'attended', title, class_id }], stamps: { count, per,
// awarded_at }, teach_language, learn_languages }.
router.get('/me/streak', requireAuth, async (req, res) => {
  try {
    const { data } = await supabase.from('users').select('current_streak, longest_streak, teach_language, learn_languages').eq('id', req.userId).single()
    res.json({ ...(await loadStreak(req.userId, data)), teach_language: data?.teach_language || '', learn_languages: (data?.learn_languages || []).filter(Boolean) })
  } catch (e) {
    fail(res, 500, 'Could not load your streak', e)
  }
})

// POST /api/users/me/tip-roll — the daily tip asks whether it's a lucky one
// (utils/luckyTip.js). One roll a day: the day is claimed before rolling, so
// reloading can't roll again. An unclaimed win is offered again for 24 h.
router.post('/me/tip-roll', requireAuth, async (req, res) => {
  try {
    const now = new Date()
    const today = now.toISOString().slice(0, 10)
    const { data: u, error } = await supabase.from('users')
      .select('phone_verified, tip_roll_day, lucky_banana_at, lucky_pending_until').eq('id', req.userId).single()
    if (error || !u) return res.json({ lucky: false })
    if (u.lucky_pending_until && new Date(u.lucky_pending_until) > now) return res.json({ lucky: true })
    if (u.tip_roll_day === today) return res.json({ lucky: false })
    const { data: claimed } = await supabase.from('users').update({ tip_roll_day: today })
      .eq('id', req.userId).or(`tip_roll_day.is.null,tip_roll_day.neq.${today}`).select('id')
    if (!claimed?.length) return res.json({ lucky: false })
    const lucky = rollLucky({ phoneVerified: u.phone_verified, lastAwardAt: u.lucky_banana_at, now })
    if (lucky) {
      await supabase.from('users').update({ lucky_pending_until: new Date(now.getTime() + CLAIM_HOURS * 3600 * 1000).toISOString() }).eq('id', req.userId)
    }
    res.json({ lucky })
  } catch (e) {
    console.error('[LUCKY]', e.message)
    res.json({ lucky: false })
  }
})

// POST /api/users/me/lucky-claim — pay the lucky banana. Claiming clears the
// pending win first, so a double click pays once; a banana that fails to
// land puts the offer back.
router.post('/me/lucky-claim', requireAuth, async (req, res) => {
  try {
    const now = new Date()
    const { data: u } = await supabase.from('users').select('lucky_pending_until').eq('id', req.userId).single()
    const { data: claimed } = await supabase.from('users')
      .update({ lucky_pending_until: null, lucky_banana_at: now.toISOString() })
      .eq('id', req.userId).gt('lucky_pending_until', now.toISOString()).select('id')
    if (!claimed?.length) return res.status(409).json({ error: 'This lucky banana is no longer available' })
    if (!(await grantBonus(req.userId, 'Lucky tip'))) {
      await supabase.from('users').update({ lucky_pending_until: u?.lucky_pending_until, lucky_banana_at: null }).eq('id', req.userId)
      return res.status(502).json({ error: 'tips.claimFailed' })
    }
    res.json({ ok: true })
  } catch (e) {
    fail(res, 500, 'tips.claimFailed', e)
  }
})

// The photo on the member's Google account, for the welcome flow's "Use my
// Google photo". Only Google's own image host is fetched, at 400px.
async function googlePhotoUrl(userId) {
  const { data: me } = await supabase.from('users').select('google_id').eq('id', userId).single()
  if (!me?.google_id) return null
  const { data } = await supabase.auth.admin.getUserById(me.google_id)
  const raw = data?.user?.user_metadata?.avatar_url || data?.user?.user_metadata?.picture
  if (!raw) return null
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:' || !url.hostname.endsWith('.googleusercontent.com')) return null
    return url.href.replace(/=s\d+(-c)?$/, '=s400-c')
  } catch {
    return null
  }
}

// GET /api/users/me/google-photo — { url } to preview, or 404.
router.get('/me/google-photo', requireAuth, async (req, res) => {
  try {
    const url = await googlePhotoUrl(req.userId)
    if (!url) return res.status(404).json({ error: 'No Google photo' })
    res.json({ url })
  } catch (e) {
    fail(res, 500, 'Could not load your Google photo', e)
  }
})

// POST /api/users/me/google-photo — copies it into our storage as the
// member's photo (Google's link can change; ours doesn't).
router.post('/me/google-photo', requireAuth, async (req, res) => {
  try {
    const url = await googlePhotoUrl(req.userId)
    if (!url) return res.status(404).json({ error: 'No Google photo' })
    const response = await fetch(url, { signal: AbortSignal.timeout(10000) })
    if (!response.ok) return res.status(502).json({ error: 'Could not fetch your Google photo' })
    const buffer = Buffer.from(await response.arrayBuffer())
    const type = response.headers.get('content-type') || 'image/jpeg'
    const decoded = decodeImage(`data:${type};base64,${buffer.toString('base64')}`, { maxBytes: MAX_AVATAR_BYTES })
    if (!decoded.ok) return res.status(400).json({ error: decoded.error })
    const { data, error } = await storeAvatar(req.userId, decoded)
    if (error) return fail(res, 400, 'Could not save your Google photo', error)
    res.json(data)
  } catch (e) {
    fail(res, 500, 'Could not save your Google photo', e)
  }
})

router.get('/:id', publicGetLimiter, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('users')
      .select(PUBLIC_FIELDS + ', deleted_at')
      .eq('id', req.params.id)
      .single()

    // A deleted account is gone as far as the public is concerned — the row
    // only survives to keep other members' class history intact, so serving
    // it here would leave an anonymized ghost profile in the directory and
    // in teacher search.
    if (error || data?.deleted_at) return res.status(404).json({ error: 'User not found' })

    const { deleted_at, ...publicProfile } = data
    const [badges, streak] = await Promise.all([getEarnedBadges(req.params.id), loadStreak(data.id, data).catch(() => null)])
    res.json({ ...publicProfile, ...(streak ? { current_streak: streak.current, longest_streak: streak.longest } : {}), badges })
  } catch (e) {
    res.status(500).json({ error: 'Could not fetch user' })
  }
})

const MAX_AVATAR_BYTES = 5 * 1024 * 1024

// POST /api/users/:id/avatar
// Uploads through the service-role key instead of the frontend hitting
// Supabase Storage directly, so the storage.objects policies don't need to
// stay open to the public anon key just for logged-in users to upload.
// Saves a decoded image as the member's photo and returns their profile.
// Re-saved without hidden data first (utils/imageClean.js): photos are
// public and phone photos can carry the GPS position they were taken at.
async function storeAvatar(userId, decoded) {
  const clean = await cleanImage(decoded.buffer)
  const path = `avatars/${userId}.${clean.ext}`
  const { error: uploadError } = await supabase.storage
    .from('avatars')
    .upload(path, clean.buffer, { contentType: clean.mime, upsert: true })
  if (uploadError) return { error: uploadError }
  // An older photo saved under another extension would stay public.
  await supabase.storage.from('avatars')
    .remove(['jpg', 'png', 'webp'].filter(e => e !== clean.ext).map(e => `avatars/${userId}.${e}`))
  const { data: { publicUrl } } = supabase.storage.from('avatars').getPublicUrl(path)
  // Versioned: the path stays the same when the photo changes, so caches
  // would otherwise keep the old one.
  return supabase.from('users').update({ photo_url: `${publicUrl}?v=${Date.now()}` })
    .eq('id', userId).select(USER_FIELDS).single()
}

router.post('/:id/avatar', requireAuth, async (req, res) => {
  if (req.userId !== parseInt(req.params.id)) {
    return res.status(403).json({ error: 'You can only edit your own profile' })
  }

  // Shared decoder: it checks the magic bytes, not just the declared type.
  // This path used to trust the content type in the data URL, which meant
  // anything at all could be stored under a .png in a public bucket.
  const decoded = decodeImage(req.body.image, { maxBytes: MAX_AVATAR_BYTES })
  if (!decoded.ok) return res.status(400).json({ error: decoded.error })

  try {
    const { data, error } = await storeAvatar(req.userId, decoded)
    if (error) return fail(res, 400, 'Could not upload avatar', error)
    res.json(data)
  } catch (e) {
    res.status(500).json({ error: 'Could not upload avatar' })
  }
})

// POST /api/users/:id/certificate — a teacher's language certificate.
//
// Private bucket, unlike avatars: a certificate can show a date of birth or
// an ID number. Students only learn that one is on file
// (certificate_uploaded_at); admins open it through a signed link
// (routes/admin.js). Shown as soon as it is uploaded, no review step; an
// admin can remove it.
router.post('/:id/certificate', requireAuth, async (req, res) => {
  if (req.userId !== parseInt(req.params.id)) {
    return res.status(403).json({ error: 'You can only edit your own profile' })
  }
  const decoded = decodeCertificate(req.body.file)
  if (!decoded.ok) return res.status(400).json({ error: decoded.error })

  try {
    // Replacing a PDF with a JPG would otherwise leave the PDF behind.
    await supabase.storage.from(CERTIFICATE_BUCKET).remove(certificatePaths(req.userId))
    const path = `${req.userId}.${decoded.ext}`
    const { error: uploadError } = await supabase.storage
      .from(CERTIFICATE_BUCKET)
      .upload(path, decoded.buffer, { contentType: decoded.mime, upsert: true })
    if (uploadError) return fail(res, 400, 'Could not upload the certificate', uploadError)

    const { data, error } = await supabase
      .from('users')
      .update({
        certificate_path: path,
        certificate_name: cleanFileName(req.body.name),
        certificate_uploaded_at: new Date().toISOString(),
        has_certificate: true,
      })
      .eq('id', req.userId)
      .select(USER_FIELDS)
      .single()
    if (error) return fail(res, 400, 'Could not upload the certificate', error)
    res.json(data)
  } catch (e) {
    console.error('[CERTIFICATE]', e.message)
    res.status(500).json({ error: 'Could not upload the certificate' })
  }
})

router.delete('/:id/certificate', requireAuth, async (req, res) => {
  if (req.userId !== parseInt(req.params.id)) {
    return res.status(403).json({ error: 'You can only edit your own profile' })
  }
  try {
    await supabase.storage.from(CERTIFICATE_BUCKET).remove(certificatePaths(req.userId))
    const { data, error } = await supabase
      .from('users')
      .update({ certificate_path: null, certificate_name: null, certificate_uploaded_at: null })
      .eq('id', req.userId)
      .select(USER_FIELDS)
      .single()
    if (error) return fail(res, 400, 'Could not remove the certificate', error)
    res.json(data)
  } catch (e) {
    res.status(500).json({ error: 'Could not remove the certificate' })
  }
})

// PATCH /api/users/:id
router.patch('/:id', requireAuth, async (req, res) => {
  if (req.userId !== parseInt(req.params.id)) {
    return res.status(403).json({ error: 'You can only edit your own profile' })
  }
  const allowed = ['bio', 'nationality', 'photo_url', 'teach_language', 'teach_level', 'learn_languages', 'learn_details', 'profile_color', 'has_certificate', 'certificate_explanation', 'first_name', 'last_name', 'timezone', 'timezone_source', 'time_format', 'notification_preferences', 'default_class_duration_minutes', 'default_max_students', 'interests', 'teach_languages', 'teach_levels']
  // Registration checks these and this route did not, so a value set
  // correctly at signup could be replaced with anything afterwards. That is
  // how a translated label — "원어민" instead of "Native" — was stored as a
  // level: the profile form sent whatever text its button showed.
  if (req.body.teach_level !== undefined && req.body.teach_level !== '' && req.body.teach_level !== null
      && !TEACH_LEVELS.includes(req.body.teach_level)) {
    return res.status(400).json({ error: 'That is not a valid teaching level' })
  }
  if (req.body.teach_language !== undefined && req.body.teach_language !== '' && req.body.teach_language !== null
      && !LANGUAGES.includes(req.body.teach_language)) {
    return res.status(400).json({ error: 'That is not a language we support' })
  }
  // Checked against the learn_languages sent alongside it: the form writes
  // both, and a level for a language no longer ticked is dropped.
  if (req.body.learn_details !== undefined) {
    const cleaned = cleanLearnDetails(req.body.learn_details, req.body.learn_languages)
    if (!cleaned.ok) return res.status(400).json({ error: cleaned.error })
    req.body.learn_details = cleaned.value
  }
  // Up to 3 teaching languages with a level each (owner, 2026-12-01). The
  // first becomes teach_language / teach_level, so the single-language
  // fields always agree with the list. A lone teach_language (an older
  // form) is moved to the front of the list instead of replacing it.
  if (req.body.teach_languages !== undefined) {
    const teaching = cleanTeaching(req.body.teach_languages, req.body.teach_levels)
    if (!teaching.ok) return res.status(400).json({ error: teaching.error })
    Object.assign(req.body, teaching.value)
  } else if (req.body.teach_language) {
    const { data: cur } = await supabase.from('users').select('teach_languages, teach_levels').eq('id', req.userId).single()
    const list = [req.body.teach_language, ...(cur?.teach_languages || []).filter(l => l !== req.body.teach_language)].slice(0, MAX_TEACH)
    const levels = { ...(cur?.teach_levels || {}) }
    if (req.body.teach_level) levels[req.body.teach_language] = req.body.teach_level
    req.body.teach_languages = list
    req.body.teach_levels = Object.fromEntries(list.map(l => [l, levels[l] || 'Native']))
  }
  if (req.body.interests !== undefined) {
    const interests = cleanInterests(req.body.interests)
    if (!interests) return res.status(400).json({ error: 'Send your interests as a list' })
    req.body.interests = interests
  }
  // null goes back to the default colour.
  if (req.body.profile_color !== undefined && req.body.profile_color !== null && !PROFILE_COLORS.includes(req.body.profile_color)) {
    return res.status(400).json({ error: 'That is not one of the card colours' })
  }
  if (req.body.timezone !== undefined && !isValidTimezone(req.body.timezone)) {
    return res.status(400).json({ error: 'That is not a valid time zone' })
  }

  const updates = {}
  for (const key of allowed) {
    if (req.body[key] !== undefined) updates[key] = req.body[key]
  }

  // Null clears the default, which is allowed; any other value has to be a
  // size a class could actually be created with, or the database's CHECK
  // would reject it with a raw constraint string.
  if (updates.default_max_students != null && !isValidClassSize(updates.default_max_students)) {
    return res.status(400).json({ error: CLASS_SIZE_ERROR })
  }

  try {
    // Once someone has deliberately picked a zone, the login-time
    // auto-detect sync must not silently overwrite it. Guarded here rather
    // than in the caller so it holds for any client, not just the one that
    // remembers to check. See utils/timezonePolicy.js for why this keys off
    // "no timezone_source sent" rather than "source isn't manual".
    if (isImplicitAutoSync(updates)) {
      const { data: current } = await supabase
        .from('users')
        .select('timezone_source')
        .eq('id', req.params.id)
        .single()
      if (current?.timezone_source === 'manual') delete updates.timezone
    }

    // A suppressed auto-sync can empty this out. An empty .update() errors,
    // so return the row unchanged instead — nothing to write is a success,
    // not a failure.
    if (Object.keys(updates).length === 0) {
      const { data } = await supabase
        .from('users')
        .select(USER_FIELDS)
        .eq('id', req.params.id)
        .single()
      return res.json(data)
    }

    const { data, error } = await supabase
      .from('users')
      .update(updates)
      .eq('id', req.params.id)
      .select(USER_FIELDS)
      .single()

    if (error) return fail(res, 400, 'Could not update user', error)
    res.json(data)

    // Fire-and-forget, after the response: someone re-enabling the nudge
    // while already low shouldn't wait on their next credit spend to hear
    // about it. Not gated on "was it previously off" — checkAndNotifyIfAlreadyLow
    // is idempotent per low-balance episode, so a redundant call is a no-op.
    if (updates.notification_preferences?.low_credit_nudge === true) {
      checkAndNotifyIfAlreadyLow(req.params.id)
    }
  } catch (e) {
    res.status(500).json({ error: 'Could not update user' })
  }
})

module.exports = router
