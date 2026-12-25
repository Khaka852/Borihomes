const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const { notify } = require('../../utils/notify');
const db = require('../../db/connection');
const { requireApiRole } = require('../../middleware/auth');
const { toPrivateProperty } = require('../../utils/propertySerializer');
const { nextPropertyId } = require('../../utils/idGenerator');
const { notifyListingApproved, notifyAgentAccountCreated } = require('../../utils/agentEmails');

router.use(requireApiRole('admin'));

// Changes agents have asked to make to live listings.
router.use('/property-edits', require('./adminEdits'));

async function fullPropertyView(r) {
  const imageRows = await db.prepare('SELECT * FROM property_images WHERE property_id = ? ORDER BY display_order').all(r.id);
  const images = imageRows.map((i) => ({ url: i.image_url, type: i.image_type }));
  const priv = await db.prepare('SELECT * FROM property_private WHERE property_id = ?').get(r.id);
  const landlord = r.landlord_id ? await db.prepare('SELECT * FROM landlords WHERE id = ?').get(r.landlord_id) : null;
  const agent = r.agent_id
    ? await db.prepare('SELECT u.name FROM agents a JOIN users u ON u.id = a.user_id WHERE a.id = ?').get(r.agent_id)
    : null;
  return { ...toPrivateProperty(r, images, priv, agent ? agent.name : null, landlord), agent_id: r.agent_id };
}

// ---- Stats ----
router.get('/stats', async (req, res) => {
  const g = async (sql) => (await db.prepare(sql).get()).c;
  res.json({
    totalProperties: await g('SELECT COUNT(*) c FROM properties'),
    available: await g("SELECT COUNT(*) c FROM properties WHERE status='Available'"),
    rented: await g("SELECT COUNT(*) c FROM properties WHERE status='Rented'"),
    pendingApproval: await g("SELECT COUNT(*) c FROM properties WHERE approval_status='pending'"),
    totalAgents: await g('SELECT COUNT(*) c FROM agents'),
    totalLandlords: await g('SELECT COUNT(*) c FROM landlords'),
    totalEnquiries: await g('SELECT COUNT(*) c FROM enquiries'),
    pendingInspections: await g("SELECT COUNT(*) c FROM inspections WHERE status='Pending'"),
    newAgentApplications: await g("SELECT COUNT(*) c FROM agent_applications WHERE status='New'"),
    pendingEdits: await g("SELECT COUNT(*) c FROM property_edits WHERE status='pending'"),
  });
});

// ---- Properties ----
router.get('/properties', async (req, res) => {
  const rows = await db.prepare('SELECT * FROM properties ORDER BY created_at DESC').all();
  const results = [];
  for (const r of rows) results.push(await fullPropertyView(r));
  res.json({ count: results.length, results });
});

router.post('/properties', async (req, res) => {
  const {
    type, title, price, location_area, bedrooms, bathrooms, description, amenities,
    full_address, internal_notes, landlord_id, agent_id,
  } = req.body;

  if (!type || !title || !price || !location_area) return res.status(400).json({ error: 'Missing required fields.' });

  const propertyId = await nextPropertyId();
  const result = await db.prepare(`
    INSERT INTO properties (property_id, type, title, price, location_area, bedrooms, bathrooms, description, amenities, status, approval_status, agent_id, landlord_id)
    VALUES (?,?,?,?,?,?,?,?,?, 'Available', 'approved', ?, ?)
  `).run(
    propertyId, type, title, price, location_area, bedrooms || 0, bathrooms || 0, description || '',
    JSON.stringify(amenities || []), agent_id || null, landlord_id || null
  );

  await db.prepare('INSERT INTO property_private (property_id, full_address, internal_notes) VALUES (?,?,?)')
    .run(result.lastInsertRowid, full_address || '', internal_notes || '');

  res.status(201).json({ property_id: propertyId });
});

