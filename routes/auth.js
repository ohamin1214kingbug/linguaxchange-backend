const express = require('express')
const router = express.Router()
const bcrypt = require('bcrypt')
const jwt = require('jsonwebtoken')
const crypto = require('crypto')
const { createClient } = require('@supabase/supabase-js')
const { sendEmail } = require('../utils/mailer')
const { renderEmail } = require('../utils/emailTemplate')
const { loginLimiter, registerLimiter, otpSendLimiter, otpCheckLimiter, emailCodeSendLimiter, emailCodeCheckLimiter } = require('../middleware/rateLimit')
const { sendOtp, checkOtp, isValidPhoneNumber, otpErrorKey } = require('../utils/phoneVerify')
const { phoneAccountLimitReached } = require('../utils/phoneAccountLimit')
const { requireAuth } = require('../middleware/auth')

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_KEY
)

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const { FRONTEND_URL } = require('../utils/frontendUrl')
const { fail } = require('../utils/failure')
const { resolveReferrer, notifyInviteJoined } = require('../utils/referrals')
const { notifyAdminsOfNewMember, notifyAdminsOfBlockedCountry } = require('../utils/adminNotify')
const { isSuspended } = require('../utils/suspension')
const { grantSurveyBanana } = require('../utils/surveyBanana')
const { newCode, issueCodeToken, checkCode, issueVerifiedToken, isVerifiedFor, codeEmail, normalize } = require('../utils/emailCode')
const RESET_TOKEN_TTL_MS = 60 * 60 * 1000
// Long enough to finish the rest of the registration form after verifying,
// short enough that a leaked token can't be replayed much later.
const PHONE_VERIFIED_TOKEN_TTL = '15m'
// Enough to attend a few classes before a new user hits 0 and needs to
// teach (or buy, once that exists) to keep participating.
// Shared with the register form's pickers. 'Native' is offered there and is
// not a CEFR level, so it is listed explicitly rather than derived.
const { LANGUAGES, TEACH_PICK_LEVELS: TEACH_LEVELS } = require('../utils/profileFields')

const SIGNUP_CREDIT_GRANT = 3

// POST /api/auth/register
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
      ],
      button: { label: 'Browse classes', url: `${FRONTEND_URL}/classes` },
    }),
  })
}

// POST /api/auth/send-email-code {email} — emails a 6-digit code and returns
// { code_token } to send back with it (utils/emailCode.js). Sent whether or
// not the address has an account, so this can't be used to look them up.
router.post('/send-email-code', emailCodeSendLimiter, async (req, res) => {
  const email = normalize(req.body?.email)
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Please enter a valid email' })
  try {
    const code = newCode()
    await sendEmail({ to: email, ...codeEmail(code) })
    res.json({ code_token: issueCodeToken(email, code) })
  } catch (e) {
    fail(res, 500, 'Could not send the code', e)
  }
})

// POST /api/auth/verify-email-code {email, code_token, code} → { email_verified_token }
router.post('/verify-email-code', emailCodeCheckLimiter, (req, res) => {
  const result = checkCode(req.body?.code_token, req.body?.email, req.body?.code)
  if (!result.ok) return res.status(400).json({ error: result.error })
  res.json({ email_verified_token: issueVerifiedToken(req.body.email) })
})

