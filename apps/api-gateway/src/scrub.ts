/** No card token leaves the gateway, whatever free text it got into. */
export const scrub = (json: string): string => json.replace(/tok_[0-9a-f]{64}/gi, 'tok_…');
