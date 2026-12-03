// "Verify by hand" (routes/admin.js) for members our SMS can't reach, like
// Cuba: it must open the banana account once with the starting bananas,
// and refuse a member who is already verified.

const mockFrom = jest.fn()
jest.mock('@supabase/supabase-js', () => ({
  createClient: () => ({ from: (...args) => mockFrom(...args) }),
}))
jest.mock('../middleware/auth', () => ({
  requireAuth: (req, res, next) => next(),
  requireAdmin: (req, res, next) => next(),
}))
jest.mock('../utils/mailer', () => ({ sendEmail: jest.fn(() => Promise.resolve()) }))
jest.mock('../utils/surveyBanana', () => ({ grantSurveyBanana: jest.fn(() => Promise.resolve('none')) }))
jest.mock('../utils/adminLog', () => ({ logAdminAction: jest.fn() }))
jest.mock('../utils/referrals', () => ({ notifyInviteJoined: jest.fn() }))

const router = require('../routes/admin')
const { logAdminAction } = require('../utils/adminLog')
const { sendEmail } = require('../utils/mailer')

function chain(result) {
  const builder = {}
  ;['select', 'eq', 'is', 'insert', 'update', 'maybeSingle'].forEach((m) => { builder[m] = jest.fn(() => builder) })
  builder.then = (resolve) => resolve(result)
  return builder
}

function dispatch(req) {
  return new Promise((resolve) => {
    const res = {}
    res.status = (code) => { res.statusCode = code; return res }
    res.json = (body) => { res.body = body; resolve(res); return res }
    router.handle(req, res, () => resolve(res))
  })
}

beforeEach(() => jest.clearAllMocks())

test('verifies an unverified member and opens their banana account with 3', async () => {
  const users = chain({ data: { id: 12, email: 'ana@example.com', first_name: 'Ana', referred_by: null }, error: null })
  const lookup = chain({ data: null, error: null })
  const insert = chain({ error: null })
  mockFrom.mockReturnValueOnce(users).mockReturnValueOnce(lookup).mockReturnValueOnce(insert)

  const res = await dispatch({ method: 'POST', url: '/users/12/verify-by-hand', headers: {}, userId: 11 })

  expect(res.body).toEqual({ success: true, granted: 3 })
  expect(users.update).toHaveBeenCalledWith({ phone_verified: true, tandem_open: true })
  expect(users.eq).toHaveBeenCalledWith('phone_verified', false)
  expect(insert.insert).toHaveBeenCalledWith([{ user_id: 12, balance: 3 }])
  expect(logAdminAction).toHaveBeenCalledWith(11, 'verify_by_hand', { targetType: 'user', targetId: 12, detail: { granted: 3 } })
  expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'ana@example.com', subject: 'Your GongbuLeng account is active' }))
  expect(sendEmail.mock.calls[0][0].text).toContain('activated your GongbuLeng account by hand')
})

test('the admin can send the account-active email in Spanish', async () => {
  const users = chain({ data: { id: 12, email: 'ana@example.com', first_name: 'Ana', referred_by: null }, error: null })
  mockFrom.mockReturnValueOnce(users).mockReturnValueOnce(chain({ data: { user_id: 12 }, error: null }))

  const res = await dispatch({ method: 'POST', url: '/users/12/verify-by-hand', headers: {}, userId: 11, body: { lang: 'es' } })

  expect(res.body).toEqual({ success: true, granted: 0 })
  expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ subject: 'Tu cuenta de GongbuLeng ya está activa' }))
  expect(sendEmail.mock.calls[0][0].text).toContain('a mano')
})

test('refuses a member who is already verified', async () => {
  mockFrom.mockReturnValueOnce(chain({ data: null, error: null }))

  const res = await dispatch({ method: 'POST', url: '/users/12/verify-by-hand', headers: {}, userId: 11 })

  expect(res.statusCode).toBe(409)
  expect(mockFrom).toHaveBeenCalledTimes(1)
  expect(logAdminAction).not.toHaveBeenCalled()
})