router.put('/properties/:id', async (req, res) => {
  const row = await db.prepare('SELECT * FROM properties WHERE property_id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Not found.' });

  const fields = ['type', 'title', 'price', 'location_area', 'bedrooms', 'bathrooms', 'description', 'agent_id', 'landlord_id'];
  const updates = [];
  const params = [];
  fields.forEach((f) => {
    if (req.body[f] !== undefined) {
      updates.push(`${f} = ?`);
      params.push(req.body[f]);
    }
  });
  if (req.body.amenities !== undefined) {
    updates.push('amenities = ?');
    params.push(JSON.stringify(req.body.amenities));
  }
  if (updates.length) {
    updates.push("updated_at = datetime('now')");
    params.push(row.id);
    await db.prepare(`UPDATE properties SET ${updates.join(', ')} WHERE id = ?`).run(...params);
  }

  if (req.body.full_address !== undefined || req.body.internal_notes !== undefined) {
    await db.prepare(`
      INSERT INTO property_private (property_id, full_address, internal_notes)
      VALUES (?,?,?)
      ON CONFLICT(property_id) DO UPDATE SET
        full_address = excluded.full_address,
        internal_notes = excluded.internal_notes
    `).run(row.id, req.body.full_address || '', req.body.internal_notes || '');
  }

  res.json({ ok: true });
});

router.delete('/properties/:id', async (req, res) => {
  const row = await db.prepare('SELECT * FROM properties WHERE property_id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Not found.' });
  await db.prepare('DELETE FROM properties WHERE id = ?').run(row.id);
  res.json({ ok: true });
});

router.put('/properties/:id/approve', async (req, res) => {
  const row = await db.prepare('SELECT * FROM properties WHERE property_id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Not found.' });

  const { rating } = req.body;
  let ratingClause = '';
  const params = [];
  if (rating !== undefined && rating !== null && rating !== '') {
    const r = Number(rating);
    if (Number.isNaN(r) || r < 0 || r > 5) return res.status(400).json({ error: 'Rating must be a number between 0 and 5.' });
    ratingClause = ', rating = ?';
    params.push(r);
  }
  params.push(row.id);

  await db.prepare(`UPDATE properties SET approval_status='approved', status='Available'${ratingClause} WHERE id = ?`).run(...params);
  res.json({ ok: true });

  // Tell the agent their listing is live — only the first time it's approved.
  if (row.approval_status !== 'approved') {
    notifyListingApproved(row.property_id);
    await notify(row.agent_id, `Your listing ${row.property_id} was approved`, '/agent/properties');
  }
});

// Lets admin correct a rating any time after approval too, not just at the moment of approving.
router.put('/properties/:id/rating', async (req, res) => {
  const row = await db.prepare('SELECT * FROM properties WHERE property_id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Not found.' });
  const r = Number(req.body.rating);
  if (Number.isNaN(r) || r < 0 || r > 5) return res.status(400).json({ error: 'Rating must be a number between 0 and 5.' });
  await db.prepare('UPDATE properties SET rating = ? WHERE id = ?').run(r, row.id);
  res.json({ ok: true });
});

router.put('/properties/:id/reject', async (req, res) => {
  const row = await db.prepare('SELECT * FROM properties WHERE property_id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Not found.' });
  await db.prepare("UPDATE properties SET approval_status='rejected', status='Unavailable' WHERE id = ?").run(row.id);
  await notify(row.agent_id, `Your listing ${row.property_id} was not approved`, '/agent/properties');
  res.json({ ok: true });
});

router.put('/properties/:id/status', async (req, res) => {
  const row = await db.prepare('SELECT * FROM properties WHERE property_id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Not found.' });
  const { status } = req.body;
  if (!['Pending Approval', 'Available', 'Reserved', 'Rented', 'Unavailable'].includes(status)) {
    return res.status(400).json({ error: 'Invalid status.' });
  }
  await db.prepare("UPDATE properties SET status = ?, updated_at = datetime('now') WHERE id = ?").run(status, row.id);
  res.json({ ok: true });
});

// Move a listing to another agent (or leave it unassigned). Open customer
// requests move with it, so the new agent can follow them up.
router.put('/properties/:id/assign', async (req, res) => {
  const row = await db.prepare('SELECT * FROM properties WHERE property_id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Not found.' });
  const agentId = req.body.agent_id ? Number(req.body.agent_id) : null;
  if (agentId && !(await db.prepare('SELECT id FROM agents WHERE id = ?').get(agentId))) {
    return res.status(400).json({ error: 'That agent does not exist.' });
  }
  if (agentId === row.agent_id) return res.json({ ok: true });

  await db.prepare("UPDATE properties SET agent_id = ?, updated_at = datetime('now') WHERE id = ?").run(agentId, row.id);
  await db.prepare("UPDATE enquiries SET assigned_agent_id = ? WHERE property_id = ? AND status != 'Closed'").run(agentId, row.id);
  await db.prepare("UPDATE inspections SET agent_id = ? WHERE property_id = ? AND status IN ('Pending','Confirmed')").run(agentId, row.id);
  // The previous agent's unanswered change request no longer applies.
  await db.prepare("UPDATE property_edits SET status = 'cancelled' WHERE property_id = ? AND status = 'pending'").run(row.id);
  await notify(row.agent_id, `${row.property_id} was moved away from your listings`, '/agent/properties');
  await notify(agentId, `${row.property_id} was transferred to you`, '/agent/properties');
  res.json({ ok: true });
});

