import { h } from './ui.js';

// A photo is used only when the name says it is that dish. Showing the wrong food would mislead people.
const DISHES = [
  [/pizza|margherita/i, 'pizza', 'Pizza'], [/biryani/i, 'biryani', 'Biryani'], [/dosa/i, 'dosa', 'Dosa'],
  [/tikka/i, 'tikka', 'Tikka'], [/burger/i, 'burger', 'Burgers'],
  [/butter chicken/i, 'butterchicken', 'Butter chicken'], [/noodles|chow ?mein/i, 'noodles', 'Noodles'], [/momo/i, 'momos', 'Momos'],
  [/roll/i, 'roll', 'Rolls'], [/chole|bhature/i, 'chole', 'Chole bhature'], [/salad/i, 'salad', 'Salads'], [/idli/i, 'idli', 'Idli'],
  [/pasta|penne/i, 'pasta', 'Pasta'],
  // Sweets and drinks come last, so a cover shows the main dishes first.
  [/gulab|jamun/i, 'jamun', 'Gulab jamun'], [/brownie/i, 'brownie', 'Brownies'], [/cold coffee/i, 'coffee', 'Cold coffee'], [/lassi/i, 'lassi', 'Lassi'],
];
export const dishFile = (name) => DISHES.find(([re]) => re.test(name))?.[1];

/** The kinds of food these restaurants sell, main dishes first. Only kinds we have a photo of. */
export function kinds(restaurants) {
  return DISHES.map(([, file, label]) => ({ file, label, count: restaurants.filter((r) => (r.dishes ?? []).some((d) => dishFile(d) === file)).length }))
    .filter((k) => k.count > 0);
}

/** A square photo of the dish, or a tile with its first letter when we have none. The name is always next to it. */
export function dishPhoto(name, size = 88) {
  const file = dishFile(name);
  const props = { class: 'dish', style: { width: `${size}px`, height: `${size}px`, fontSize: `${size / 2.4}px` } };
  return file ? h('img', { ...props, src: `/img/${file}.webp`, alt: '', width: size, height: size, decoding: 'sync' })
    : h('span', { ...props, 'aria-hidden': 'true' }, name.trim().charAt(0).toUpperCase());
}

/** Up to three different dishes side by side, as the cover of a restaurant. */
export function cover(names) {
  const files = DISHES.map(([, file]) => file).filter((file) => names.some((n) => dishFile(n) === file)).slice(0, 3);
  return files.length > 0 && h('span', { class: 'cover', 'aria-hidden': 'true' }, files.map((f) => h('img', { src: `/img/${f}.webp`, alt: '', width: 480, height: 480 })));
}

export const scene = (file, alt = '') => h('img', { class: 'scene', src: `/img/${file}.webp`, alt, width: 1200, height: 800, decoding: 'sync' });
