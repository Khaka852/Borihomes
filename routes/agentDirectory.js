// Public agent pages. Only public-safe fields are selected here.
const express = require('express');
const router = express.Router();
const db = require('../db/connection');
const { toPublicProperty } = require('../utils/propertySerializer');
const { socialLinks } = require('../utils/social');
const { buildWhatsAppLink } = require('../utils/whatsapp');

const VISIBLE = 'a.profile_published = 1 AND a.profile_hidden = 0';

router.get('/', async (req, res) => {
  const agents = await db.prepare(`
    SELECT a.id, u.name, a.bio, a.photo_url
    FROM agents a JOIN users u ON u.id = a.user_id
    WHERE ${VISIBLE} ORDER BY u.name
  `).all();
  res.render('agents', {
    title: 'Our Agents — BoriHomes',
    description: 'Meet the BoriHomes agents in Bori, Rivers State, and see the homes each one has listed.',
    agents,
  });
});

router.get('/:id', async (req, res) => {
  const agent = await db.prepare(`
    SELECT a.id, u.name, u.phone, a.bio, a.photo_url, a.social_platform, a.social_handle, a.profession, a.social_platform2, a.social_handle2
    FROM agents a JOIN users u ON u.id = a.user_id
    WHERE a.id = ? AND ${VISIBLE}
  `).get(req.params.id);
  if (!agent) return res.status(404).render('404', { title: 'Agent Not Found — BoriHomes' });

  const rows = await db.prepare(`
    SELECT * FROM properties WHERE agent_id = ? AND approval_status = 'approved'
      AND status IN ('Available','Reserved','Rented')
    ORDER BY created_at DESC, id DESC
  `).all(agent.id);
  const properties = [];
  for (const r of rows) {
    const images = await db.prepare('SELECT * FROM property_images WHERE property_id = ? ORDER BY display_order').all(r.id);
    properties.push(toPublicProperty(r, images.map((i) => ({ url: i.image_url, type: i.image_type }))));
  }

  res.render('agent-profile', {
    title: `${agent.name} — BoriHomes Agent`,
    description: `Homes listed by ${agent.name} on BoriHomes, Bori, Rivers State.`,
    ogImage: agent.photo_url || undefined,
    agent,
    socials: socialLinks(agent),
    whatsapp: buildWhatsAppLink(agent.phone, `Hello ${agent.name}, I saw your profile on BoriHomes.`),
    properties,
  });
});

module.exports = router;
