// New things on GongbuLeng, for the "✨ New on GongbuLeng" lines in the
// Monday email (utils/weeklyDigest.js). Owner's rule (2026-12-03): when a
// feature members can see goes live, add one entry here with the time it
// went live; the owner approves the wording before the push. Big launches
// can still get their own one-off email (scripts/announce*.js).
const { FRONTEND_URL } = require('./frontendUrl')

const NEWS = [
  {
    at: '2026-12-04T23:45:00Z',
    title: 'Tandem chats stay open',
    text: 'Your chat with a tandem partner no longer closes after the call. Keep talking as long as you are partners.',
    url: `${FRONTEND_URL}/dashboard?tab=chats`,
  },
  {
    at: '2026-12-04T23:30:00Z',
    title: 'Tell us when you are free',
    text: 'Tick the times you could join a class, and teachers will post classes when you can come. They only see how many learners are free, never who.',
    url: `${FRONTEND_URL}/dashboard`,
  },
  {
    at: '2026-12-03T19:00:00Z',
    title: 'Progress tab',
    text: 'Take the level check in any guide and your result is saved. Tick what you can already do, score the grammar practice, and ask for a class on anything you have not ticked yet. Dashboard → Progress.',
    url: `${FRONTEND_URL}/dashboard?tab=progress`,
  },
]

const DAY = 24 * 60 * 60 * 1000

// Pure. What this member hasn't been told yet: entries that went live after
// their last Monday email (at most 14 days back, so someone who turns the
// email back on doesn't get a backlog), and not in the future.
function newsFor(lastSentAt, now = new Date(), list = NEWS) {
  const floor = Math.max(lastSentAt ? new Date(lastSentAt).getTime() : 0, now.getTime() - 14 * DAY)
  return list.filter(n => { const t = new Date(n.at).getTime(); return t > floor && t <= now.getTime() })
}

module.exports = { NEWS, newsFor }
