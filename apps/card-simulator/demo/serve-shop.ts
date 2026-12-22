import { buildShop } from '../src/shop';

const app = buildShop({ chargeUrl: `${process.env.CARD_ISSUER_URL ?? 'http://127.0.0.1:4008'}/charges` });
await app.listen({ port: Number(process.env.PORT ?? 4009), host: '127.0.0.1' });
console.log('A demo shop is at http://127.0.0.1:4009/checkout?total=20.00');
