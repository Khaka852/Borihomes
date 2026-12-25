// In-app notifications for agents (the bell). A failure here must never break
// the enquiry or approval that triggered it, so errors are only logged.
const db = require('../db/connection');

async function notify(agentId, message, link) {
  if (!agentId) return;
  try {
    await db.prepare('INSERT INTO notifications (agent_id, message, link) VALUES (?,?,?)').run(agentId, message, link);
  } catch (err) {
    console.error('Notification failed:', err.message);
  }
}

module.exports = { notify };
