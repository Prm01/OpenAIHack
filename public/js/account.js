import { client } from './api.js';
import { askPlace } from './place.js';
import { dishPhoto, scene } from './pictures.js';
import { button, h, itemText, money, plural, STATUS } from './ui.js';

const PAGES = {
  login: { photo: 'door', title: 'Log in', text: 'Order food and follow your rider.', action: 'Log in' },
  register: { photo: 'rider', title: 'Create your account', text: 'Then order, pay and follow your rider.', action: 'Sign up' },
  partner: { photo: 'kitchen', title: 'Partner log in', text: 'For restaurants, riders and the operations team. Your admin makes your account.', action: 'Log in' },
};
/** One line under the input that says what is wrong with it. */
const WRONG = {
  name: () => 'Tell us your name.',
  email: (v) => (v ? 'This email address is not complete.' : 'Type your email address.'),
  password: (v, isNew) => (!v ? 'Type your password.' : isNew && v.length < 10 ? `${plural(10 - v.length, 'more character')} needed.` : ''),
};

/** Log in, sign up, or the partners' door. `onDone` gets the new session. `tries` are the shared test logins, if this server has them. */
export function mountAuth(root, { kind, why, onDone, tries = [], tryAs, home }) {
  const page = PAGES[kind];
  const isNew = kind === 'register';
  const open = client(null);
  const alert = h('p', { class: 'notice', role: 'alert', hidden: true });
  const say = (input, text) => {
    const line = f.querySelector(`#${input.id}-wrong`);
    line.textContent = text;
    line.hidden = !text;
    input.setAttribute('aria-invalid', String(Boolean(text)));
  };
  const field = (label, name, props, extra) => h('div', null, h('label', { for: `auth-${name}` }, label),
    h('div', { class: 'input-row' }, h('input', { id: `auth-${name}`, name, 'aria-describedby': `auth-${name}-wrong`, ...props, oninput: (e) => { if (e.target.getAttribute('aria-invalid') === 'true') check(e.target); } }), extra),
    h('p', { class: 'wrong', id: `auth-${name}-wrong`, hidden: true }));
  const check = (input) => {
    const ok = input.name === 'email' ? /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(input.value) : input.name === 'name' ? input.value.trim() : !WRONG.password(input.value, isNew);
    say(input, ok ? '' : WRONG[input.name](input.value, isNew));
    return Boolean(ok);
  };
  const eye = h('button', { type: 'button', class: 'show', 'aria-label': 'Show password', onclick: () => {
    const input = f.elements.password;
    const hidden = input.type === 'password';
    input.type = hidden ? 'text' : 'password';
    eye.textContent = hidden ? 'Hide' : 'Show';
    eye.setAttribute('aria-label', `${eye.textContent} password`);
  } }, 'Show');
  const f = h('form', { class: 'stack', novalidate: true, onsubmit: async (ev) => {
    ev.preventDefault();
    alert.hidden = true;
    const bad = [...f.querySelectorAll('input')].filter((i) => !check(i));
    if (bad.length) { bad[0].focus(); return; }
    const save = f.querySelector('.main');
    save.disabled = true;
    save.textContent = 'One moment…';
    const sent = Object.fromEntries(new FormData(f));
    try { onDone(await open('POST', `/api/auth/${isNew ? 'register' : 'login'}`, { ...sent, ...(isNew && home && { home }) }), sent.email); } catch (err) {
      if (err.code === 'email_taken') say(f.elements.email, 'This email already has an account. Log in instead.');
      else { alert.textContent = err.message; alert.hidden = false; }
    }
    save.disabled = false;
    save.textContent = page.action;
  } }, alert,
  isNew && field('Your name', 'name', { maxlength: 100, autocomplete: 'name' }),
  field('Email', 'email', { type: 'email', maxlength: 254, autocomplete: 'email' }),
  field(isNew ? 'Password (10 characters or more)' : 'Password', 'password', { type: 'password', maxlength: 200, autocomplete: isNew ? 'new-password' : 'current-password' }, eye),
  h('button', { class: 'main' }, page.action));

  const test = kind === 'partner' ? tries.filter((r) => r !== 'customer') : tries.filter((r) => r === 'customer');
  const NAMES = { customer: 'Continue as test customer', restaurant: 'Restaurant', rider: 'Rider', admin: 'Operations' };
  root.replaceChildren(h('div', { class: 'auth' }, h('div', { class: 'auth-photo' }, scene(page.photo)),
    h('div', { class: 'auth-form stack wide' },
      h('header', { class: 'stack' }, h('h1', null, page.title), h('p', { class: 'soft' }, why ?? page.text)), f,
      kind === 'login' && h('p', null, 'New here? ', h('a', { href: '#/sign-up' }, 'Create an account')),
      isNew && h('p', null, 'Already have an account? ', h('a', { href: '#/log-in' }, 'Log in')),
      kind === 'partner' ? h('p', null, 'Here to order food? ', h('a', { href: '#/log-in' }, 'Customer log in'))
        : h('p', { class: 'soft' }, 'Restaurant or rider? ', h('a', { href: '#/partner' }, 'Partner log in')),
      test.length > 0 && h('section', { class: 'test-door stack' }, h('h2', null, 'Only testing?'),
        h('p', { class: 'soft' }, 'One tap, no form. Everybody shares these accounts, so do not type real personal details.'),
        h('div', { class: 'actions' }, test.map((r) => button(NAMES[r], () => tryAs(r))))))));
  return () => {};
}

