/** Hand the card token to the shop. Whatever it answers is ignored: the records say what happened. */
export async function sendToken(checkoutUrl: string, cardToken: string): Promise<void> {
  try {
    const response = await fetch(checkoutUrl, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cardToken }),
    });
    await response.body?.cancel();
  } catch {
    /* it may still have arrived */
  }
}
