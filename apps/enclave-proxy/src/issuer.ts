export type Card = { number: string; expiry: string; cvc: string };
export type Issuer = (cardToken: string) => Promise<Card>;

/** Errors carry no detail: a failed answer could hold card details. */
export const issuerClient = (url: string, revealSecret: string): Issuer => async (cardToken) => {
  try {
    const response = await fetch(`${url}/cards`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${revealSecret}` },
      body: JSON.stringify({ cardToken }),
    });
    const card = response.ok ? ((await response.json()) as Card) : undefined;
    if (card?.number && card.expiry && card.cvc) return card;
  } catch {
    /* reported below */
  }
  throw new Error('the issuer gave no card');
};
