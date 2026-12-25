const SVG_TAGS = new Set(['svg', 'g', 'path', 'line', 'circle', 'text', 'title', 'rect', 'image']);

/** Builds one element. Text always goes in as text, so names from the server can never become HTML. */
export function h(tag, props, ...kids) {
  const svg = SVG_TAGS.has(tag);
  const el = svg ? document.createElementNS('http://www.w3.org/2000/svg', tag) : document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'style') Object.assign(el.style, v);
    else if (k === 'value') el.value = v;
    else el.setAttribute(k === 'class' ? 'class' : k, v === true ? '' : v);
  }
  el.append(...kids.flat(3).filter((x) => x != null && x !== false).map((x) => (x instanceof Node ? x : String(x))));
  return el;
}

/** Replaces the content, but keeps focus, typed text and open folds of elements that carry the same data-k. */
export function paint(root, ...kids) {
  const active = root.contains(document.activeElement) ? document.activeElement : null;
  const focus = active?.dataset.k;
  const range = focus && 'selectionStart' in active ? [active.selectionStart, active.selectionEnd] : null;
  const typed = new Map([...root.querySelectorAll('input[data-k], select[data-k]')].map((e) => [e.dataset.k, e.value]));
  const open = new Set([...root.querySelectorAll('details[open][data-k]')].map((e) => e.dataset.k));
  root.replaceChildren(...kids.flat(3).filter(Boolean));
  for (const e of root.querySelectorAll('[data-k]')) {
    if (typed.has(e.dataset.k)) e.value = typed.get(e.dataset.k);
    if (open.has(e.dataset.k)) e.open = true;
    if (focus && e.dataset.k === focus) {
      e.focus({ preventScroll: true });
      try { if (range) e.setSelectionRange(...range); } catch { /* not a text field */ }
    }
  }
}

let toastTimer;
export function toast(text) {
  const el = document.getElementById('toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 6000);
}

/** A button that cannot be pressed twice while its work runs, and says what went wrong. */
export function button(label, run, { kind = '', k, name } = {}) {
  const b = h('button', { type: 'button', class: kind, 'data-k': k, 'aria-label': name }, label);
  b.addEventListener('click', async () => {
    b.disabled = true;
    b.setAttribute('aria-busy', 'true');
    try { await run(); } catch (err) { toast(err.message); }
    b.disabled = false;
    b.removeAttribute('aria-busy');
  });
  return b;
}

/** For actions that cannot be undone: the first press asks, the second does it. */
export function confirmButton(label, ask, run, k) {
  const box = h('span', { class: 'confirm' });
  const idle = () => box.replaceChildren(button(label, () => {
    const yes = button(ask, async () => { try { await run(); } finally { idle(); } }, { kind: 'danger' });
    box.replaceChildren(yes, button('Keep it', idle));
    yes.focus();
  }, { k }));
  idle();
  return box;
}

/** Runs now and then every `ms`, one at a time. Returns a function that runs it again at once. */
export function poll(signal, ms, run) {
  let timer;
  let busy = null;
  const tick = () => {
    clearTimeout(timer);
    busy ??= Promise.resolve().then(run).catch(() => {}).finally(() => {
      busy = null;
      if (!signal.aborted) timer = setTimeout(tick, ms);
    });
    return busy;
  };
  signal.addEventListener('abort', () => clearTimeout(timer));
  tick();
  return async () => { await busy; return signal.aborted ? undefined : tick(); };
}

export const money = (paise) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', trailingZeroDisplay: 'stripIfInteger' }).format(paise / 100);
export const clock = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
export const shortId = (id) => id.slice(0, 4).toUpperCase();
export const distance = (m) => (m < 950 ? `${Math.max(10, Math.round(m / 10) * 10)} m` : `${(m / 1000).toFixed(1)} km`);
export const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
export const STATUS = {
  PLACED: 'Placed', ACCEPTED: 'Preparing', READY: 'Ready', PICKED_UP: 'On the way', DELIVERED: 'Delivered', CANCELLED: 'Cancelled',
};
export const itemText = (o) => o.items.map((i) => `${i.quantity} × ${i.name}`).join(', ');