router.post('/register', registerLimiter, async (req, res) => {
  const {
    email, password, first_name, last_name, nationality, phone_number, verified_token, invite_code,
    bio, teach_language, teach_level, learn_languages, has_certificate, certificate_explanation,
  } = req.body

  if (!email || !EMAIL_RE.test(email)) return res.status(400).json({ error: 'Please enter a valid email' })
  // Prove the address first (POST /send-email-code, /verify-email-code).
  // Without it anyone could open an account in someone else's name, and
  // that person's later Google sign-in would land in it.
  if (!isVerifiedFor(req.body.email_verified_token, email)) {
    return res.status(400).json({ error: 'Confirm your email with the code we send you first' })
  }
  if (!password || password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' })
  if (!first_name || !last_name) return res.status(400).json({ error: 'First and last name are required' })

  // The form has always collected these and the insert below has always
  // dropped them, so five fields were thrown away at the one moment a new
  // member is most willing to answer: what they can teach. Four of the first
  // five accounts ended up with no native language at all, which is the same
  // thing as having no supply — every teaching path on this site keys on it.
  //
  // Required now, not optional. Someone who cannot say what they speak cannot
  // teach, and a marketplace of learners with no teachers has nothing to sell.
  if (!LANGUAGES.includes(String(teach_language || '').toUpperCase())) {
    return res.status(400).json({ error: 'Pick the language you speak natively' })
  }
  const level = String(teach_level || '')
  if (!TEACH_LEVELS.includes(level)) {
    return res.status(400).json({ error: 'Pick your level in that language' })
  }

  // Require proof of the phone-verification step (see /send-otp, /verify-otp)
  // rather than trusting a client-supplied "verified" flag directly.
  if (!phone_number || !verified_token) {
    return res.status(400).json({ error: 'Phone verification is required' })
  }
  try {
    const payload = jwt.verify(verified_token, process.env.JWT_SECRET)
    if (payload.purpose !== 'phone_verified' || payload.phone_number !== phone_number) {
      return res.status(400).json({ error: 'Phone verification does not match' })
    }
  } catch (e) {
    return res.status(400).json({ error: 'Phone verification has expired. Please verify again.' })
  }

  try {
    if (await phoneAccountLimitReached(phone_number)) {
      return res.status(400).json({ error: 'This phone number has already been used for the maximum number of accounts.' })
    }

    const password_hash = await bcrypt.hash(password, 10)
    // A bad or unknown invite code is ignored, never a reason to refuse signup.
    const referred_by = await resolveReferrer(invite_code)

    const { data: newUser, error } = await supabase
      .from('users')
      .insert([{
        email, password_hash, first_name, last_name, nationality,
        phone_number, phone_verified: true, email_verified_at: new Date().toISOString(),
        // Everything the form already asked for, finally kept.
        bio: bio || null,
        teach_language: String(teach_language).toUpperCase(),
        teach_level: level,
        teach_languages: [String(teach_language).toUpperCase()],
        teach_levels: { [String(teach_language).toUpperCase()]: level },
        learn_languages: Array.isArray(learn_languages) ? learn_languages : [],
        has_certificate: typeof has_certificate === 'boolean' ? has_certificate : null,
        certificate_explanation: certificate_explanation || null,
        // Only sent when set, so a signup without an invite never depends on
        // the column existing.
        ...(referred_by ? { referred_by } : {}),
      }])
      .select('id, email, first_name')
      .single()

    if (error) {
      // Signing up with an address that already exists is the one failure
      // here a normal person hits, and it arrives as a Postgres unique
      // violation whose raw message names the table and constraint.
      // Returning error.message verbatim handed that schema detail to
      // anyone who typed their own email twice.
      if (error.code === '23505') {
        return res.status(400).json({ error: 'That email is already registered' })
      }
      console.error(error)
      return res.status(400).json({ error: 'Could not create your account' })
    }
    if (referred_by) notifyInviteJoined(referred_by, newUser.first_name)

    await supabase
      .from('credits')
      .insert([{ user_id: newUser.id, balance: SIGNUP_CREDIT_GRANT }])

    await sendWelcomeEmail(newUser)
    // Email signups verify the phone before the account exists.
    notifyAdminsOfNewMember({ ...newUser, last_name }, { method: 'email', referred_by })
      .catch(e => console.error('[REGISTER] admin', e.message))

    const token = jwt.sign(
      { userId: newUser.id },
      process.env.JWT_SECRET,
      { expiresIn: '7d' }
    )

    res.status(201).json({ token, user: newUser })

  } catch (error) {
    console.error(error)
    res.status(500).json({ error: 'Registration failed' })
  }
})

// Who to write back to when their country is blocked (see /send-otp): a
// signed-in Google signup is read from the token, an email signup sends the
// address it just typed (no account exists yet at that step). Only used for
// the admin email, so a bad or missing value just means "not given".
async function blockedCountryEmail(req) {
  const header = req.headers.authorization || ''
  if (header.startsWith('Bearer ')) {
    try {
      const { userId } = jwt.verify(header.slice(7), process.env.JWT_SECRET)
      const { data } = await supabase.from('users').select('email').eq('id', userId).maybeSingle()
      return data?.email || null
    } catch { return null }
  }
  const email = String(req.body.email || '').trim().toLowerCase()
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null
}

// POST /api/auth/send-otp — first half of phone verification. Shared by
// email/password signup (/register) and Google signup (/add-phone), since
// Google verifies identity but not phone ownership.
router.post('/send-otp', otpSendLimiter, async (req, res) => {
  const { phone_number } = req.body
  if (!isValidPhoneNumber(phone_number)) {
    return res.status(400).json({ error: 'Enter a valid phone number in international format, e.g. +14155551234' })
  }

  const result = await sendOtp(phone_number)
  if (!result.ok) {
    // Log the code alongside the prose: the code is what's greppable and
    // lookup-able when this fails in production.
    console.error('[SEND_OTP]', result.code || '-', result.error)
    const key = otpErrorKey(result.code)
    if (key === 'auth.otpCountryBlocked') {
      const email = await blockedCountryEmail(req)
      notifyAdminsOfBlockedCountry({
        country: req.body.country, email, key: email || phone_number,
        method: req.headers.authorization ? 'google' : 'email',
      }).catch(e => console.error('[ADMIN_NOTIFY] blocked country', e.message))
      return res.status(400).json({ error: key, email })
    }
    // 503 when it's our side, so "can't send right now" isn't logged as the
    // visitor submitting something invalid.
    return res.status(key === 'auth.otpUnavailable' ? 503 : 400).json({ error: key })
  }
  res.json({ success: true })
})

// POST /api/auth/verify-otp — second half. Twilio consumes the code on
// check rather than persisting a "verified" flag, so on success this signs
// a short-lived token binding that specific phone number; /register
// requires and re-verifies this token rather than trusting a client-supplied
// "I verified" boolean.
router.post('/verify-otp', otpCheckLimiter, async (req, res) => {
  const { phone_number, code } = req.body
  if (!isValidPhoneNumber(phone_number) || !code) {
    return res.status(400).json({ error: 'Phone number and code are required' })
  }

  const result = await checkOtp(phone_number, code)
  if (!result.ok) {
    return res.status(400).json({ error: 'Invalid or expired code' })
  }

  const verified_token = jwt.sign(
    { phone_number, purpose: 'phone_verified' },
    process.env.JWT_SECRET,
    { expiresIn: PHONE_VERIFIED_TOKEN_TTL }
  )
  res.json({ verified_token })
})

// POST /api/auth/add-phone — completes phone verification for an
// already-authenticated Google account (see /google-login, which defers
// the credit grant until this succeeds). Same verified_token contract as
// /register: proof comes from /verify-otp, never a client-supplied flag.
// GET /api/auth/me — the caller's own account flags.
//
// GET /api/users/:id is public and returns PUBLIC_FIELDS to anyone, so it
// cannot carry phone_verified: whether someone confirmed a phone number is
// nobody else's business. This is the authed "who am I" the app was missing —
// its absence is why the settings page was reading account state off the
// cached login payload, which holds only id, email and first_name.
router.get('/me', requireAuth, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('users')
      // teach_language and bio are read to derive profile_incomplete below.
      // Both are already public on GET /api/users/:id, so this exposes
      // nothing new — it just saves a second request to find out.
      .select('id, email, first_name, phone_verified, teach_language, bio, university_domain, university_verified_at, deleted_at')
      .eq('id', req.userId)
      .single()
    if (error || !data || data.deleted_at) return res.status(404).json({ error: 'User not found' })

    // Derived rather than returning the fields themselves. The navbar calls
    // this on every page load to answer a yes/no question, and shipping a
    // paragraph of bio prose each time to answer it is waste.
    //
    // A Google sign-up never sees the registration form — its row is created
    // with an email, a name and a google_id — so it arrives with neither a
    // native language nor a bio. Nothing in the app asked for them afterwards,
    // which is how four of the first five accounts ended up unable to teach.
    const { deleted_at, bio, teach_language, ...rest } = data
    res.json({
      ...rest,
      teach_language,
      profile_incomplete: !teach_language || !bio,
    })
  } catch (e) {
    console.error(e)
    res.status(500).json({ error: 'Could not fetch your account' })
  }
})

