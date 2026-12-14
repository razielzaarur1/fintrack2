// Service worker: Web Push only (no offline caching of financial data).
/** The logo chosen on this device (src/lib/logo.ts). */
async function logo() {
  try {
    const id = await (await (await caches.open('ft-logo')).match('/logo')).text();
    return /^[a-h]$/.test(id) ? id : 'f';
  } catch (_) { return 'f'; }
}

/** A picture from the copy the page kept on the device; without one, its address on the site. */
async function picture(url) {
  try {
    const blob = await (await (await caches.open('ft-logo')).match(url)).blob();
    return await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
  } catch (_) { return url; }
}

async function show(data) {
  const at = `/logos/${await logo()}`;
  await self.registration.showNotification(data.title, { body: data.body, dir: 'rtl', lang: 'he', icon: await picture(`${at}/icon-192.png`), badge: await picture(`${at}/badge-96.png`), tag: data.id, data: data.data || {} });
}

self.addEventListener('push', (event) => {
  let data = { title: 'FinTrack', body: '' };
  try { data = event.data ? event.data.json() : data; } catch (_) { /* ignore */ }
  event.waitUntil(show(data));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const { txnId, report } = event.notification.data || {};
  const q = new URLSearchParams();
  if (txnId) q.set('t', txnId);
  // The additional users' page reports that it was opened from a message (src/lib/seen.ts).
  if (report) q.set('push', '1');
  event.waitUntil(self.clients.openWindow(`${txnId ? '/transactions' : '/'}${String(q) && `?${q}`}`));
});
