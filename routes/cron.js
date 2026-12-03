const express = require('express')
const router = express.Router()
const { sendClassReminders } = require('../utils/classReminder')
const { sendStartingSoonNotifications, sendLiveNotifications, sendEndedNotifications } = require('../utils/inAppNotifications')
const { refundExpiredRequests } = require('../utils/requestCredits')
const { releaseDueFeedback, refundExpiredAssignments } = require('../utils/assignmentCredits')
const { releaseDueAttendancePayouts } = require('../utils/attendancePayout')
const { completeFinishedClasses } = require('../utils/classCompletion')
const { runNoShowChecks } = require('../utils/noShow')
const { purgeChats } = require('../utils/chatRetention')
const { runAdminDigest } = require('../utils/adminDigest')
const { runHealthChecks } = require('../utils/healthChecks')
const { recordRun, REMINDER_JOB } = require('../utils/cronHeartbeat')
const { takeBackCalledOff } = require('../utils/firstClassBonus')
const { runWeeklyDigest } = require('../utils/weeklyDigest')
const { runPhoneReminders } = require('../utils/phoneReminder')
const { runMinTwo } = require('../utils/minTwo')
const { sendTandemReminders, sendWaitingAlerts } = require('../utils/tandemCalls')
const { askAfterCalls, autoResolve } = require('../utils/tandemOutcomes')

// GET/POST /api/cron/send-class-reminders
// Meant to be hit every 5-10 minutes by Railway's cron scheduler or a free
// external pinger (e.g. cron-job.org) — not by users, so it's protected by a
// shared secret (query param, since simple pingers are URL-based) rather than
// requireAuth. Both methods are supported since free cron-ping services vary
// in which one they offer. Set CRON_SECRET in the environment and configure
// the scheduler to call /api/cron/send-class-reminders?secret=<value>.
async function handleSendReminders(req, res) {
  if (!process.env.CRON_SECRET || req.query.secret !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' })
  }
  const summary = await sendClassReminders()
  const startingSoonNotified = await sendStartingSoonNotifications()
  const liveNotified = await sendLiveNotifications()
  const endedNotified = await sendEndedNotifications()
  // Tandem calls: reminders 1 hour and 10 minutes before, and "X is waiting
  // for you" (utils/tandemCalls.js). Caught: a failure must not cost the rest.
  const tandemReminders = await sendTandemReminders().catch(e => { console.error('[TANDEM_REMINDER]', e.message); return null })
  const tandemWaiting = await sendWaitingAlerts().catch(e => { console.error('[TANDEM_WAITING]', e.message); return null })
  // After the call: ask what happened, and decide unanswered ones after 24h
  // (utils/tandemOutcomes.js).
  const tandemAsked = await askAfterCalls().catch(e => { console.error('[TANDEM_ASK]', e.message); return null })
  const tandemResolved = await autoResolve().catch(e => { console.error('[TANDEM_RESOLVE]', e.message); return null })
  // Before the payout sweep: a teacher no-show cancels the session, which
  // keeps it out of payouts.
  const noShows = await runNoShowChecks()
  // Posting a request costs a credit; one nobody answered has to give it
  // back. Runs on this tick rather than its own schedule so there's no
  // second pinger to configure — the work is a cheap indexed lookup that
  // usually finds nothing.
  const { refunded: requestsRefunded } = await refundExpiredRequests()

  // Same shape as requestsRefunded above: an unresponsive student shouldn't
  // leave a reviewer unpaid, and an unanswered request shouldn't cost the
  // student who posted it.
  const { released: feedbackReleased } = await releaseDueFeedback()
  const { refunded: assignmentsRefunded } = await refundExpiredAssignments()

  // And a student who never presses "confirm attendance" shouldn't leave the
  // teacher unpaid: their banana reaches the teacher 72h after class.
  const { paid: attendancePaid } = await releaseDueAttendancePayouts()

  // A class that is over closes itself, which is what the teaching badges
  // and weekly streak count. Nobody has to press "Mark complete" any more.
  const { completed: classesCompleted } = await completeFinishedClasses()

  // Old chat messages go (utils/chatRetention.js). A failure here must not
  // cost the reminders above, so it is caught and logged.
  // A first-class bonus comes back if that class was cancelled before it
  // happened (utils/firstClassBonus.js).
  const firstClassBonusTakenBack = await takeBackCalledOff().catch(e => { console.error('[FIRST_CLASS_BONUS]', e.message); return null })
  // Mondays from 09:00 Madrid: "Your week on GongbuLeng" (utils/weeklyDigest.js).
  const weeklyDigestSent = await runWeeklyDigest().catch(e => { console.error('[WEEKLY_DIGEST]', e.message); return null })
  // One "verify your phone" email to members stuck before the phone step (utils/phoneReminder.js).
  const phoneRemindersSent = await runPhoneReminders().catch(e => { console.error('[PHONE_REMINDER]', e.message); return null })
  // Sessions with under 2 students a day before, for classes posted with that rule (utils/minTwo.js).
  const calledOffForMin = await runMinTwo().catch(e => { console.error('[MIN_TWO]', e.message); return null })

  const { removed: chatMessagesRemoved } = await purgeChats().catch(e => {
    console.error('[CHAT_RETENTION]', e.message)
    return { removed: 0 }
  })

  // Once a day, from 09:00 Madrid, and only when something needs a look.
  const adminDigest = await runAdminDigest().catch(e => {
    console.error('[ADMIN_DIGEST]', e.message)
    return { sent: false, reason: 'error' }
  })

  // Recorded even when this tick sent nothing — that is what makes a silent
  // scheduler distinguishable from a quiet one. Never throws, so a failed
  // heartbeat cannot cost a reminder that already went out.
  await recordRun(REMINDER_JOB)

  res.json({
    ...summary, startingSoonNotified, liveNotified, endedNotified, tandemReminders, tandemWaiting, tandemAsked, tandemResolved, noShows, requestsRefunded,
    feedbackReleased, assignmentsRefunded, attendancePaid, classesCompleted, firstClassBonusTakenBack, weeklyDigestSent, phoneRemindersSent, calledOffForMin, chatMessagesRemoved, adminDigest,
  })
}

router.get('/send-class-reminders', handleSendReminders)
router.post('/send-class-reminders', handleSendReminders)

// GET /api/cron/health — 200 when every core path works, 503 when one does
// not, with a body naming which.
//
// Meant to be polled by the same kind of free external pinger that already
// drives the reminder job (a second cron-job.org entry). That service emails
// on a non-200, which is why there is no alerting code here: the one channel
// this backend could notify anyone through is email, and email is one of the
// things being monitored. A monitor that goes quiet when the thing it watches
// breaks is worse than none.
//
// Behind CRON_SECRET like the job above. The body names internal
// dependencies and their failure modes, which is not something to serve
// anonymously.
router.get('/health', async (req, res) => {
  if (!process.env.CRON_SECRET || req.query.secret !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' })
  }
  const result = await runHealthChecks()
  // 503, not 200-with-a-flag: uptime monitors alert on status codes, and a
  // body nobody parses is a check that silently always passes.
  res.status(result.ok ? 200 : 503).json(result)
})

module.exports = router
