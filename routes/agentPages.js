const express = require('express');
const router = express.Router();
const db = require('../db/connection');
const { requirePageRole } = require('../middleware/auth');
const { KNOWN_AREAS } = require('../utils/locations');

const { PLATFORMS, socialLinks } = require('../utils/social');
const { toPublicProperty } = require('../utils/propertySerializer');

router.use(requirePageRole('agent'));

router.get('/', async (req, res) => {
  const agentId = req.user.agentId;
  const stats = {
    total: (await db.prepare('SELECT COUNT(*) c FROM properties WHERE agent_id=?').get(agentId)).c,
    available: (await db.prepare("SELECT COUNT(*) c FROM properties WHERE agent_id=? AND status='Available'").get(agentId)).c,
    rented: (await db.prepare("SELECT COUNT(*) c FROM properties WHERE agent_id=? AND status='Rented'").get(agentId)).c,
    newEnquiries: (await db.prepare("SELECT COUNT(*) c FROM enquiries WHERE assigned_agent_id=? AND status='New'").get(agentId)).c,
    pendingInspections: (await db.prepare("SELECT COUNT(*) c FROM inspections WHERE agent_id=? AND status='Pending'").get(agentId)).c,
  };
  const agent = await db.prepare(`
    SELECT u.name, a.id, a.bio, a.photo_url, a.profession, a.social_platform, a.social_handle,
           a.social_platform2, a.social_handle2, a.profile_published, a.profile_hidden
    FROM agents a JOIN users u ON u.id = a.user_id WHERE a.id = ?
  `).get(agentId);
  if (!agent) return res.redirect('/login');
  const rows = await db.prepare('SELECT * FROM properties WHERE agent_id = ? ORDER BY created_at DESC, id DESC').all(agentId);
  const properties = [];
  for (const r of rows) {
    const images = await db.prepare('SELECT * FROM property_images WHERE property_id = ? ORDER BY display_order').all(r.id);
    properties.push(toPublicProperty(r, images.map((i) => ({ url: i.image_url, type: i.image_type }))));
  }
  res.render('agent/dashboard', {
    title: 'Dashboard — BoriHomes',
    layout: 'agent/_layout',
    stats,
    agent,
    properties,
    socials: socialLinks(agent),
    platforms: PLATFORMS,
    cloudName: process.env.CLOUDINARY_CLOUD_NAME || null,
    uploadPreset: process.env.CLOUDINARY_UPLOAD_PRESET || null,
  });
});

router.get('/properties', (req, res) => {
  res.render('agent/properties', { title: 'My Properties — BoriHomes', layout: 'agent/_layout' });
});

router.get('/add-property', (req, res) => {
  const cloudinaryCloudName = process.env.CLOUDINARY_CLOUD_NAME || null;
  const cloudinaryUploadPreset = process.env.CLOUDINARY_UPLOAD_PRESET || null;
  res.render('agent/add-property', {
    title: 'Add Property — BoriHomes',
    layout: 'agent/_layout',
    locations: KNOWN_AREAS,
    cloudinaryCloudName,
    cloudinaryUploadPreset,
    photosEnabled: Boolean(cloudinaryCloudName && cloudinaryUploadPreset),
  });
});

router.get('/enquiries', (req, res) => {
  res.render('agent/enquiries', { title: 'Enquiries — BoriHomes', layout: 'agent/_layout' });
});

router.get('/inspections', (req, res) => {
  res.render('agent/inspections', { title: 'Inspections — BoriHomes', layout: 'agent/_layout' });
});

// The profile now lives on the dashboard.
router.get('/profile', (req, res) => res.redirect('/agent'));

module.exports = router;