router.post('/add-phone', requireAuth, otpCheckLimiter, async (req, res) => {
  const { phone_number, verified_token } = req.body
  if (!phone_number || !verified_token) {
    return res.status(400).json({ error: 'Phone verification is required' })
  }
  try {
    const payload = jwt.verify(verified_token, process.env.JWT_SECRET)
    if (payload.purpose !== 'phone_verified' || payload.phone_number !== phone_number) {
      return res.status(400).json({ error: 'Phone verification does not match' })
    }
  } catch (e) {
    return res.status(400).json({ error: 'Phone verification has expired. Please verify again.' })
  }

  try {
    if (await phoneAccountLimitReached(phone_number)) {
      return res.status(400).json({ error: 'This phone number has already been used for the maximum number of accounts.' })
    }

    const { data: updated, error } = await supabase
      .from('users')
      .update({ phone_number, phone_verified: true })
      .eq('id', req.userId)
      .select('id, email, first_name, last_name, is_approved, phone_verified, referred_by')
      .single()

    if (error) return fail(res, 400, 'Could not verify phone number', error)

    const { data: existingCredit } = await supabase
      .from('credits')
      .select('user_id')
      .eq('user_id', req.userId)
      .maybeSingle()

    if (!existingCredit) {
      await supabase
        .from('credits')
        .insert([{ user_id: req.userId, balance: SIGNUP_CREDIT_GRANT }])
    }

    // A survey finished before the phone was verified pays its banana now.
    const survey = existingCredit ? 'none' : await grantSurveyBanana(req.userId).catch(() => 'none')
    const { referred_by, ...user } = updated
    // `granted` lets the page say "3 bananas added" only when they were.
    res.json({ user, granted: existingCredit ? 0 : SIGNUP_CREDIT_GRANT + (survey === 'granted' ? 1 : 0) })
    // First verification = the signup is now real: the messages a Google
    // signup used to send at once (see /google). Best effort, after the reply.
    // The admin's "new member" email goes here too (no approval step).
    if (!existingCredit) {
      sendWelcomeEmail(user).catch(e => console.error('[ADD_PHONE] welcome', e.message))
      notifyAdminsOfNewMember(user, { method: 'google', referred_by }).catch(e => console.error('[ADD_PHONE] admin', e.message))
      if (referred_by) notifyInviteJoined(referred_by, user.first_name)
    }
  } catch (e) {
    console.error(e)
    res.status(500).json({ error: 'Could not verify phone number' })
  }
})

