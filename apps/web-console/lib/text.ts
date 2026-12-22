/** The agent wrote this: replace anything invisible or able to reorder what is read before approving. */
export const printable = (text: string): string => text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, '?');
