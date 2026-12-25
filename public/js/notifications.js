(function () {
  const btn = document.getElementById('bellBtn');
  const list = document.getElementById('bellList');
  const count = document.getElementById('bellCount');
  let newest = 0;

  async function load() {
    const res = await fetch('/api/agent/notifications');
    if (!res.ok) return;
    const data = await res.json();
    count.textContent = data.unread;
    count.hidden = !data.unread;
    newest = data.results.length ? data.results[0].id : 0;
    list.innerHTML = '';
    if (!data.results.length) list.textContent = 'No notifications yet.';
    data.results.forEach((n) => {
      const a = document.createElement('a');
      a.href = n.link;
      a.textContent = n.message;
      if (!n.is_read) a.className = 'unread';
      list.appendChild(a);
    });
  }

  btn.addEventListener('click', async () => {
    list.hidden = !list.hidden;
    btn.setAttribute('aria-expanded', String(!list.hidden));
    if (!list.hidden && newest) {
      count.hidden = true;
      await fetch('/api/agent/notifications/read', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ upTo: newest }) });
    }
  });

  load();
  setInterval(() => { if (list.hidden) load(); }, 60000);
})();