// POST /api/auth/login
router.post('/login', loginLimiter, async (req, res) => {
  const { email, password } = req.body

  if (!email || !password) return res.status(400).json({ error: 'Email and password are required' })

  try {
    const { data: user, error } = await supabase
      .from('users')
      .select('*')
      .eq('email', email)
      .single()

    // One message for both failure modes. Distinguishing "User not found"
    // from "Wrong password" turns this endpoint into an account-existence
    // oracle: submit any email with a junk password and the reply says
    // whether that person has an account here. forgot-password already
    // guards against this by answering identically either way; login did
    // not, which made the guard there pointless.
    //
    // A timing difference remains — the missing-user path skips bcrypt and
    // so returns sooner. loginLimiter caps attempts, which makes measuring
    // it impractical.
    // ponytail: message-only fix, equalise with a dummy bcrypt compare if
    // the rate limiter is ever loosened.
    const INVALID = 'Invalid email or password'

    if (error || !user) {
      return res.status(401).json({ error: INVALID })
    }

    const passwordMatch = await bcrypt.compare(password, user.password_hash)

    if (!passwordMatch) {
      return res.status(401).json({ error: INVALID })
    }

    // Refuse at the door. requireAuth blocks every route a suspended account
    // could reach, so letting the sign-in itself succeed only produced a
    // working session that failed on its very next request — with no
    // explanation, because the credentials really were correct.
    const suspension = isSuspended({ suspendedUntil: user.suspended_until })
    if (suspension.suspended) {
      return res.status(403).json({
        error: 'Your account is suspended',
        suspended_until: suspension.until.toISOString(),
        reason: user.suspension_reason || null
      })
    }

    const token = jwt.sign(
      { userId: user.id },
      process.env.JWT_SECRET,
      { expiresIn: '7d' }
    )

    res.json({
      token,
      user: { id: user.id, email: user.email, first_name: user.first_name }
    })

  } catch (error) {
    console.error(error)
    res.status(500).json({ error: 'Login failed' })
  }
})

