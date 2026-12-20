export class HttpError extends Error { status: number; constructor(status: number, message: string) { super(message); this.status = status; } }

export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  let r: Response;
  try { r = await fetch(`/api${path}`, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }); }
  catch { throw new Error('Cannot reach the server. Check your connection.'); }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new HttpError(r.status, data.error ?? 'Something went wrong.');
  return data;
}
