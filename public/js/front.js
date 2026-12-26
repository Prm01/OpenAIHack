import { h } from './ui.js';

const img = (file, w, ht, alt = '') => h('img', { src: `/img/${file}.webp`, alt, width: w, height: ht, loading: 'lazy' });
const JOURNEY = [
  ['You order', 'pizza', 'A bad connection sent it twice? It is still one order.'],
  ['You pay', 'biryani', 'The kitchen starts only when the payment has arrived.'],
  ['They cook', 'kitchen', 'You see when the food is made and when it is ready.'],
  ['A rider takes it', 'rider', 'The nearest free rider is asked first, so food stays hot.'],
  ['It arrives', 'door', 'Follow the rider on the map, with the time left.'],
];

const footer = (config) => h('footer', { class: 'foot' }, h('div', { class: 'inner' },
  h('p', { class: 'foot-note' }, config.sample_city ? 'You order for real here: your account, your order and each step are kept by the server. The restaurants and riders are samples who work by themselves, faster than real life. Payments are a test, so no money moves and no food is sent.' : 'Tomato Live delivers food in one city.'),
  h('nav', { 'aria-label': 'More' }, [config.demo && ['#/judges', 'For judges'], config.demo && ['#/live', 'Live city'], ['/docs', 'API docs'], ['#/partner', 'Partner log in']].filter(Boolean)
    .map(([href, text]) => h('a', { href }, text)))));

/** One real order, recorded from this website. It loads only when somebody presses play. */
export const film = () => h('figure', { class: 'film' },
  h('video', { controls: true, playsinline: true, preload: 'none', poster: '/video/tour.webp', width: 1920, height: 1080, 'aria-label': 'Video with spoken explanation, about two minutes: one order from basket to door, then the tests under pressure' },
    h('source', { src: '/video/tour.mp4', type: 'video/mp4' })),
  h('figcaption', null, 'Recorded on this website. Waiting times are cut, and the big test is shown faster. The voice is the maker’s own, generated from a recording.'));

const ROLES = [
  ['Customers', 'door', 'Choose dishes, pay, and follow the rider on a map. If an order is late, they can ask why.', '#/sign-up', 'Sign up'],
  ['Restaurants', 'kitchen', 'See each paid order, accept it, cook it, and say when it is ready.', '#/partner', 'Partner log in'],
  ['Riders', 'rider', 'Go online, get an offer with 30 seconds to answer, collect the food and bring it.', '#/partner', 'Partner log in'],
  ['Operations team', 'live', 'Watch every order and rider, see why an order is late, and make accounts for partners.', '#/partner', 'Partner log in'],
];

/** What this is, how an order moves, and who does what. On the front page and on its own page. */
const explain = (title) => [
  h('section', { class: 'inner what' }, h('div', { class: 'stack' }, title,
    h('p', { class: 'what-text' }, 'Tomato Live is a food delivery website for one city. You order from a restaurant, the restaurant cooks, and a rider brings the food to you. The website connects the three and finds the nearest free rider by itself.')), film()),
  h('section', { class: 'inner' }, h('h2', { class: 'big-title' }, 'From order to door'),
    h('ol', { class: 'journey' }, JOURNEY.map(([name, file, text]) => h('li', null, img(file, 480, 360), h('h3', null, name), h('p', { class: 'soft' }, text))))),
  h('section', { class: 'inner' }, h('h2', { class: 'big-title' }, 'Who uses it, and what they do'),
    h('ul', { class: 'roles' }, ROLES.map(([name, file, text, href, action]) => h('li', null, img(file, 480, 360), h('div', null, h('h3', null, name), h('p', { class: 'soft' }, text), h('a', { href }, action)))))),
];

/** The front page around the list of restaurants. A signed-in customer gets the list at once, without the welcome. */
export const frame = (config, guest) => (finder, list) => [
  guest ? h('section', { class: 'hero' }, h('div', { class: 'hero-text' }, h('h1', null, 'Hot food, followed to your door.'),
    h('p', { class: 'lead' }, 'Order from restaurants in your city, pay online, and watch your rider come to you.'), finder))
    : h('div', { class: 'inner stack' }, h('p', { class: 'soft' }, 'Choose a restaurant, fill your basket and pay. Then follow your rider on the map.'), finder),
  h('div', { class: 'inner' }, list),
  guest && explain(h('h2', { class: 'big-title' }, 'What is Tomato Live?')),
  guest && config.demo && h('section', { class: 'inner' }, h('h2', { class: 'big-title' }, 'See how it works inside'),
    h('div', { class: 'tiles' },
      h('a', { class: 'tile wide-tile', href: '#/live' }, h('picture', null, h('source', { srcset: '/img/live-dark.webp', media: '(prefers-color-scheme: dark)' }), img('live', 1200, 800, 'The live city map with kitchens, riders and routes')), h('span', null, h('b', null, 'Live city'), h('span', null, 'A simulation of 5 kitchens and 8 riders on a map. Watch how riders are chosen, and try to break it.'))),
      h('a', { class: 'tile tint', href: '#/judges' }, h('span', { class: 'tile-number num', 'aria-hidden': 'true' }, '300'), h('span', null, h('b', null, 'orders in 2 minutes'), h('span', null, 'For judges: each point of the contest brief, with a button that proves it.'))),
      h('a', { class: 'tile', href: '#/demo' }, img('momos', 480, 480), h('span', null, h('b', null, 'All sides at once'), h('span', null, 'Be the customer, the kitchen and the rider, side by side.'))))),
  footer(config),
].flat().filter(Boolean);

/** The page behind "How it works". */
export function mountHow(root, config) {
  root.replaceChildren(...explain(h('h1', { class: 'big-title' }, 'What is Tomato Live?')),
    h('section', { class: 'inner' }, h('h2', { class: 'big-title' }, 'What is real, and what is a sample'),
      h('dl', { class: 'truth' },
        h('div', null, h('dt', null, 'Real'), h('dd', null, 'Your account, your order, each status, the choice of the rider and the arrival time. The server keeps and works out all of it.')),
        config.demo && h('div', null, h('dt', null, 'Sample'), h('dd', null, 'The restaurants and riders are played by the server, faster than real life. The payment is a test, so no money moves and no food is sent.')),
        h('div', null, h('dt', null, 'Why it exists'), h('dd', null, 'One person built it for a backend engineering contest. The task was the hard part of a delivery app: giving each order to one right rider, and showing it live.')))),
    footer(config));
  return () => {};
}
