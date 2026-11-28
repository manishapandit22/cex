/**
 * `.env.example` gives the API address with its path (http://localhost:4000/api/v1) and the socket address with
 * /ws, while the clients add those paths themselves. Both spellings are accepted, so a setting copied from the
 * example works and so does a bare origin. Trailing slashes are ignored.
 */
export function originOf(configured: string | undefined, path: string, fallback: string): string {
  const value = (configured ?? '').trim().replace(/\/+$/, '');
  if (value === '') return fallback;
  return value.endsWith(path) ? value.slice(0, -path.length) : value;
}
