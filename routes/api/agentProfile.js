// An agent's own public profile. Saves go live immediately (no approval);
// the admin can hide a profile from the Agents screen.
const express = require('express');
const router = express.Router();
const db = require('../../db/connection');
const { signToken } = require('../../middleware/auth');
const { PLATFORMS, cleanHandle, isValidHandle } = require('../../utils/social');

async function loadProfile(userId) {
  return db.prepare(`
    SELECT u.name, u.phone, a.id, a.bio, a.photo_url, a.social_platform, a.social_handle,
           a.profile_published, a.profile_hidden
    FROM agents a JOIN users u ON u.id = a.user_id WHERE u.id = ?
  `).get(userId);
}

router.get('/', async (req, res) => {
  const profile = await loadProfile(req.user.id);
  if (!profile) return res.status(404).json({ error: 'Profile not found.' });
  res.json(profile);
});

router.put('/', async (req, res) => {
  const current = await loadProfile(req.user.id);
  if (!current) return res.status(404).json({ error: 'Profile not found.' });
  const text = (v) => (typeof v === 'string' ? v.trim() : '');
  const name = text(req.body.name);
  const phone = text(req.body.phone);
  const bio = text(req.body.bio);
  const photo = text(req.body.photo_url);
  const platform = text(req.body.social_platform);
  const handle = cleanHandle(text(req.body.social_handle));
  const fail = (error) => res.status(400).json({ error });

  if (name.length < 2 || name.length > 60 || /[<>]/.test(name)) return fail('Enter your name (2 to 60 characters).');
  if (!/^\+?[0-9 -]{7,20}$/.test(phone)) return fail('Enter a valid phone number.');
  if (bio.length > 500) return fail('Keep your bio under 500 characters.');
  const cloud = process.env.CLOUDINARY_CLOUD_NAME;
  if (photo && photo !== current.photo_url &&
      !(cloud && photo.startsWith(`https://res.cloudinary.com/${cloud}/`) && !/["'<> ]/.test(photo))) {
    return fail('Please upload your photo using the photo button.');
  }
  if (handle && (!PLATFORMS[platform] || !isValidHandle(handle))) {
    return fail('Choose a social network and enter just your username, not a link.');
  }

  await db.prepare('UPDATE users SET name = ?, phone = ? WHERE id = ?').run(name, phone, req.user.id);
  await db.prepare(`UPDATE agents SET bio = ?, photo_url = ?, social_platform = ?, social_handle = ?, profile_published = 1 WHERE id = ?`)
    .run(bio, photo || null, handle ? platform : null, handle || null, current.id);

  // Refresh the login cookie so a new name shows straight away.
  const token = signToken({ id: req.user.id, role: 'agent', name, agentId: current.id });
  res.cookie('bh_token', token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge: 8 * 60 * 60 * 1000,
  });
  res.json({ ok: true, id: current.id, hidden: Boolean(current.profile_hidden) });
});

module.exports = router;
