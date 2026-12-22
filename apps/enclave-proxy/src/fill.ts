// The functions handed to the page are typed against the DOM, whoever compiles this file.
/// <reference lib="dom" />
import type { Browser, BrowserContext, ElementHandle, Frame, Page } from 'playwright';
import { startEgress } from './egress';
import type { Card } from './issuer';

export type FillInput = {
  browser: Browser;
  url: string;
  shopOrigin: string;
  processors: string[];
  maxMicros: bigint;
  card: () => Promise<Card>;
  claim: () => Promise<boolean>;
  settled: () => Promise<void>;
  isPrivate?: (address: string) => boolean;
};

export type Filled = { sent: true } | { sent: false; reason: string };

const originOf = (address: string) => URL.parse(address)?.origin;

/** The page's own total in US dollars, or nothing if it is not stated exactly once and unambiguously. */
async function readTotal(page: Page): Promise<bigint | undefined> {
  const only = async (property: string) => {
    const found = await page.$$(`[itemprop="${property}"]`);
    if (found.length !== 1) return undefined;
    return ((await found[0]!.getAttribute('content')) ?? (await found[0]!.textContent()) ?? '').trim();
  };
  const price = /^(\d{1,9})(?:\.(\d{1,2}))?$/.exec((await only('totalPrice')) ?? '');
  if (!price || (await only('priceCurrency')) !== 'USD') return undefined;
  return BigInt(price[1]!) * 1_000_000n + BigInt((price[2] ?? '').padEnd(6, '0'));
}

type Fields = { frame: Frame; number: ElementHandle<HTMLInputElement>; expiry: ElementHandle; cvc: ElementHandle };

/** All three fields in one frame, and that frame the shop's or a listed processor's. */
async function findFields(page: Page, allowed: string[]): Promise<Fields | 'MISSING_FIELDS' | 'FRAME_NOT_ALLOWED'> {
  let elsewhere = false;
  for (const frame of page.frames()) {
    const [number, expiry, cvc] = await Promise.all(
      ['cc-number', 'cc-exp', 'cc-csc'].map((hint) => frame.$(`input[autocomplete~="${hint}"]`)));
    if (!number || !expiry || !cvc) continue;
    if (allowed.includes(originOf(frame.url()) ?? '')) {
      return { frame, number: number as ElementHandle<HTMLInputElement>, expiry, cvc };
    }
    elsewhere = true;
  }
  return elsewhere ? 'FRAME_NOT_ALLOWED' : 'MISSING_FIELDS';
}

/** Every address the form around the number could post to, or nothing if there is no form. */
const destinations = (number: Fields['number']) => number.evaluate((input) => {
  const form = input.form;
  if (!form) return null;
  // No named functions in here: `tsx` wraps them in a helper that the page does not have.
  // `form.elements` leaves image buttons out, and they can post elsewhere too.
  const images = [...document.querySelectorAll<HTMLInputElement>('input[type="image" i]')].filter((e) => e.form === form);
  const overrides = [...form.elements, ...images]
    .filter((e) => e.hasAttribute('formaction')).map((e) => e.getAttribute('formaction'));
  return [form.getAttribute('action'), ...overrides].map((address) => new URL(address || document.URL, document.baseURI).href);
});

/** Does not wait for the reply: how long to wait is decided by whoever asks the records. */
async function submit(number: Fields['number']): Promise<void> {
  const button = (await number.evaluateHandle((input) => [...input.form!.elements].find((e) =>
    e.matches('button:not([type]), button[type="submit"], input[type="submit"], input[type="image"]')) ?? null)).asElement();
  if (button) await (button as ElementHandle<Element>).click({ timeout: 5000, noWaitAfter: true });
  else await number.evaluate((input) => input.form!.requestSubmit());
}

/**
 * Check a checkout page, then type the card into it. The browser's traffic goes through a gate that is locked to
 * the shop and its processors before the first keystroke. Errors are never kept: they quote what was typed.
 */
export async function fillCheckout(input: FillInput): Promise<Filled> {
  const refuse = (reason: string): Filled => ({ sent: false, reason });
  const allowed = [input.shopOrigin, ...input.processors];
  const gate = await startEgress(allowed, input.isPrivate);
  let context: BrowserContext | undefined;
  let claimed = false;
  try {
    const { server, username, password } = gate;
    context = await input.browser.newContext({
      proxy: { server, username, password }, serviceWorkers: 'block', acceptDownloads: false,
    });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    await page.goto(input.url);
    if (originOf(page.url()) !== input.shopOrigin) return refuse('LEFT_THE_SHOP');

    const total = await readTotal(page);
    if (total === undefined) return refuse('NO_TOTAL');
    if (total > input.maxMicros) return refuse('TOTAL_OVER_MAXIMUM');

    const fields = await findFields(page, allowed);
    if (typeof fields === 'string') return refuse(fields);
    const targets = await destinations(fields.number);
    if (!targets) return refuse('NO_FORM');
    if (!targets.every((address) => allowed.includes(originOf(address) ?? ''))) return refuse('FORM_GOES_ELSEWHERE');

    let card: Card;
    try {
      card = await input.card();
    } catch {
      return refuse('UNAVAILABLE');
    }
    gate.lock(allowed);
    // Nothing can leave for another origin now; make sure the page has not already gone there.
    if (originOf(page.url()) !== input.shopOrigin) return refuse('LEFT_THE_SHOP');
    if (!allowed.includes(originOf(fields.frame.url()) ?? '')) return refuse('FRAME_NOT_ALLOWED');
    try {
      if (!(await input.claim())) return refuse('ALREADY_SENT');
    } catch {
      return refuse('UNAVAILABLE');
    }

    claimed = true;
    try {
      await fields.number.fill(card.number);
      await fields.expiry.fill(card.expiry);
      await fields.cvc.fill(card.cvc);
      await submit(fields.number);
    } catch {
      /* part of the card may have gone: the records say what came of it */
    }
    await input.settled();
    return { sent: true };
  } catch {
    return claimed ? { sent: true } : refuse('PAGE_FAILED');
  } finally {
    await context?.close().catch(() => {});
    await gate.close();
  }
}
