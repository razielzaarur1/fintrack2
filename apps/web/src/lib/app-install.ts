/** The additional users' site as an app on the phone: installing it, and push messages for this device. */
import { api, del, put } from './api.ts';

interface InstallPrompt extends Event { prompt: () => Promise<{ outcome: 'accepted' | 'dismissed' }> }
let waiting: InstallPrompt | null = null;
const changed = new Set<() => void>();
// Chrome offers the installation once, early. It is kept for the button.
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); waiting = e as InstallPrompt; changed.forEach((f) => f()); });
window.addEventListener('appinstalled', () => { waiting = null; changed.forEach((f) => f()); });

export const onInstallChange = (f: () => void) => { changed.add(f); return () => { changed.delete(f); }; };
export const canInstall = () => !!waiting;
export async function install(): Promise<void> {
  const p = waiting;
  waiting = null;
  await p?.prompt();
  changed.forEach((f) => f());
}
export const isInstalled = () => matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true;
/** An iPad says it is a Mac, but a Mac has no touch screen. */
export const isApple = () => /iPhone|iPad/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);

export type PushState = 'insecure' | 'install_first' | 'unsupported' | 'blocked' | 'off' | 'on';
interface ServerPush { on: boolean; publicKey: string | null }

const worker = () => navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready);
const bytes = (key: string) => Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

async function subscribe(publicKey: string): Promise<void> {
  const reg = await worker();
  const options = { userVisibleOnly: true, applicationServerKey: bytes(publicKey) };
  // An old subscription made with another key refuses a new one.
  const sub = await reg.pushManager.subscribe(options).catch(async () => { await (await reg.pushManager.getSubscription())?.unsubscribe(); return reg.pushManager.subscribe(options); });
  const { endpoint, keys } = sub.toJSON();
  await put('/api/push', { endpoint, keys });
}

export async function pushState(): Promise<PushState> {
  if (!window.isSecureContext) return 'insecure';
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return isApple() && !isInstalled() ? 'install_first' : 'unsupported';
  const s = await api<ServerPush>('/api/push');
  if (!s.publicKey) return 'unsupported';
  if (Notification.permission === 'denied') return 'blocked';
  return s.on && Notification.permission === 'granted' ? 'on' : 'off';
}

/** Called from a press: browsers ask for permission only then. */
export async function turnPushOn(): Promise<PushState> {
  if ((await Notification.requestPermission()) !== 'granted') return Notification.permission === 'denied' ? 'blocked' : 'off';
  const { publicKey } = await api<ServerPush>('/api/push');
  if (!publicKey) return 'unsupported';
  await subscribe(publicKey);
  return 'on';
}

export async function turnPushOff(): Promise<void> {
  await del('/api/push');
  await forgetPush();
}

/** In the browser only: used when the device is disconnected. */
export async function forgetPush(): Promise<void> {
  if (!('serviceWorker' in navigator)) return;
  const reg = await navigator.serviceWorker.getRegistration();
  await (await reg?.pushManager?.getSubscription())?.unsubscribe();
}

/** When the app opens: a browser sometimes replaces its address for messages, and the server has to know the new one. */
export async function refreshPush(): Promise<void> {
  if (!window.isSecureContext || !('serviceWorker' in navigator)) return;
  await worker();
  if (!('PushManager' in window) || !('Notification' in window) || Notification.permission !== 'granted') return;
  const s = await api<ServerPush>('/api/push', { quiet: true });
  if (s.on && s.publicKey) await subscribe(s.publicKey);
}
