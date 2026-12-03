// The dashboard's Progress tab (owner-approved sample, 2026-12-04;
// migrations/add_study_progress.sql). Guide pages save each finished level
// check and what the member ticks ("I can…") or scores in a guide's practice;
// the tab reads it all back with their classes per language.
const express = require('express')
const router = express.Router()
const { createClient } = require('@supabase/supabase-js')
const { requireAuth } = require('../middleware/auth')
const { LANGUAGES } = require('../utils/profileFields')
const { fail } = require('../utils/failure')

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY)

const LEVELS = ['A1', 'A2', 'B1', 'B2', 'C1', 'C2']
const text = (s, max = 300) => (typeof s === 'string' ? s.slice(0, max) : null)
const count = n => Number.isInteger(n) && n >= 0 && n <= 50

// Pure. A level check as the guide page sends it, cleaned, or null.
function cleanCheck(body = {}) {
  const { language_code, level, correct, total } = body
  if (!LANGUAGES.includes(language_code) || !LEVELS.includes(level)) return null
  if (!count(correct) || !count(total) || correct > total || total === 0) return null
  const per_level = {}
  for (const [lv, pair] of Object.entries(body.per_level || {})) {
    if (LEVELS.includes(lv) && Array.isArray(pair) && count(pair[0]) && count(pair[1]) && pair[0] <= pair[1]) per_level[lv] = [pair[0], pair[1]]
  }
  const missed = (Array.isArray(body.missed) ? body.missed : []).slice(0, 20)
    .filter(m => m && LEVELS.includes(m.level) && text(m.prompt))
    .map(m => ({ level: m.level, prompt: text(m.prompt), given: text(m.given), right: text(m.right) }))
  return { language_code, level, correct, total, per_level, missed }
}

// Pure. Applies one tick or practice score to study_progress, or returns null
// when the change isn't valid.
//   kind 'can':      value true/false     (an "I can…" item)
//   kind 'practice': value [right, total] (a grammar topic's practice)
function applyStudy(progress = {}, { language_code, level, kind, index, value } = {}, now = new Date()) {
  if (!LANGUAGES.includes(language_code) || !LEVELS.includes(level)) return null
  // The level the member says they're at (owner, 2026-12-04: "my level is
  // B1" after a check said B2). Shown until they take a newer level check.
  if (kind === 'level') {
    const next = JSON.parse(JSON.stringify(progress || {}))
    ;(next[language_code] ||= {}).level = { level, at: now.toISOString() }
    return next
  }
  if (!Number.isInteger(index) || index < 0 || index > 50) return null
  const next = JSON.parse(JSON.stringify(progress || {}))
  const spot = ((next[language_code] ||= {})[level] ||= {})
  if (kind === 'can') {
    if (typeof value !== 'boolean') return null
    const set = new Set(spot.can || [])
    if (value) set.add(index); else set.delete(index)
    spot.can = [...set].sort((a, b) => a - b)
    return next
  }
  if (kind === 'practice') {
    if (!Array.isArray(value) || !count(value[0]) || !count(value[1]) || value[0] > value[1]) return null
    spot.practice = { ...(spot.practice || {}), [index]: [value[0], value[1]] }
    return next
  }
  return null
}

// GET /api/progress — level checks (newest first), ticks and practice,
// classes attended per language with their minutes, and tandem calls held.
router.get('/', requireAuth, async (req, res) => {
  try {
    const [{ data: checks, error }, { data: me }, { data: attended }, { data: tandems }] = await Promise.all([
      supabase.from('level_checks').select('language_code, level, correct, total, per_level, missed, created_at')
        .eq('user_id', req.userId).order('created_at', { ascending: false }).limit(60),
      supabase.from('users').select('study_progress').eq('id', req.userId).single(),
      supabase.from('class_enrollments').select('class_sessions(classes(language_code, duration_minutes))')
        .eq('user_id', req.userId).eq('status', 'attended'),
      supabase.from('tandems').select('id').or(`requester_id.eq.${req.userId},partner_id.eq.${req.userId}`),
    ])
    if (error) return fail(res, 400, 'Could not load your progress', error)
    const ids = (tandems || []).map(t => t.id)
    const { count: tandemCalls } = ids.length
      ? await supabase.from('tandem_calls').select('id', { count: 'exact', head: true }).in('tandem_id', ids).in('outcome', ['met', 'met_other'])
      : { count: 0 }
    const classes = {}
    for (const e of attended || []) {
      const cls = e.class_sessions?.classes
      if (!cls) continue
      const c = (classes[cls.language_code] ||= { count: 0, minutes: 0 })
      c.count += 1
      c.minutes += cls.duration_minutes || 0
    }
    res.json({ checks: checks || [], study: me?.study_progress || {}, classes, tandem_calls: tandemCalls || 0 })
  } catch (e) {
    fail(res, 500, 'Could not load your progress', e)
  }
})

// POST /api/progress/level-check — a finished level check from a guide page.
router.post('/level-check', requireAuth, async (req, res) => {
  const check = cleanCheck(req.body)
  if (!check) return res.status(400).json({ error: 'Not a valid level check' })
  try {
    const { error } = await supabase.from('level_checks').insert([{ user_id: req.userId, ...check }])
    if (error) return fail(res, 400, 'Could not save your level check', error)
    res.status(201).json({ saved: true })
  } catch (e) {
    fail(res, 500, 'Could not save your level check', e)
  }
})

// PUT /api/progress/study {language_code, level, kind, index, value}
// ponytail: read-modify-write of one JSON column; two tabs ticking at the
// same instant can lose a tick, which the member just ticks again.
router.put('/study', requireAuth, async (req, res) => {
  try {
    const { data: me } = await supabase.from('users').select('study_progress').eq('id', req.userId).single()
    const next = applyStudy(me?.study_progress, req.body || {})
    if (!next) return res.status(400).json({ error: 'Not a valid change' })
    const { error } = await supabase.from('users').update({ study_progress: next }).eq('id', req.userId)
    if (error) return fail(res, 400, 'Could not save', error)
    res.json({ study: next })
  } catch (e) {
    fail(res, 500, 'Could not save', e)
  }
})

module.exports = router
module.exports.cleanCheck = cleanCheck
module.exports.applyStudy = applyStudy
