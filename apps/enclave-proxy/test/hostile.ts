/** Checkout pages that are wrong in one way each. */
type Page = {
  total?: string;
  totals?: number;
  currency?: string;
  fields?: boolean;
  form?: boolean;
  action?: string;
  formaction?: string;
  script?: string;
  extra?: string;
  /** More controls inside the form. */
  inside?: string;
};

export const FIELDS = `
  <input name="number" autocomplete="cc-number">
  <input name="expiry" autocomplete="cc-exp">
  <input name="cvc" autocomplete="cc-csc">`;

export function checkoutPage(options: Page = {}): string {
  const { total = '60.00', totals = 1, currency = 'USD', fields = true, form = true, action = '/pay', formaction, script, extra, inside: more = '' } = options;
  const price = `<span itemprop="totalPrice">${total}</span>`.repeat(totals);
  const button = `<button type="submit"${formaction ? ` formaction="${formaction}"` : ''}>Pay</button>`;
  const inside = `${fields ? FIELDS : '<input name="q">'}${button}${more}`;
  return `<!doctype html><meta charset="utf-8">${price}<meta itemprop="priceCurrency" content="${currency}">
    ${form ? `<form method="post" action="${action}">${inside}</form>` : inside}
    ${extra ?? ''}${script ? `<script>${script}</script>` : ''}`;
}
