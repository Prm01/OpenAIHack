// What the contest brief asks for, item by item, and where to see each one work. Used by the page for judges.
export const REQUIREMENTS = [
  { id: 'M1', name: 'Accounts, roles, clear errors', points: 10, asked: 'Login for customer, restaurant, rider and admin. Every input is checked. One error format.',
    how: 'Signed tokens carry the role. The role is checked before the input, and the owner of each order after it. Errors follow RFC 9457.', links: [['/docs', 'Open the API docs']] },
  { id: 'M2', name: 'Order steps and safe retries', points: 15, asked: 'Placed, accepted, ready, picked up, delivered or cancelled, with only valid moves. The same create request twice is one order.',
    how: 'One table of allowed moves decides, in the same transaction that writes the history. A unique key per customer catches repeats.' },
  { id: 'M3', name: 'Rider positions', points: 10, asked: 'Riders send where they are all the time. After 60 silent seconds they get no new orders.',
    how: 'Redis keeps only the newest position. PostgreSQL is never touched, so many riders do not slow orders down.', links: [['#/live', 'See riders move']] },
  { id: 'M4', name: 'Giving orders to riders', points: 20, asked: 'Nearest free rider, 30 seconds to accept, then the next one. Never two riders for one order. Never above capacity.',
    how: 'The database holds one open offer per order and locks the rider row while it counts. That holds with several servers too.', links: [['#/live', 'Click an order to see why its rider was chosen']] },
  { id: 'M5', name: 'Live tracking with arrival time', points: 15, asked: 'The customer sees the rider move, and the time left changes with it.',
    how: 'One open connection per order sends each move. After a lost connection the page reconnects and gets the full state first.', links: [['#/', 'Order food and follow it']] },
  { id: 'M6', name: 'Payment messages', points: 10, asked: 'Signed webhook, handled once. The kitchen can accept only after the payment.',
    how: 'The signature covers the time and the raw text. The event id is unique in the database, and money is booked in a ledger that always adds up to zero.' },
  { id: 'M7', name: 'AI support and reasons for delays', points: 10, asked: 'Answers about an order come from real data through tool calls, never made up. Ops see why an order is late.',
    how: '', ops: true },
  { id: 'G1', name: 'Tests for the races', asked: 'Integration tests for many requests at the same moment.',
    how: 'They run against a real PostgreSQL and Redis. Many accepts at once, accept against timeout, and retries in parallel.', code: 'npm test' },
  { id: 'G2', name: 'Simulator', asked: '200 orders and 100 moving riders.',
    how: 'It goes further: 300 orders in 2 minutes. The test on top of this page is the same program.', code: 'npm run simulate -- --contest --url <this site>' },
  { id: 'Bonus', name: 'Two orders on one trip, busy hours, limits', points: 30, asked: 'Any bonus feature that works live. All three are here.',
    how: 'Two orders share a trip when the way is nearly the same. More orders than riders raises the bonus. Too many requests get a clear "wait".', links: [['#/live', 'Start a dinner rush']] },
];
export const supportHow = (model) => (model
  ? `Claude (${model}) reads the order through two tools. Code compares each fact in its answer with the data before the customer sees it.`
  : 'Claude reads the order through two tools, and code checks each fact. This server has no Claude key now, so fixed sentences answer from the same tools.');

export const ANSWERS = [
  ['How is an order never given to two riders?', 'The database decides. It allows one open offer per order and refuses any rider above their limit, even when many requests arrive together.', '12 orders want 1 rider with 2 places: 2 get an offer, 10 go to the next rider.'],
  ['What if a rider accepts too late?', 'They get a clear "too late" and the order is already on its way to the next rider. An accept and a timeout at the same moment cannot both win.', 'Offer at 12:00:00, accept at 12:00:31: refused.'],
  ['How does it handle all those positions?', 'A position goes into fast memory and never touches the main database. Only the newest one is kept.', '3,000 riders, one position every 5 seconds: 600 writes a second.'],
];
export const SIDES = [
  ['customer', 'Customer', 'pizza', 'Order from Your Test Kitchen and follow the rider.'], ['restaurant', 'Kitchen', 'kitchen', 'Accept the order and cook it.'],
  ['rider', 'Rider', 'rider', 'Get an offer with 30 seconds to answer. The driving is simulated.'], ['admin', 'Ops', 'live', 'See every order, why each rider was chosen, and why an order is late.'],
];
export const EXTRAS = [
  ['Every choice explained', 'Who was near, who was full, and why this rider was asked.'], ['A city that never stops', 'Kitchens and riders at work, with buttons to break things.'],
  ['Every order is a real order', 'Sign up, order and follow the food on a street map.'], ['Checked twice', 'After the big test a second program counts again in the database.'],
];
