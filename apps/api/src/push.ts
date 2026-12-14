/** Web Push: the key pair that signs the messages (made once), and the sender. */
import webpush from 'web-push';
import { getSecret, setSecret, type AppContext, type PushSender } from '@fintrack/app';

export async function pushKeys(ctx: AppContext): Promise<{ publicKey: string; privateKey: string }> {
  const [pub, priv] = [await getSecret(ctx, 'vapid_public'), await getSecret(ctx, 'vapid_private')];
  if (pub && priv) return { publicKey: pub, privateKey: priv };
  const k = webpush.generateVAPIDKeys();
  await setSecret(ctx, 'vapid_public', k.publicKey);
  await setSecret(ctx, 'vapid_private', k.privateKey);
  return k;
}

export async function pushSender(ctx: AppContext): Promise<PushSender> {
  const k = await pushKeys(ctx);
  return {
    async send(sub, payload, ttlSeconds = 86_400) {
      try {
        // High urgency: a phone that lies unused holds back the others until somebody picks it up.
        // Apple refuses a contact address that is not on a public domain. It is not a real mailbox.
        await webpush.sendNotification(sub as never, payload, { TTL: ttlSeconds, urgency: 'high', timeout: 15_000, vapidDetails: { subject: 'mailto:noreply@example.com', ...k } });
        return { gone: false };
      } catch (e) {
        const code = (e as { statusCode?: number }).statusCode;
        if (code === 404 || code === 410) return { gone: true };
        throw e;
      }
    },
  };
}
