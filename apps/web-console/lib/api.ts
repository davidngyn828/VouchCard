export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** The gateway, through the console's own /api forwarding. */
export async function api<T>(path: string, init: { method?: 'GET' | 'POST'; body?: object } = {}): Promise<T> {
  const response = await fetch(`/api${path}`, {
    method: init.method ?? 'GET',
    headers: init.body ? { 'content-type': 'application/json' } : {},
    body: init.body ? JSON.stringify(init.body) : undefined,
    cache: 'no-store',
  });
  const answer = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(response.status, answer?.error ?? 'the console could not reach its server');
  return answer as T;
}
