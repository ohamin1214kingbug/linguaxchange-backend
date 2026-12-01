jest.mock('@supabase/supabase-js', () => ({ createClient: () => ({}) }))
const { cleanTeaching, teachLangs } = require('../utils/profileFields')
const { tandemMatches, openPeople, groupSide } = require('../utils/tandem')

test('up to 3 languages, levels from B2 up, the first is the main one', () => {
  const r = cleanTeaching(['ko', 'EN', 'KO'], { KO: 'Native', EN: 'C1' })
  expect(r).toEqual({ ok: true, value: { teach_languages: ['KO', 'EN'], teach_levels: { KO: 'Native', EN: 'C1' }, teach_language: 'KO', teach_level: 'Native' } })
  expect(cleanTeaching(['KO', 'EN', 'ES', 'DE']).ok).toBe(false)
  expect(cleanTeaching(['KO'], { KO: 'B1' }).ok).toBe(false)
  expect(cleanTeaching(['XX']).ok).toBe(false)
  expect(cleanTeaching('KO').ok).toBe(false)
  expect(cleanTeaching([]).value.teach_language).toBeNull()
})

test('the list falls back to the single column for older rows', () => {
  expect(teachLangs({ teach_language: 'ES' })).toEqual(['ES'])
  expect(teachLangs({ teach_language: 'ES', teach_languages: ['ES', 'EN'] })).toEqual(['ES', 'EN'])
  expect(teachLangs({})).toEqual([])
})

test('matching uses every language someone teaches, and every language I teach', () => {
  const me = { id: 1, teach_languages: ['KO', 'EN'], learn_languages: ['ES'] }
  const others = [
    { id: 2, teach_languages: ['DE', 'ES'], learn_languages: ['EN'] }, // teaches ES (2nd) and learns my 2nd: perfect
    { id: 3, teach_language: 'ES', learn_languages: ['FR'] },          // older row, one way
    { id: 4, teach_languages: ['FR'], learn_languages: ['KO'] },        // teaches nothing I learn
  ]
  expect(tandemMatches(me, others).map(u => [u.id, u.perfect])).toEqual([[2, true], [3, false]])
  expect(openPeople(me, others).map(u => [u.id, u.forMe, u.teach_languages])).toEqual([[2, true, ['DE', 'ES']], [3, true, ['ES']], [4, false, ['FR']]])
})

test('a tandem group side is any language the member teaches', () => {
  expect(groupSide({ lang_a: 'ES', lang_b: 'EN' }, ['KO', 'EN'])).toBe('b')
  expect(groupSide({ lang_a: 'ES', lang_b: 'EN' }, 'ES')).toBe('a')
  expect(groupSide({ lang_a: 'ES', lang_b: 'EN' }, ['KO'])).toBeNull()
})
