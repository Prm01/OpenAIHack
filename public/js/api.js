export class ApiError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

/** Returns call(method, path, body, headers). Without a session it calls the public endpoints. */
export function client(session, onExpired) {
  return async (method, path, body, headers = {}) => {
    let res;
    try {
      res = await fetch(path, {
        method, signal: AbortSignal.timeout(15_000),
        headers: { ...(session && { authorization: `Bearer ${session.token}` }), ...(body !== undefined && { 'content-type': 'application/json' }), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch { throw new ApiError(0, 'offline', 'No connection to the server. Check your internet and try again.'); }
    const json = await res.json().catch(() => null);
    if (res.ok) return json;
    if (res.status === 401 && session) onExpired?.();
    throw new ApiError(res.status, json?.code ?? 'error', json?.errors?.[0]
      ? `${json.errors[0].field.split('.').at(-1)} ${json.errors[0].message}.` : json?.detail ?? `The server answered with error ${res.status}. Try again.`);
  };
}

/** Every page of the list. Stops at 1,000, far above one kitchen or one rider. */
export async function activeOrders(api) {
  const all = [];
  for (let before = ''; all.length < 1000;) {
    const page = await api('GET', `/api/orders?active=true${before && `&before=${encodeURIComponent(before)}`}`);
    all.push(...page.orders);
    if (!page.next_before) break;
    before = page.next_before;
  }
  return all;
}

/** Reads the order's live stream. Reconnects by itself and calls back with every event. */
export async function follow(session, id, signal, { onEvent, onLost, onGone }) {
  for (let wait = 1000; !signal.aborted; wait = Math.min(wait * 2, 15_000)) {
    const conn = new AbortController();
    const stop = () => conn.abort();
    signal.addEventListener('abort', stop);
    let quiet;
    // The server sends something at least every 10 s, so 25 s of silence means a dead connection.
    const alive = () => { clearTimeout(quiet); quiet = setTimeout(stop, 25_000); };
    try {
      alive();
      const res = await fetch(`/api/orders/${id}/track`, { headers: { authorization: `Bearer ${session.token}` }, signal: conn.signal });
      if ([401, 403, 404].includes(res.status)) { onGone((await res.json()).detail); return; }
      if (!res.ok) throw new Error('stream refused');
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      for (let buf = ''; ;) {
        const { done, value } = await reader.read();
        if (done) throw new Error('closed');
        alive();
        wait = 1000;
        buf += value;
        for (let i; (i = buf.indexOf('\n\n')) >= 0; buf = buf.slice(i + 2)) {
          const data = buf.slice(0, i).split('\n').find((l) => l.startsWith('data: '));
          if (!data) continue;
          const e = JSON.parse(data.slice(6));
          await onEvent(e);
          if (e.type === 'end') return;
        }
      }
    } catch {
      if (signal.aborted) return;
      onLost();
    } finally {
      clearTimeout(quiet);
      signal.removeEventListener('abort', stop);
      conn.abort();
    }
    await new Promise((r) => setTimeout(r, wait));
  }
}
