/**
 * The logo of the app, chosen on each device for itself. The choice is also written
 * - in a cookie: nginx answers /manifest.webmanifest by it, so the installed app gets the chosen icon, and
 * - in the browser's cache storage: the service worker shows it in messages, and it can read neither of the others.
 */
export const LOGOS = ['f', 'a', 'b', 'c', 'd', 'e', 'h'] as const;
export type LogoId = (typeof LOGOS)[number];

export function chosenLogo(): LogoId {
  const v = localStorage.getItem('logo');
  return LOGOS.find((l) => l === v) ?? 'f';
}

/**
 * The pictures of the messages are kept on the device: when a message arrives, the sign-in in front of the site
 * (Cloudflare Access) may have ended, and then the site does not give them out.
 */
async function keepForMessages(id: LogoId): Promise<void> {
  const cache = await caches.open('ft-logo');
  await cache.put('/logo', new Response(id));
  for (const url of [`/logos/${id}/icon-192.png`, `/logos/${id}/badge-96.png`]) {
    const r = await fetch(url);
    if (r.ok && r.headers.get('content-type') === 'image/png') await cache.put(url, r);
  }
}

/** When the page opens, and after a choice. */
export function applyLogo(): void {
  const id = chosenLogo();
  document.cookie = `ft_logo=${id}; path=/; max-age=${400 * 86400}; samesite=lax${location.protocol === 'https:' ? '; secure' : ''}`;
  for (const [rel, file] of [['icon', 'icon.svg'], ['apple-touch-icon', 'apple-touch-icon.png']] as const) document.querySelector(`link[rel="${rel}"]`)?.setAttribute('href', `/logos/${id}/${file}`);
  if ('caches' in window) void keepForMessages(id).catch(() => {});
}

/** The page is loaded again: the browser has already prepared the installation with the previous icon. */
export function chooseLogo(id: LogoId): void {
  localStorage.setItem('logo', id);
  applyLogo();
  location.reload();
}
