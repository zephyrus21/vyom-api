// Shop staff get plain text for a validation problem. Zod's own messages are written for developers.
export function plainIssue(code: string | undefined, message: string | undefined): string {
  if (code === 'unrecognized_keys') return "This request has a field we don't recognise.";
  // Zod reports a missing value and a wrong type with one code. Only the missing one says "received undefined".
  if (code === 'invalid_type') return message?.endsWith('received undefined') ? 'This is required.' : 'This value is not valid.';
  return message ?? '';
}