/** The customer's own page: orders, name, saved place, log out. */
export function mountAccount(root, session, env) {
  const api = client(session, env.onExpired);
  let gone = false;
  root.replaceChildren(h('p', { class: 'soft' }, 'Loading your account…'));
  const row = (o) => h('a', { class: `button row${['DELIVERED', 'CANCELLED'].includes(o.status) ? '' : ' active'}`, href: `#/order/${o.id}` }, dishPhoto(o.items[0].name, 64),
    h('span', { class: 'grow' }, h('b', null, o.restaurant.name), h('small', null, itemText(o)),
      h('small', null, `${new Date(o.placed_at).toLocaleDateString([], { day: 'numeric', month: 'short' })}, ${STATUS[o.status].toLowerCase()}`)), h('span', { class: 'num' }, money(o.total)));

  async function load() {
    try {
      const [me, first] = await Promise.all([api('GET', '/api/me'), api('GET', '/api/orders')]);
      if (gone) return;
      const orders = [...first.orders];
      let next = first.next_before;
      const list = h('div', { class: 'stack' });
      const draw = () => list.replaceChildren(...orders.map(row), ...(next ? [button('Show older orders', async () => {
        const page = await api('GET', `/api/orders?before=${encodeURIComponent(next)}`);
        orders.push(...page.orders); next = page.next_before; draw();
      })] : []));
      draw();
      const name = h('input', { id: 'my-name', name: 'name', value: me.name, maxlength: 100, autocomplete: 'name', required: true, disabled: me.is_test });
      const place = h('p', null);
      const showPlace = () => { place.textContent = me.location ? 'Saved. New devices start with it.' : 'Not saved yet.'; };
      showPlace();
      root.replaceChildren(h('h1', null, `Hello, ${me.name}`), h('div', { class: 'my' },
        h('section', { class: 'stack' }, h('h2', null, 'Your orders'), orders.length ? list
          : h('div', { class: 'stack' }, h('p', { class: 'soft' }, 'No orders yet.'), h('p', null, h('a', { class: 'button main', href: '#/' }, 'Find something to eat')))),
        h('section', { class: 'card stack' }, h('h2', null, 'Your details'),
          h('form', { class: 'stack', onsubmit: async (ev) => {
            ev.preventDefault();
            try { const saved = await api('PATCH', '/api/me', { name: name.value.trim() }); env.onName(saved.name); env.toast('Your name is saved.'); } catch (err) { env.toast(err.message); }
          } }, h('div', null, h('label', { for: 'my-name' }, 'Name'), name), h('div', null, h('p', { class: 'as-label' }, 'Email'), h('p', null, me.email ?? 'None')), !me.is_test && h('button', null, 'Save name')),
          h('div', null, h('p', { class: 'as-label' }, 'Delivery place'), place),
          !me.is_test && env.tiles && (me.location ?? env.city) && button(me.location ? 'Change the place' : 'Save a place', () => askPlace({
            tiles: env.tiles, city: env.city, maxKm: env.maxKm, start: me.location ?? env.city, title: 'Where do you live?', action: 'Save this place',
            onPick: async (home) => { me.location = (await api('PATCH', '/api/me', { home })).location; showPlace(); env.onPlace({ ...home, label: 'your saved address' }); },
          })),
          me.is_test && h('p', { class: 'soft' }, 'This is the shared test account, so its details cannot be changed.'),
          button('Log out', env.signOut))));
    } catch (err) { if (!gone) root.replaceChildren(h('p', { class: 'notice', role: 'alert' }, err.message), button('Try again', load)); }
  }
  void load();
  return () => { gone = true; };
}
