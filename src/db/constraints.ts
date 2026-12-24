// Returns the name of the constraint a database error violated for the given SQLSTATE, or undefined for any other
// error. Drizzle keeps the driver's error on .cause, so the chain is walked.
export function constraintViolation(error: unknown, sqlstate: string): string | undefined {
  for (let e: unknown = error, depth = 0; e instanceof Error && depth < 5; e = e.cause, depth++) {
    const { code, constraint } = e as { code?: unknown; constraint?: unknown };
    if (code === sqlstate) return typeof constraint === 'string' ? constraint : '';
  }
  return undefined;
}

export function uniqueViolation(error: unknown): string | undefined {
  return constraintViolation(error, '23505');
}

export function foreignKeyViolation(error: unknown): string | undefined {
  return constraintViolation(error, '23503');
}
