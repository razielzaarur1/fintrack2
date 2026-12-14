/** The owner manages the additional users here: add them, connect their Telegram, see and disconnect their devices, remove them. */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { addMember, createMemberCode, getSecret, inviteMember, listMembers, MEMBER_ALERTS, memberActivity, memberAlerts, removeMember, revokeMemberDevice, sendTestNotice, setMemberAlert, telegramCall, testTargets, UserError, type MemberAlert } from '@fintrack/app';
import type { ApiDeps } from '../deps.ts';
import { ConfirmBody, h, parse, requireConfirm } from '../http.ts';

const Id = z.object({ id: z.string().uuid() });

export async function memberRoutes(app: FastifyInstance, deps: ApiDeps): Promise<void> {
  const { ctx } = deps;
  const botName = async () => {
    const token = await getSecret(ctx, 'telegram_bot_token');
    if (!token) throw new UserError('no_telegram', 'קודם צריך להגדיר את בוט הטלגרם');
    return ((await telegramCall(token, 'getMe', {}, deps.telegramFetch)) as { username: string }).username;
  };
  const invite = async (bot: string, id: string) => {
    const i = await inviteMember(ctx, id);
    return { url: `https://t.me/${bot}?start=join_${i.token}`, expiresAt: i.expiresAt };
  };

  app.get('/api/members', h(async () => listMembers(ctx)));

  /** Everything they did: opened, looked at, changed. */
  app.get('/api/members/activity', h(async (req) => {
    const q = parse(z.object({ member: z.string().uuid().optional(), group: z.enum(['access', 'views', 'changes']).optional(), at: z.string().regex(/^[\d\-: .+]{19,40}$/).optional(), id: z.string().uuid().optional() }), req.query);
    return memberActivity(ctx, { memberId: q.member, group: q.group, before: q.at && q.id ? { at: q.at, id: q.id } : undefined });
  }));

  /** What the owner is told about each additional user. */
  app.get('/api/members/alerts', h(async () => memberAlerts(ctx)));
  app.put('/api/members/:id/alerts', h(async (req) => {
    const b = parse(z.object({ alert: z.enum(Object.keys(MEMBER_ALERTS) as [MemberAlert, ...MemberAlert[]]), on: z.boolean() }), req.body);
    await setMemberAlert(ctx, parse(Id, req.params).id, b.alert, b.on);
    return { ok: true };
  }));

  /** A test message to the owner or to one additional user, to see that it arrives. */
  app.get('/api/notifications/test', h(async () => testTargets(ctx)));
  app.post('/api/notifications/test', h(async (req) => {
    const { to } = parse(z.object({ to: z.union([z.literal('owner'), z.string().uuid()]) }), req.body);
    return sendTestNotice(ctx, to, deps.push ?? null, deps.telegramFetch);
  }));

  /**
   * Opening access for someone else needs the same Telegram code as connecting a device of the owner.
   * Comes back with the first step for them: a link that connects their Telegram, or a code for a device.
   */
  app.post('/api/members', h(async (req) => {
    const b = parse(ConfirmBody.extend({ name: z.string().trim().min(1).max(40), telegram: z.boolean() }), req.body);
    await requireConfirm(ctx, 'pair_device', { member: b.name }, b);
    const bot = b.telegram ? await botName() : null;
    const id = await addMember(ctx, b.name);
    return { id, ...(bot ? { invite: await invite(bot, id) } : { code: await createMemberCode(ctx, { memberId: id }) }) };
  }));
  app.post('/api/members/:id/invite', h(async (req) => {
    const { id } = parse(Id, req.params);
    await requireConfirm(ctx, 'pair_device', { invite: id }, parse(ConfirmBody, req.body ?? {}));
    return invite(await botName(), id);
  }));
  app.post('/api/members/:id/code', h(async (req) => {
    const { id } = parse(Id, req.params);
    await requireConfirm(ctx, 'pair_device', { code: id }, parse(ConfirmBody, req.body ?? {}));
    return createMemberCode(ctx, { memberId: id });
  }));

  app.delete('/api/members/:id', h(async (req) => removeMember(ctx, parse(Id, req.params).id)));
  app.delete('/api/member-devices/:id', h(async (req) => revokeMemberDevice(ctx, parse(Id, req.params).id)));
}
