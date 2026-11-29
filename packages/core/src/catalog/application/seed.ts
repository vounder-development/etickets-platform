import type { EventDetails, Offer } from '../domain/event.ts';

const offer = (offerId: string, name: string, accessType: Offer['accessType'], lei: number, capacity: number,
  maxQuantity = 8, description = ''): Offer => ({
  offerId, name, accessType, unitPriceMinor: lei * 100, capacity, maxQuantity, description, version: 1
});

type SeedEvent = Pick<EventDetails, 'slug' | 'name' | 'type' | 'city' | 'venue' | 'startAt' | 'endAt' | 'genres' | 'image' | 'offers' | 'description'> &
  Partial<Pick<EventDetails, 'saleState' | 'saleOpensAt' | 'lineup' | 'schedule' | 'access' | 'policy'>>;

function event(seed: SeedEvent): EventDetails {
  return {
    eventId: seed.slug, tenantId: 'eps-demo', saleId: `${seed.slug}-sale`, saleState: 'OPEN',
    timeZone: 'Europe/Bucharest', lineup: [], schedule: [], access: [],
    policy: { assignmentRequired: false, onlineCheckInRequired: false }, ...seed
  };
}

const tidelineSchedule = [
  [['Lumen Arc','Valul','23:30'],['Ivo Sternau','Dunele','01:00'],['Nopți Albe','Cortul Nisip','02:00'],['Mareea','Valul','21:30'],['Pulsar Sud','Dunele','23:00'],['Kai Radu b2b Mina','Cortul Nisip','00:00'],['Zefir Club','Valul','19:45'],['Ana Corb','Dunele','21:00'],['Sal Ferro','Cortul Nisip','22:00']],
  [['Orfeu Hall','Valul','23:30'],['Hexa Lume','Dunele','01:00'],['Bassul Mării','Cortul Nisip','02:00'],['Sora Mare','Valul','21:30'],['Dor Electric','Dunele','23:00'],['Nicu Strop','Cortul Nisip','00:00'],['Vânt de Est','Valul','19:45'],['Tara Velin','Dunele','21:00'],['Linia 9','Cortul Nisip','22:00']],
  [['Corala Neon','Valul','23:30'],['Mira Sava','Valul','21:30'],['Ceață Caldă','Dunele','01:00'],['Rada K','Dunele','23:00'],['Ilinca Moor','Cortul Nisip','00:00'],['Sudic','Cortul Nisip','02:00'],['Amurg','Valul','19:45'],['Golfulețe','Dunele','21:00'],['Plancton','Cortul Nisip','22:00']],
  [['Lumen Arc · închidere','Valul','22:00'],['Răsărit Club','Dunele','23:30'],['Ultimul Tren','Cortul Nisip','01:00'],['Sirene','Valul','20:00'],['Petra Os','Dunele','21:30'],['Mov','Cortul Nisip','23:00'],['Valuri Mici','Valul','18:30'],['Faleza','Dunele','19:30'],['Briza','Cortul Nisip','21:00']]
].flatMap((day, index) => day.map(([artist, stage, hour]) => ({
  artist, stage,
  startsAt: new Date(`2027-07-${String(index + (hour < '08:00' ? 10 : 9)).padStart(2, '0')}T${hour}:00+03:00`).toISOString()
})));

