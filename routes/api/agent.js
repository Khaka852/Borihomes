const express = require('express');
const router = express.Router();
const { body, validationResult } = require('express-validator');
const db = require('../../db/connection');
const { requireApiRole } = require('../../middleware/auth');
const { toPrivateProperty } = require('../../utils/propertySerializer');
const { nextPropertyId } = require('../../utils/idGenerator');
const { sendAdminNotification } = require('../../utils/email');
const { escapeHtml } = require('../../utils/agentEmails');
const { sanitizeExtraFees } = require('../../utils/fees');
const { describeChanges, parseChanges } = require('../../utils/propertyEdits');

router.use(requireApiRole('agent'));

// Requests to change a listing (these wait for admin approval).
router.use('/properties/:id/edits', require('./agentEdits'));

// The notification bell.
router.get('/notifications', async (req, res) => {
  const results = await db.prepare('SELECT * FROM notifications WHERE agent_id = ? ORDER BY id DESC LIMIT 30').all(req.user.agentId);
  const unread = (await db.prepare('SELECT COUNT(*) c FROM notifications WHERE agent_id = ? AND is_read = 0').get(req.user.agentId)).c;
  res.json({ results, unread });
});
router.put('/notifications/read', async (req, res) => {
  await db.prepare('UPDATE notifications SET is_read = 1 WHERE agent_id = ? AND id <= ?').run(req.user.agentId, Number(req.body.upTo) || 0);
  res.json({ ok: true });
});

// The agent's public profile.
router.use('/profile', require('./agentProfile'));

// List properties assigned to this agent (with private data — agent is authorised for their own listings)
router.get('/properties', async (req, res) => {
  const rows = await db.prepare('SELECT * FROM properties WHERE agent_id = ? ORDER BY created_at DESC').all(req.user.agentId);
  const waiting = await db.prepare(`SELECT id, property_id, changes, created_at FROM property_edits WHERE agent_id = ? AND status = 'pending'`).all(req.user.agentId);
  const waitingByProperty = {};
  waiting.forEach((w) => { waitingByProperty[w.property_id] = w; });
  const results = [];
  for (const r of rows) {
    const imageRows = await db.prepare('SELECT * FROM property_images WHERE property_id = ? ORDER BY display_order').all(r.id);
    const images = imageRows.map((i) => ({ url: i.image_url, type: i.image_type }));
    const priv = await db.prepare('SELECT * FROM property_private WHERE property_id = ?').get(r.id);
    const landlord = r.landlord_id ? await db.prepare('SELECT * FROM landlords WHERE id = ?').get(r.landlord_id) : null;
    const item = toPrivateProperty(r, images, priv, req.user.name, landlord);
    const w = waitingByProperty[r.id];
    // A change request still waiting for the admin (null when there isn't one).
    item.pending_edit = w
      ? { id: w.id, created_at: w.created_at, changes: describeChanges(r, parseChanges(w.changes)), raw: parseChanges(w.changes) }
      : null;
    results.push(item);
  }
  res.json({ count: results.length, results });
});

// Add a new property (goes in as Pending Approval)
router.post(
  '/properties',
  [
    body('type').notEmpty(),
    body('title').trim().notEmpty(),
    body('price').isInt({ min: 1 }),
    body('location_area').trim().notEmpty(),
    body('bedrooms').isInt({ min: 0 }),
    body('bathrooms').isInt({ min: 0 }),
    body('description').trim().notEmpty(),
    body('full_address').trim().notEmpty().withMessage('Full address is required for internal records.'),
    body('landlord_name').trim().notEmpty(),
    body('landlord_phone').trim().notEmpty(),
  ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

    // Check the optional extra fees before saving anything.
    const feeCheck = sanitizeExtraFees(req.body.extra_fees);
    if (!feeCheck.ok) return res.status(400).json({ error: feeCheck.error });

    const {
      type, title, price, location_area, bedrooms, bathrooms, description, amenities,
      full_address, internal_notes, landlord_name, landlord_phone, landlord_email,
    } = req.body;

    const landlordResult = await db
      .prepare('INSERT INTO landlords (name, phone, email, private_address) VALUES (?,?,?,?)')
      .run(landlord_name, landlord_phone, landlord_email || null, full_address);

    const propertyId = await nextPropertyId();

    const propResult = await db.prepare(`
      INSERT INTO properties (property_id, type, title, price, location_area, bedrooms, bathrooms, description, amenities, status, approval_status, agent_id, landlord_id, extra_fees)
      VALUES (?,?,?,?,?,?,?,?,?, 'Pending Approval', 'pending', ?, ?, ?)
    `).run(
      propertyId, type, title, price, location_area, bedrooms, bathrooms, description,
      JSON.stringify(Array.isArray(amenities) ? amenities : (amenities ? [amenities] : [])),
      req.user.agentId, landlordResult.lastInsertRowid,
      feeCheck.fees.length ? JSON.stringify(feeCheck.fees) : null
    );

    await db.prepare('INSERT INTO property_private (property_id, full_address, internal_notes) VALUES (?,?,?)')
      .run(propResult.lastInsertRowid, full_address, internal_notes || null);

    res.status(201).json({ property_id: propertyId, status: 'Pending Approval' });

    // Fire-and-forget — doesn't delay the response to the agent.
    sendAdminNotification(
      `New Property Listed — ${propertyId}`,
      `<p><strong>${escapeHtml(req.user.name)}</strong> submitted a new property: <strong>${propertyId} — ${escapeHtml(title)}</strong>.</p>
       <p>${escapeHtml(type)} in ${escapeHtml(location_area)}, ₦${Number(price).toLocaleString('en-NG')}/year.</p>
       <p>Status: Pending Approval — review it in the admin dashboard.</p>`
    );
  }
);

