'use strict';
/* Серверный прайс-лист. Должен совпадать с ценами в Game/index.html —
   это проверяет test/accounts.test.js. */
const VEHICLES = { st1: 3000, st2: 9000, bl2: 12000, w01: 0, w02: 6000, bel: 16000, g2: 4000, kf1: 8000, g4: 11000, kmax: 10000, f3pm: 13000, f3p: 9000, m4p: 12000 };
const PARTS = {
  motor: { m1: 600, m2: 1200, m3: 2200, m4: 3500, m5: 5000, m6: 7000, m7: 9500, m8: 13000, m9: 18000, m10: 26000 },
  batt: { b1: 800, b2: 2000, b3: 4500, b4: 8000, b5: 15000 },
  ctrl: { c1: 700, c2: 1800, c3: 3800, c4: 6500, c5: 11000 },
  star: { s1: 400, s2: 400, s3: 500, s4: 700, s5: 3000 },
  tire: { t1: 500, t2: 900, t3: 1200, t4: 2500, t5: 5500 }
};
const GEAR = {
  h: { street: 0, cross: 0, blue: 250, road: 400, retro: 600, neon: 900, gold: 1500, city: 200, skate: 300, velo: 350, hard: 250, pink: 400 },
  s: { street: 0, red: 0, blue: 300, green: 300, black: 500, white: 500, neon: 900, gold: 1500 },
  t: { none: 0, white: 150, black: 150, red: 150, blue: 150, yellow: 200, green: 200 },
  b: { none: 0, street: 0, jeans: 200, black: 200, khaki: 200, red: 250, white: 250 },
  f: { none: 0, street: 0, white: 200, black: 200, red: 250, neon: 350, gold: 600 }
};
const TASKS = { time: 300, dist: 400, tricks: 350, long: 400 };
module.exports = {
  VEHICLES, PARTS, GEAR, TASKS,
  BG_COUNT: 7, BG_PRICE: 500, FLIP_PRICE: 300,
  SELLABLE: new Set(['st1', 'st2', 'bl2', 'w02', 'bel', 'g2', 'kf1', 'g4', 'kmax', 'f3pm', 'f3p', 'm4p']),
  MAPS: ['skate', 'city', 'forest', 'desert', 'snow'],
  TIMES: ['auto', 'day', 'sunset', 'night', 'dawn']
};