export const demoEvents = [
  event({
    slug: 'tideline', name: 'Tideline 2027', type: 'FESTIVAL', city: 'Constanța', venue: 'Plaja Vadu',
    startAt: '2027-07-09T13:00:00Z', endAt: '2027-07-13T00:00:00Z', genres: ['el', 'pop'],
    image: '/assets/534108905e6ff1d62609e347b3504948.webp', description: 'Electronic și pop pe plajă, 4 zile, 3 scene.',
    lineup: tidelineSchedule.map(({ artist }) => artist), schedule: tidelineSchedule,
    access: ['Porțile se deschid la 16:00.'], policy: { assignmentRequired: true, onlineCheckInRequired: true },
    offers: [
      offer('ga', 'Abonament General', 'STANDARD', 329, 300, 8, 'Toate zilele, toate cele 3 scene.'),
      offer('gc', 'Golden Circle', 'GOLDEN', 449, 40, 8, 'Zonă în fața Scenei Valul, bar separat, intrare rapidă.'),
      offer('vip', 'VIP Lounge', 'VIP', 790, 2, 4, 'Terasă cu vedere, toalete dedicate, parcare.'),
      offer('day', 'O zi · vineri', 'DAY', 159, 150, 8, 'Doar vineri, de la 16:00 la închidere.')
    ]
  }),
  event({
    slug: 'pulsar-weekend', name: 'Pulsar Weekend', type: 'FESTIVAL', city: 'Rupea', venue: 'Cetatea Rupea',
    startAt: '2027-08-06T14:00:00Z', endAt: '2027-08-09T02:00:00Z', genres: ['el'],
    image: '/assets/db11645716aa6ed00c835f5a78a44fc6.webp', description: 'Techno și house în cetate, trei nopți.',
    offers: [offer('ga', 'Abonament General', 'STANDARD', 289, 200), offer('gc', 'Premium', 'GOLDEN', 559, 3), offer('vip', 'VIP', 'VIP', 920, 10)]
  }),
  event({
    slug: 'bloc-fest', name: 'Bloc Fest', type: 'FESTIVAL', city: 'București', venue: 'Parcul Tineretului',
    startAt: '2027-06-18T13:00:00Z', endAt: '2027-06-20T21:00:00Z', genres: ['hh'],
    image: '/assets/d84a2bc7f69b1f5a88af541a0343770c.webp', description: 'Rap românesc și trap, trei zile în oraș.',
    offers: [offer('ga', 'Abonament General', 'STANDARD', 219, 400), offer('gc', 'Front Stage', 'GOLDEN', 399, 50), offer('vip', 'VIP', 'VIP', 690, 20)]
  }),
  event({
    slug: 'campia-sonora', name: 'Câmpia Sonoră', type: 'FESTIVAL', city: 'Sibiu', venue: 'Sibiu',
    startAt: '2027-06-25T13:00:00Z', endAt: '2027-06-27T21:00:00Z', genres: ['rock'],
    image: '/assets/cdf941d623e932c0d84ff06ae2ffb484.webp', description: 'Rock și indie cu camping la marginea orașului.',
    offers: [offer('ga', 'Abonament General', 'STANDARD', 249, 500), offer('gc', 'Abonament + camping', 'GOLDEN', 349, 80), offer('vip', 'VIP', 'VIP', 590, 30)]
  }),
  event({
    slug: 'neon-delta', name: 'Neon Delta', type: 'FESTIVAL', city: 'Sulina', venue: 'Sulina',
    startAt: '2027-08-21T13:00:00Z', endAt: '2027-08-23T21:00:00Z', genres: ['el'], saleState: 'SCHEDULED', saleOpensAt: '2027-02-01T08:00:00Z',
    image: '/assets/c2694ed7ebedd7ffa33633e6312fe331.webp', description: '', offers: []
  }),
  event({
    slug: 'livada-de-visini', name: 'Livada de vișini', type: 'SHOW', city: 'București', venue: 'Teatrul Odeon',
    startAt: '2026-12-10T17:00:00Z', endAt: '2026-12-10T19:00:00Z', genres: [],
    image: '/assets/491dc3782d106f753a814e6a65bbd5f6.webp', description: '', offers: [offer('ga', 'Acces General', 'STANDARD', 80, 200)]
  }),
  event({
    slug: 'fara-filtru', name: 'Radu Ilie · Fără filtru', type: 'SHOW', city: 'Iași', venue: 'Teatrul Luceafărul',
    startAt: '2026-12-16T18:00:00Z', endAt: '2026-12-16T19:30:00Z', genres: [], saleState: 'SOLD_OUT',
    image: '/assets/75c413d30dbd3f38e16e1feec69424e4.webp', description: '', offers: []
  }),
  event({
    slug: 'lupii-vs-corsarii', name: 'Lupii Cluj – Corsarii Constanța', type: 'SPORT', city: 'Cluj-Napoca', venue: 'BT Arena',
    startAt: '2026-12-18T17:30:00Z', endAt: '2026-12-18T20:00:00Z', genres: [],
    image: '/assets/bb064a010f13705526a97263dc9bcc17.webp', description: '', offers: [offer('ga', 'Acces General', 'STANDARD', 35, 500)]
  }),
  event({
    slug: 'mira-sava', name: 'Mira Sava · Turneul Ecou', type: 'CONCERT', city: 'București', venue: 'Sala Palatului',
    startAt: '2027-03-13T18:00:00Z', endAt: '2027-03-13T20:00:00Z', genres: ['pop'],
    image: '/assets/33ee2b35ab7941cbf9a7af4d3830fd85.webp', description: '', offers: [offer('ga', 'Acces General', 'STANDARD', 120, 15)]
  })
];
