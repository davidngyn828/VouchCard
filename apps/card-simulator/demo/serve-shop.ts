import { buildShop } from '../src/shop';

const app = buildShop({ chargeUrl: `${process.env.CARD_ISSUER_URL ?? 'http://127.0.0.1:4008'}/charges` });
const port = Number(process.env.PORT ?? 4009);
await app.listen({ port, host: '127.0.0.1' });
console.log(`A demo shop is at http://127.0.0.1:${port}/checkout?total=20.00`);
