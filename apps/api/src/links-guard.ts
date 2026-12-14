/** The link reader shares a network with the API only so that the API can call it: nothing is accepted from there. */
import net from 'node:net';
import type { FastifyInstance } from 'fastify';

export function refuseLinksNetwork(app: FastifyInstance, subnet: string | null | undefined): void {
  if (!subnet) return;
  const [address, prefix] = subnet.split('/');
  const list = new net.BlockList();
  list.addSubnet(address!, Number(prefix), 'ipv4');
  app.addHook('onRequest', async (req, reply) => {
    // The address of the connection itself: a forwarded-for header can say anything.
    const from = (req.raw.socket.remoteAddress ?? '').replace(/^::ffff:/i, '');
    if (net.isIPv4(from) && list.check(from, 'ipv4')) return reply.code(403).send({ error: 'forbidden' });
  });
}
