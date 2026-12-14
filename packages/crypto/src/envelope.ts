/**
 * Bank credentials envelope (plan §14): the API can only ENCRYPT (RSA public key); only the
 * worker holds the private key and can decrypt. Format: "env1:" + base64(JSON{k,iv,tag,ct}).
 */
import crypto from 'node:crypto';

export function sealCredentials(publicPem: string, data: Record<string, string>): string {
  const key = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(JSON.stringify(data), 'utf8'), c.final()]);
  const k = crypto.publicEncrypt({ key: publicPem, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, key);
  key.fill(0);
  return 'env1:' + Buffer.from(JSON.stringify({ k: k.toString('base64'), iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), ct: ct.toString('base64') })).toString('base64');
}

export function openCredentials(privatePem: string, sealed: string): Record<string, string> {
  if (!sealed.startsWith('env1:')) throw new Error('unknown credentials format');
  const o = JSON.parse(Buffer.from(sealed.slice(5), 'base64').toString('utf8')) as { k: string; iv: string; tag: string; ct: string };
  const key = crypto.privateDecrypt({ key: privatePem, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(o.k, 'base64'));
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(o.iv, 'base64'));
  d.setAuthTag(Buffer.from(o.tag, 'base64'));
  const pt = Buffer.concat([d.update(Buffer.from(o.ct, 'base64')), d.final()]).toString('utf8');
  key.fill(0);
  return JSON.parse(pt) as Record<string, string>;
}

export function generateCredentialKeys(): { publicPem: string; privatePem: string } {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 3072 });
  return { publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(), privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
}