// Direct edits are switched off: every change to a listing (rent, details,
// availability...) now goes through the admin-approval flow in
// routes/api/agentEdits.js. These two stay only so that anything still calling
// them gets a clear message, instead of silently changing a live listing.
router.put('/properties/:id', (req, res) => {
  res.status(403).json({ error: 'Changes to a listing now need admin approval — use the Edit button on My Properties.' });
});

router.put('/properties/:id/status', (req, res) => {
  res.status(403).json({ error: 'Changes to a listing now need admin approval — use the Edit button on My Properties.' });
});

// Add image to owned property
router.post('/properties/:id/images', async (req, res) => {
  const row = await db.prepare('SELECT * FROM properties WHERE property_id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Not found.' });
  if (row.agent_id !== req.user.agentId) return res.status(403).json({ error: 'Not your property.' });
  const { image_url, image_type } = req.body;
  if (!image_url || !image_type) return res.status(400).json({ error: 'image_url and image_type are required.' });
  const maxRow = await db.prepare('SELECT MAX(display_order) as m FROM property_images WHERE property_id = ?').get(row.id);
  const maxOrder = maxRow.m || 0;
  await db.prepare('INSERT INTO property_images (property_id, image_url, image_type, display_order) VALUES (?,?,?,?)')
    .run(row.id, image_url, image_type, maxOrder + 1);
  res.status(201).json({ ok: true });
});

// Enquiries for this agent's properties
router.get('/enquiries', async (req, res) => {
  const rows = await db.prepare(`
    SELECT e.*, p.property_id as prop_code, p.title FROM enquiries e
    JOIN properties p ON p.id = e.property_id
    WHERE e.assigned_agent_id = ?
    ORDER BY e.created_at DESC
  `).all(req.user.agentId);
  res.json({ results: rows });
});

router.put('/enquiries/:id/status', async (req, res) => {
  const row = await db.prepare('SELECT * FROM enquiries WHERE id = ?').get(req.params.id);
  if (!row || row.assigned_agent_id !== req.user.agentId) return res.status(403).json({ error: 'Not authorised.' });
  const { status } = req.body;
  if (!['New', 'Contacted', 'Closed'].includes(status)) return res.status(400).json({ error: 'Invalid status.' });
  await db.prepare('UPDATE enquiries SET status = ? WHERE id = ?').run(status, row.id);
  res.json({ ok: true });
});

// Inspections for this agent's properties
router.get('/inspections', async (req, res) => {
  const rows = await db.prepare(`
    SELECT i.*, p.property_id as prop_code, p.title FROM inspections i
    JOIN properties p ON p.id = i.property_id
    WHERE i.agent_id = ?
    ORDER BY i.created_at DESC
  `).all(req.user.agentId);
  res.json({ results: rows });
});

router.put('/inspections/:id/status', async (req, res) => {
  const row = await db.prepare('SELECT * FROM inspections WHERE id = ?').get(req.params.id);
  if (!row || row.agent_id !== req.user.agentId) return res.status(403).json({ error: 'Not authorised.' });
  const { status } = req.body;
  if (!['Pending', 'Confirmed', 'Completed', 'Cancelled'].includes(status)) return res.status(400).json({ error: 'Invalid status.' });
  await db.prepare('UPDATE inspections SET status = ? WHERE id = ?').run(status, row.id);
  res.json({ ok: true });
});

module.exports = router;
