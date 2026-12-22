export class IdempotencyConflictError extends Error {
  override name = 'IdempotencyConflictError';
}
export class ExternalRefConflictError extends Error {
  override name = 'ExternalRefConflictError';
}
export class NotFoundError extends Error {
  override name = 'NotFoundError';
}
export class InvalidRequestError extends Error {
  override name = 'InvalidRequestError';
}