// POST /api/auth/google-login
router.post('/google-login', async (req, res) => {
  const { access_token, invite_code } = req.body

  if (!access_token) return res.status(400).json({ error: 'access_token required' })

  try {
    // Never trust a client-supplied email/name/google_id directly — that
    // would let anyone log in as any existing account just by knowing
    // their email. Independently verify the Supabase-issued session token
    // instead, and derive identity only from what Supabase confirms.
    const { data: verified, error: verifyError } = await supabase.auth.getUser(access_token)
    if (verifyError || !verified?.user?.email) {
      return res.status(401).json({ error: 'Invalid or expired session' })
    }

    const email = verified.user.email
    const name = verified.user.user_metadata?.full_name
    const google_id = verified.user.id

    // Check if user already exists
    const { data: existing } = await supabase
      .from('users')
      .select('id, email, first_name, is_approved, phone_verified, suspended_until, suspension_reason, email_verified_at, password_hash')
      .eq('email', email)
      .maybeSingle()

    // Same refusal as the password path. A suspended member who signs in
    // with Google would otherwise get a token that fails on every request.
    // Checked before the new-user branch, which cannot be suspended.
    if (existing) {
      const suspension = isSuspended({ suspendedUntil: existing.suspended_until })
      if (suspension.suspended) {
        return res.status(403).json({
          error: 'Your account is suspended',
          suspended_until: suspension.until.toISOString(),
          reason: existing.suspension_reason || null
        })
      }
    }

    // Google has just proved this person owns the email. A password account
    // under it that never confirmed the address may have been opened by
    // someone else: turn its password off and sign out every other session.
    // The owner can set a new password via "Forgot password" (their inbox).
    if (existing && !existing.email_verified_at) {
      const cutoff = new Date()
      cutoff.setMilliseconds(0) // jwt iat is whole seconds; see change-password
      await supabase.from('users')
        .update({ email_verified_at: new Date().toISOString(), password_hash: null, token_valid_after: cutoff.toISOString() })
        .eq('id', existing.id)
      if (existing.password_hash) console.log('[GOOGLE_LOGIN] Turned off the unconfirmed password on account', existing.id)
    }
    if (existing) {
      delete existing.password_hash
      delete existing.email_verified_at
    }

    let user = existing
    const isNewUser = !existing

    if (!user) {
      const nameParts = (name || '').split(' ')
      const first_name = nameParts[0] || ''
      const last_name = nameParts.slice(1).join(' ') || ''

      // No credit grant yet — Google already verifies identity, but not
      // phone ownership, so someone could otherwise farm the signup credit
      // grant across unlimited disposable Google accounts. The credits row
      // is created by POST /add-phone once they verify a real number (and
      // that number hasn't already hit phoneAccountLimitReached).
      const referred_by = await resolveReferrer(invite_code)
      const { data: newUser, error } = await supabase
        .from('users')
        .insert([{ email, first_name, last_name, google_id, is_approved: false, phone_verified: false, email_verified_at: new Date().toISOString(), ...(referred_by ? { referred_by } : {}) }])
        .select('id, email, first_name, is_approved, phone_verified')
        .single()

      if (error) return fail(res, 400, 'Google login failed', error)
      // The welcome email, the admin's "waiting for approval" email and the
      // inviter's bell wait for /add-phone (owner report, 2026-11-19): a
      // Google account exists from this moment so it can be signed in, but
      // until the phone is verified it is unfinished, and pressing Back on
      // the phone page used to leave a real-looking signup behind.

      user = newUser
    }

    const token = jwt.sign(
      { userId: user.id },
      process.env.JWT_SECRET,
      { expiresIn: '7d' }
    )

    res.json({ token, user, isNewUser })
  } catch (error) {
    console.error(error)
    res.status(500).json({ error: 'Google login failed' })
  }
})

// POST /api/auth/forgot-password
router.post('/forgot-password', async (req, res) => {
  const { email } = req.body
  if (!email) return res.status(400).json({ error: 'Email is required' })

  const genericResponse = { message: 'If that email exists, a reset link has been sent.' }

  try {
    const { data: user } = await supabase
      .from('users')
      .select('id, first_name, password_hash')
      .eq('email', email)
      .maybeSingle()

    // Only users with a password (not Google-only accounts) can reset a password
    if (!user || !user.password_hash) return res.json(genericResponse)

    const rawToken = crypto.randomBytes(32).toString('hex')
    const hashedToken = crypto.createHash('sha256').update(rawToken).digest('hex')
    const expires = new Date(Date.now() + RESET_TOKEN_TTL_MS)

    await supabase
      .from('users')
      .update({ reset_token: hashedToken, reset_token_expires: expires.toISOString() })
      .eq('id', user.id)

    await sendEmail({
      to: email,
      subject: 'Reset your GongbuLeng password',
      ...renderEmail({
        heading: 'Reset your password',
        paragraphs: [`Hi ${user.first_name}, use the button below to choose a new password.`, "This link expires in 1 hour. If you didn't request this, you can ignore this email."],
        button: { label: 'Reset password', url: `${FRONTEND_URL}/auth/reset-password?token=${rawToken}` },
      }),
    })

    res.json(genericResponse)
  } catch (error) {
    console.error(error)
    res.status(500).json({ error: 'Could not process request' })
  }
})

