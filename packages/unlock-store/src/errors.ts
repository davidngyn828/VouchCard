/**
 * What may be logged about a failure. Messages are left out: a database error's message
 * lists every query parameter, including card tokens and payloads.
 */
export function safeError(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown error';
  const code = (error as { code?: unknown }).code ?? (error.cause as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' ? `${error.constructor.name} ${code}` : error.constructor.name;
}
