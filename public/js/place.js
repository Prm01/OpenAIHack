import { metres } from './map.js';
import { placePicker } from './streets.js';
import { button, h } from './ui.js';

export const here = () => new Promise((done, fail) => {
  navigator.geolocation.getCurrentPosition((p) => done({ lat: p.coords.latitude, lng: p.coords.longitude }),
    () => fail(new Error('We could not read your location. Allow it in the browser settings and try again.')), { timeout: 15_000 });
});

/** Asks for a place on a map. `onPick` gets the point under the pin. */
export function askPlace({ tiles, city, maxKm, start, title, action, onPick }) {
  const map = placePicker(tiles, start);
  const said = h('p', { class: 'notice', role: 'status', hidden: true });
  const box = h('dialog', { class: 'place', 'aria-label': title, onclose: () => box.remove() },
    h('div', { class: 'head' }, h('h2', null, title), h('button', { type: 'button', onclick: () => box.close() }, 'Close')),
    h('p', { class: 'soft' }, 'Move the map until the pin is at your door.'), map.el, said,
    h('div', { class: 'actions' }, button('Use my location', async () => {
      const p = await here();
      const far = city && metres(city, p) / 1000 > maxKm;
      said.hidden = !far;
      said.textContent = 'No restaurant delivers to where you are now. Choose a place in the city to try it.';
      if (!far) map.look(p);
    }), button(action, async () => { await onPick({ ...map.point }); box.close(); }, { kind: 'main' })));
  document.body.append(box);
  box.showModal();
  map.look(start);
}
