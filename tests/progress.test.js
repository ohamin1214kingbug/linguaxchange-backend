// The Progress tab's saves (routes/progress.js): what a level check may
// contain, and how ticks and practice scores are stored.
jest.mock('@supabase/supabase-js', () => ({ createClient: () => ({}) }))
const { cleanCheck, applyStudy } = require('../routes/progress')

test('a level check is kept only with a real language, level and score', () => {
  const ok = cleanCheck({
    language_code: 'ES', level: 'B1', correct: 7, total: 12,
    per_level: { A1: [3, 3], A2: [3, 3], B1: [1, 3], ZZ: [1, 1], B2: [4, 3] },
    missed: [{ level: 'B1', prompt: 'Si tuviera tiempo, ___ más.', given: 'viajo', right: 'viajaría' }, { level: 'XX', prompt: 'bad' }],
  })
  expect(ok.per_level).toEqual({ A1: [3, 3], A2: [3, 3], B1: [1, 3] })
  expect(ok.missed).toEqual([{ level: 'B1', prompt: 'Si tuviera tiempo, ___ más.', given: 'viajo', right: 'viajaría' }])
  expect(cleanCheck({ language_code: 'RU', level: 'A1', correct: 1, total: 12 })).toBeNull()
  expect(cleanCheck({ language_code: 'ES', level: 'A1', correct: 13, total: 12 })).toBeNull()
  expect(cleanCheck({ language_code: 'ES', level: 'A1', correct: 0, total: 0 })).toBeNull()
})

test('ticks and practice scores are stored per language, level and item', () => {
  let p = applyStudy({}, { language_code: 'ES', level: 'A2', kind: 'can', index: 2, value: true })
  p = applyStudy(p, { language_code: 'ES', level: 'A2', kind: 'can', index: 0, value: true })
  p = applyStudy(p, { language_code: 'ES', level: 'A2', kind: 'practice', index: 1, value: [2, 3] })
  expect(p).toEqual({ ES: { A2: { can: [0, 2], practice: { 1: [2, 3] } } } })
  p = applyStudy(p, { language_code: 'ES', level: 'A2', kind: 'can', index: 2, value: false })
  expect(p.ES.A2.can).toEqual([0])
  expect(applyStudy(p, { language_code: 'ES', level: 'A2', kind: 'practice', index: 1, value: [4, 3] })).toBeNull()
  expect(applyStudy(p, { language_code: 'ES', level: 'A2', kind: 'can', index: 1, value: 'yes' })).toBeNull()
  expect(applyStudy(p, { language_code: 'ES', level: 'A2', kind: 'other', index: 1, value: true })).toBeNull()
})

test('a member can set their own level; it is kept with the time they set it', () => {
  const p = applyStudy({ DE: { B2: { can: [1] } } }, { language_code: 'DE', level: 'B1', kind: 'level' }, new Date('2026-12-04T10:00:00Z'))
  expect(p.DE).toEqual({ B2: { can: [1] }, level: { level: 'B1', at: '2026-12-04T10:00:00.000Z' } })
  expect(applyStudy({}, { language_code: 'DE', level: 'Z9', kind: 'level' })).toBeNull()
})
