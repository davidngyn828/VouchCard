import { InvalidRequestError } from './errors';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertUuid(name: string, value: unknown): void {
  if (typeof value !== 'string' || !UUID.test(value)) throw new InvalidRequestError(`${name} must be a UUID`);
}

/** Refuse malformed ids before they reach the database, whose errors quote the query. */
export function assertIds(arg: unknown): void {
  // A bare argument is an organization id; createOrganization's object has none of these keys.
  if (typeof arg !== 'object' || arg === null) return assertUuid('orgId', arg);
  for (const [name, value] of Object.entries(arg)) {
    const optional = (name === 'mandateId' || name === 'clearanceId') && value === undefined;
    if (['orgId', 'holdId', 'mandateId', 'principalId', 'clearanceId'].includes(name) && !optional) assertUuid(name, value);
  }
}