// ---- Agents ----
router.get('/agents', async (req, res) => {
  const rows = await db.prepare(`
    SELECT a.id, u.name, u.email, u.phone, a.bio, a.created_at, a.profile_published, a.profile_hidden,
      (SELECT COUNT(*) FROM properties p WHERE p.agent_id = a.id) as propertyCount
    FROM agents a JOIN users u ON u.id = a.user_id
    ORDER BY a.created_at DESC
  `).all();
  res.json({ results: rows });
});

router.post('/agents', async (req, res) => {
  const { name, email, phone, password, bio } = req.body;
  if (!name || !email || !password) return res.status(400).json({ error: 'Name, email and password are required.' });
  const hash = bcrypt.hashSync(password, 10);
  try {
    const userResult = await db.prepare('INSERT INTO users (name, email, phone, password_hash, role) VALUES (?,?,?,?,\'agent\')')
      .run(name, email.trim().toLowerCase(), phone || '', hash);
    const agentResult = await db.prepare('INSERT INTO agents (user_id, bio) VALUES (?,?)').run(userResult.lastInsertRowid, bio || '');
    res.status(201).json({ id: agentResult.lastInsertRowid });
  } catch (e) {
    res.status(400).json({ error: 'Email already in use.' });
  }
});

// Hide or show an agent's public profile.
router.put('/agents/:id/visibility', async (req, res) => {
  const result = await db.prepare('UPDATE agents SET profile_hidden = ? WHERE id = ?')
    .run(req.body.hidden ? 1 : 0, req.params.id);
  if (!result.changes) return res.status(404).json({ error: 'Not found.' });
  await notify(Number(req.params.id), req.body.hidden ? 'The admin has hidden your public profile' : 'Your public profile is no longer hidden', '/agent');
  res.json({ ok: true });
});

router.delete('/agents/:id', async (req, res) => {
  try {
    const agent = await db.prepare('SELECT * FROM agents WHERE id = ?').get(req.params.id);
    if (!agent) return res.status(404).json({ error: 'Not found.' });
    // Clear every reference to this agent before removing them, so no
    // enquiry/inspection is left silently pointing at a deleted agent —
    // matches the same protection already given to their properties below.
    await db.prepare('UPDATE properties SET agent_id = NULL WHERE agent_id = ?').run(agent.id);
    await db.prepare('UPDATE enquiries SET assigned_agent_id = NULL WHERE assigned_agent_id = ?').run(agent.id);
    await db.prepare('UPDATE inspections SET agent_id = NULL WHERE agent_id = ?').run(agent.id);
    await db.prepare('DELETE FROM users WHERE id = ?').run(agent.user_id); // cascades to agents row
    res.json({ ok: true });
  } catch (err) {
    console.error('Failed to delete agent:', err);
    res.status(500).json({ error: 'Could not remove this agent. They may still have linked records.' });
  }
});

// ---- Landlords ----
router.get('/landlords', async (req, res) => {
  const rows = await db.prepare(`
    SELECT l.*, (SELECT COUNT(*) FROM properties p WHERE p.landlord_id = l.id) as propertyCount
    FROM landlords l ORDER BY l.created_at DESC
  `).all();
  res.json({ results: rows });
});

router.post('/landlords', async (req, res) => {
  const { name, phone, email, private_address, notes } = req.body;
  if (!name || !phone) return res.status(400).json({ error: 'Name and phone are required.' });
  const result = await db.prepare('INSERT INTO landlords (name, phone, email, private_address, notes) VALUES (?,?,?,?,?)')
    .run(name, phone, email || null, private_address || '', notes || '');
  res.status(201).json({ id: result.lastInsertRowid });
});

router.put('/landlords/:id', async (req, res) => {
  const { name, phone, email, private_address, notes } = req.body;
  const result = await db.prepare('UPDATE landlords SET name=?, phone=?, email=?, private_address=?, notes=? WHERE id=?')
    .run(name, phone, email || null, private_address || '', notes || '', req.params.id);
  if (!result.changes) return res.status(404).json({ error: 'Not found.' });
  res.json({ ok: true });
});

