// Social handles: only the username is stored, and the link is built here, so
// an agent can never put an arbitrary web address on a public page.
const PLATFORMS = {
  instagram: { label: 'Instagram', base: 'https://www.instagram.com/' },
  facebook: { label: 'Facebook', base: 'https://www.facebook.com/' },
  tiktok: { label: 'TikTok', base: 'https://www.tiktok.com/@' },
  x: { label: 'X (Twitter)', base: 'https://x.com/' },
};

function cleanHandle(value) {
  return String(value || '').trim().replace(/^@/, '');
}

function isValidHandle(handle) {
  return /^[A-Za-z0-9._]{1,50}$/.test(handle);
}

function socialLink(platform, handle) {
  if (!PLATFORMS[platform] || !isValidHandle(handle || '')) return null;
  return { label: PLATFORMS[platform].label, handle, url: PLATFORMS[platform].base + handle };
}

function socialLinks(agent) {
  return [
    socialLink(agent.social_platform, agent.social_handle),
    socialLink(agent.social_platform2, agent.social_handle2),
  ].filter(Boolean);
}

module.exports = { PLATFORMS, cleanHandle, isValidHandle, socialLink, socialLinks };
