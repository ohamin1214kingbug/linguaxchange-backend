// The values a profile may hold, shared by the two routes that write them.
//
// Registration validated these and PATCH did not, so a level could be set
// correctly at signup and replaced with anything at all afterwards — which
// is how a translated label ended up stored as a level.
// Every language members can teach and learn. Chinese and Japanese joined
// on 2026-12-01 (they were alert-only before). The other utils read this
// list rather than keeping their own copies.
const LANGUAGES = ['KO', 'ES', 'DE', 'EN', 'PT', 'FR', 'IT', 'ZH', 'JA']

// 'Native' is a value, not a label. Whatever the interface shows a Korean
// speaker, what gets stored is this string, or the comparison below fails
// and every reader has to guess.
const TEACH_LEVELS = ['A1', 'A2', 'B1', 'B2', 'C1', 'C2', 'Native']

// Someone learning a language is not a native speaker of it.
const LEARN_LEVELS = TEACH_LEVELS.filter(level => level !== 'Native')
const LEARN_NOTE_MAX = 200

// learn_details is { [languageCode]: { level, note } }, written as a whole
// by the profile form. Returns { ok, value } with empty entries dropped and
// notes trimmed, or { ok: false, error }. Only languages in learnLanguages
// are kept: un-ticking a language drops its detail too, instead of leaving a
// level behind for a language the member no longer lists.
function cleanLearnDetails(details, learnLanguages) {
  if (details === null || typeof details !== 'object' || Array.isArray(details)) {
    return { ok: false, error: 'Learning details must be an object' }
  }
  const listed = new Set(Array.isArray(learnLanguages) ? learnLanguages : [])
  const value = {}
  for (const [code, entry] of Object.entries(details)) {
    if (!LANGUAGES.includes(code)) return { ok: false, error: 'That is not a language we support' }
    if (!listed.has(code) || !entry || typeof entry !== 'object') continue
    const level = entry.level || null
    const note = typeof entry.note === 'string' ? entry.note.trim() : ''
    if (level !== null && !LEARN_LEVELS.includes(level)) return { ok: false, error: 'That is not a valid level' }
    if (note.length > LEARN_NOTE_MAX) return { ok: false, error: `Keep each description under ${LEARN_NOTE_MAX} characters` }
    if (level || note) value[code] = { level, note }
  }
  return { ok: true, value }
}

// The card colours a member can pick. Same list as the CHECK in
// migrations/add_profile_color.sql and lib/profileColors.js in the frontend.
const PROFILE_COLORS = ['yellow', 'blue', 'coral', 'green', 'purple', 'teal', 'white']

// Up to 3 teaching languages, each with a level from B2 up (owner,
// 2026-12-01). The first is the main one, mirrored into teach_language /
// teach_level for everything that only knows one.
const TEACH_PICK_LEVELS = ['Native', 'C2', 'C1', 'B2']
const MAX_TEACH = 3

// The languages a member teaches, main first; falls back to the single
// column for rows written before the list existed.
function teachLangs(u) {
  if (Array.isArray(u?.teach_languages) && u.teach_languages.length) return u.teach_languages
  return u?.teach_language ? [u.teach_language] : []
}

// Pure. { ok, value: { teach_languages, teach_levels, teach_language,
// teach_level } } or { ok: false, error }. An empty list clears teaching.
function cleanTeaching(languages, levels = {}) {
  if (!Array.isArray(languages)) return { ok: false, error: 'Send your teaching languages as a list' }
  const list = [...new Set(languages.map(l => String(l || '').toUpperCase()))]
  if (list.length > MAX_TEACH) return { ok: false, error: `You can teach up to ${MAX_TEACH} languages` }
  if (list.some(l => !LANGUAGES.includes(l))) return { ok: false, error: 'That is not a language we support' }
  const teach_levels = {}
  for (const l of list) {
    const level = (levels || {})[l] || 'Native'
    if (!TEACH_PICK_LEVELS.includes(level)) return { ok: false, error: 'Teaching levels start at B2' }
    teach_levels[l] = level
  }
  return { ok: true, value: { teach_languages: list, teach_levels, teach_language: list[0] || null, teach_level: list[0] ? teach_levels[list[0]] : null } }
}

module.exports = { LANGUAGES, TEACH_LEVELS, LEARN_LEVELS, LEARN_NOTE_MAX, PROFILE_COLORS, cleanLearnDetails, TEACH_PICK_LEVELS, MAX_TEACH, teachLangs, cleanTeaching }