router.delete('/landlords/:id', async (req, res) => {
  await db.prepare('UPDATE properties SET landlord_id = NULL WHERE landlord_id = ?').run(req.params.id);
  await db.prepare('DELETE FROM landlords WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

// ---- Agent Applications ("Become an Agent" form submissions) ----
router.get('/agent-applications', async (req, res) => {
  // The password hash is deliberately NOT selected — the dashboard only learns whether one exists.
  const rows = await db.prepare(`
    SELECT id, full_name, phone, email, area_covered, experience, status, created_at,
           (password_hash IS NOT NULL) AS has_password, (agent_user_id IS NOT NULL) AS account_created
    FROM agent_applications ORDER BY created_at DESC
  `).all();
  res.json({ results: rows });
});

// One click: turn an application into a real agent account, using the password
// the applicant chose. The admin never sees that password — the stored hash is
// simply copied to the new account.
router.post('/agent-applications/:id/create-account', async (req, res) => {
  const app = await db.prepare('SELECT * FROM agent_applications WHERE id = ?').get(req.params.id);
  if (!app) return res.status(404).json({ error: 'Not found.' });
  if (app.agent_user_id) return res.status(409).json({ error: 'An account was already created for this application.' });
  if (!app.password_hash) {
    return res.status(400).json({ error: "This applicant didn't choose a password (they applied before passwords were added). Add them from the Agents page instead." });
  }
  const email = (app.email || '').trim().toLowerCase();
  if (!email) return res.status(400).json({ error: 'This application has no email address.' });
  if (await db.prepare('SELECT id FROM users WHERE email = ?').get(email)) {
    return res.status(409).json({ error: 'An account with this email already exists.' });
  }

  let userId;
  try {
    const user = await db.prepare("INSERT INTO users (name, email, phone, password_hash, role) VALUES (?,?,?,?,'agent')")
      .run(app.full_name, email, app.phone, app.password_hash);
    userId = user.lastInsertRowid;
  } catch (err) {
    return res.status(409).json({ error: 'An account with this email already exists.' });
  }
  const agent = await db.prepare('INSERT INTO agents (user_id, bio) VALUES (?,?)').run(userId, '');
  // The hash now lives on the account, so the copy on the application is wiped.
  await db.prepare("UPDATE agent_applications SET status = 'Approved', agent_user_id = ?, password_hash = NULL WHERE id = ?").run(userId, app.id);

  res.status(201).json({ ok: true, agent_id: agent.lastInsertRowid });
  notifyAgentAccountCreated(userId);
});

router.put('/agent-applications/:id/status', async (req, res) => {
  const { status } = req.body;
  if (!['New', 'Contacted', 'Approved', 'Declined'].includes(status)) {
    return res.status(400).json({ error: 'Invalid status.' });
  }
  // A declined applicant's password hash is no longer needed, so it is wiped.
  const result = await db.prepare(`UPDATE agent_applications SET status = ?, password_hash = CASE WHEN ? = 'Declined' THEN NULL ELSE password_hash END WHERE id = ?`)
    .run(status, status, req.params.id);
  if (!result.changes) return res.status(404).json({ error: 'Not found.' });
  res.json({ ok: true });
});

// ---- Users (read-only overview) ----
router.get('/users', async (req, res) => {
  const rows = await db.prepare('SELECT id, name, email, phone, role, created_at FROM users ORDER BY created_at DESC').all();
  res.json({ results: rows });
});

// ---- Enquiries / Inspections (all) ----
router.get('/enquiries', async (req, res) => {
  const rows = await db.prepare(`
    SELECT e.*, p.property_id as prop_code, p.title,
      (SELECT u.name FROM agents a JOIN users u ON u.id=a.user_id WHERE a.id = e.assigned_agent_id) as agent_name
    FROM enquiries e JOIN properties p ON p.id = e.property_id
    ORDER BY e.created_at DESC
  `).all();
  res.json({ results: rows });
});

router.get('/inspections', async (req, res) => {
  const rows = await db.prepare(`
    SELECT i.*, p.property_id as prop_code, p.title,
      (SELECT u.name FROM agents a JOIN users u ON u.id=a.user_id WHERE a.id = i.agent_id) as agent_name
    FROM inspections i JOIN properties p ON p.id = i.property_id
    ORDER BY i.created_at DESC
  `).all();
  res.json({ results: rows });
});

module.exports = router;