// POST /api/auth/reset-password
router.post('/reset-password', async (req, res) => {
  const { token, password } = req.body
  if (!token || !password) return res.status(400).json({ error: 'Token and new password are required' })
  if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' })

  try {
    const hashedToken = crypto.createHash('sha256').update(token).digest('hex')

    const { data: user } = await supabase
      .from('users')
      .select('id, reset_token_expires')
      .eq('reset_token', hashedToken)
      .maybeSingle()

    if (!user || !user.reset_token_expires || new Date(user.reset_token_expires) < new Date()) {
      return res.status(400).json({ error: 'This reset link is invalid or has expired' })
    }

    const password_hash = await bcrypt.hash(password, 10)

    // Invalidates any token issued before now — a leaked/stolen token
    // stops working the moment the real owner resets their password.
    await supabase
      .from('users')
      .update({ password_hash, reset_token: null, reset_token_expires: null, token_valid_after: new Date().toISOString() })
      .eq('id', user.id)

    res.json({ message: 'Password updated successfully' })
  } catch (error) {
    console.error(error)
    res.status(500).json({ error: 'Could not reset password' })
  }
})

// POST /api/auth/change-password — requires the CURRENT password, not just
// a valid session. Tokens live in localStorage, so if one ever leaks, this
// re-auth is the only thing between "attacker has your token" and "attacker
// has locked you out of your own account". Rate-limited with the login
// limiter since a wrong-password loop here is the same guessing attack.
router.post('/change-password', requireAuth, loginLimiter, async (req, res) => {
  const { current_password, new_password } = req.body

  if (!current_password || !new_password) {
    return res.status(400).json({ error: 'Current and new password are required' })
  }
  if (new_password.length < 8) {
    return res.status(400).json({ error: 'Password must be at least 8 characters' })
  }

  try {
    const { data: user } = await supabase
      .from('users')
      .select('password_hash')
      .eq('id', req.userId)
      .single()

    // Google-only accounts have no password_hash — nothing to verify or replace.
    if (!user?.password_hash) {
      return res.status(400).json({ error: 'This account signs in with Google, so it has no password to change' })
    }

    if (!(await bcrypt.compare(current_password, user.password_hash))) {
      return res.status(401).json({ error: 'Current password is incorrect' })
    }

    // Zeroed to the second before signing: jwt's `iat` claim is whole
    // seconds, so a cutoff still carrying milliseconds would sit *after*
    // the new token's iat and instantly invalidate the token we're about
    // to hand back. See tests/passwordChangeCutoff.test.js.
    const cutoff = new Date()
    cutoff.setMilliseconds(0)

    await supabase
      .from('users')
      .update({
        password_hash: await bcrypt.hash(new_password, 10),
        token_valid_after: cutoff.toISOString()
      })
      .eq('id', req.userId)

    // Every previously-issued token is now dead, including this request's.
    // Hand back a fresh one so changing your password doesn't log you out
    // of the device you changed it on — only the other ones.
    const token = jwt.sign({ userId: req.userId }, process.env.JWT_SECRET, { expiresIn: '7d' })

    res.json({ token, message: 'Password updated. Other devices have been signed out.' })
  } catch (error) {
    console.error(error)
    res.status(500).json({ error: 'Could not change password' })
  }
})

// POST /api/auth/logout — bumps token_valid_after so this (and every
// other) token issued before now stops working, not just the client's
// local copy. See middleware/auth.js requireAuth.
router.post('/logout', requireAuth, async (req, res) => {
  try {
    await supabase
      .from('users')
      .update({ token_valid_after: new Date().toISOString() })
      .eq('id', req.userId)
    res.json({ success: true })
  } catch (error) {
    console.error(error)
    res.status(500).json({ error: 'Could not log out' })
  }
})

module.exports = router