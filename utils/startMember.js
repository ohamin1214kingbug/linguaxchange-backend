// What happens once a member counts as verified: their banana account opens
// with the starting bananas. Shared by the phone step (routes/auth.js
// /add-phone) and the admin's "Verify by hand" for countries our SMS can't
// reach (routes/admin.js; Twilio stopped delivering to Cuba on 2025-09-15).
const { createClient } = require('@supabase/supabase-js')
const { sendEmail } = require('./mailer')
const { renderEmail } = require('./emailTemplate')
const { FRONTEND_URL } = require('./frontendUrl')
const { grantSurveyBanana } = require('./surveyBanana')

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY)

// Enough to attend a few classes before a new user hits 0 and needs to
// teach (or buy, once that exists) to keep participating.
const SIGNUP_CREDIT_GRANT = 3

// New members start on the tandem list (owner, 2026-12-04: routes/auth.js
// signup and /add-phone, admin Verify by hand); their first email says so.
const TANDEM_LINE = {
  en: "🤝 We've also put you on the tandem list, so members who speak the languages you're learning can say hello and practise with you one-to-one, free. Not for you? Turn off “Find me a partner” on the Tandem page whenever you like.",
  es: "🤝 También te hemos puesto en la lista de tándem, así que los miembros que hablan los idiomas que estás aprendiendo pueden saludarte y practicar contigo uno a uno, gratis. ¿No te interesa? Desactiva “Buscarme un compañero” en la página de Tándem cuando quieras.",
}

// Both sign-up paths send this. Until 2026-11 only Google sign-ups did.
function sendWelcomeEmail({ email, first_name }) {
  return sendEmail({
    to: email,
    subject: 'Welcome to GongbuLeng!',
    ...renderEmail({
      heading: `Welcome, ${first_name}!`,
      paragraphs: [
        `You start with ${SIGNUP_CREDIT_GRANT} bananas. Joining a class costs 1, and you earn 1 for every student who attends a class you teach.`,
        'Join a class, ask for the one you want, or teach your own language: your classes go live as soon as you post them.',
        TANDEM_LINE.en,
      ],
      button: { label: 'Browse classes', url: `${FRONTEND_URL}/classes` },
    }),
  })
}

// Opens the banana account once. Returns the bananas granted: 0 if the
// account already existed (or a second request got there first), else the
// starting bananas plus a survey banana that was waiting for it.
async function openBananaAccount(userId) {
  const { data: existing } = await supabase.from('credits').select('user_id').eq('user_id', userId).maybeSingle()
  if (existing) return 0
  const { error } = await supabase.from('credits').insert([{ user_id: userId, balance: SIGNUP_CREDIT_GRANT }])
  if (error) return 0
  const survey = await grantSurveyBanana(userId).catch(() => 'none')
  return SIGNUP_CREDIT_GRANT + (survey === 'granted' ? 1 : 0)
}

// Pure. The email after the admin's "Verify by hand" (owner-approved sample,
// 2026-12-04): says why there was no phone code, and goes every time, even
// when no bananas were added (the member already had a banana account).
// lang 'es' sends the Spanish version (owner, 2026-12-04): the admin picks
// it, pre-selected for Spain and Latin America.
function handVerifiedEmail({ first_name }, granted, lang = 'en') {
  if (lang === 'es') return {
    subject: 'Tu cuenta de GongbuLeng ya está activa',
    ...renderEmail({
      heading: `¡Tu cuenta ya está activa${first_name ? `, ${first_name}` : ''}!`,
      paragraphs: [
        'Hemos activado tu cuenta de GongbuLeng a mano, así que no necesitas el código del teléfono.',
        granted > 0
          ? `Tienes ${granted} plátanos para empezar. Unirte a una clase cuesta 1, y ganas 1 por cada estudiante que venga a una clase que tú enseñes.`
          : 'Unirte a una clase cuesta 1 plátano, y ganas 1 por cada estudiante que venga a una clase que tú enseñes.',
        TANDEM_LINE.es,
      ],
      box: [['✅', 'Unirte a clases'], ['✅', 'Enseñar tu propio idioma'], ['✅', 'Buscar una pareja de tándem']],
      button: { label: 'Ver clases', url: `${FRONTEND_URL}/classes` },
      footnote: '¿Dudas? Escríbenos a gongbuleng.team@gmail.com',
    }),
  }
  return {
    subject: 'Your GongbuLeng account is active',
    ...renderEmail({
      heading: `Your account is active, ${first_name || 'there'}!`,
      paragraphs: [
        "We've activated your GongbuLeng account by hand, so you don't need a phone code.",
        granted > 0
          ? `You have ${granted} bananas to start. Joining a class costs 1, and you earn 1 for every student who comes to a class you teach.`
          : 'Joining a class costs 1 banana, and you earn 1 for every student who comes to a class you teach.',
        TANDEM_LINE.en,
      ],
      box: [['✅', 'Join classes'], ['✅', 'Teach your own language'], ['✅', 'Find a tandem partner']],
      button: { label: 'Browse classes', url: `${FRONTEND_URL}/classes` },
      footnote: 'Questions? Write to gongbuleng.team@gmail.com',
    }),
  }
}

module.exports = { SIGNUP_CREDIT_GRANT, sendWelcomeEmail, openBananaAccount, handVerifiedEmail }
