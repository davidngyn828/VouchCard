import { buildSimulator } from './app';

const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
};

const app = buildSimulator({
  authUrl: process.env.AUTH_URL ?? 'http://127.0.0.1:4002',
  eventsUrl: process.env.EVENTS_URL ?? 'http://127.0.0.1:4003',
  webhookSecret: env('WEBHOOK_SECRET'),
  revealSecret: env('CARD_REVEAL_SECRET'),
});
// Local only: anyone who can reach this can charge a card.
await app.listen({ port: Number(process.env.PORT ?? 4008), host: '127.0.0.1' });
