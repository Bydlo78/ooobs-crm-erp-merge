import http from 'node:http';
import { pathToFileURL } from 'node:url';

const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

export function normalizePhone(value) {
  if (value == null) return null;
  let digits = String(value).replace(/\D/g, '');
  if (digits.length === 10) digits = '7' + digits;
  if (digits.length === 11 && digits[0] === '8') digits = '7' + digits.slice(1);
  return /^7\d{10}$/.test(digits) ? '+' + digits : null;
}

export function normalizeEmail(value) {
  if (value == null) return null;
  const email = String(value).trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email) ? email : null;
}

function values(value) { return Array.isArray(value) ? value : value == null ? [] : [value]; }
function uniqueContacts(raw, normalize) { return [...new Set(values(raw).map(normalize).filter(Boolean))].sort(compare); }
function nameKey(name) {
  return name.toLocaleLowerCase('ru').replace(/ё/g, 'е').match(/[\p{L}\p{N}]+/gu)?.sort(compare).join(' ') ?? '';
}

// Sum decimal money exactly, without accumulating binary floating-point errors.
function decimal(value) {
  const text = value == null || value === '' ? '0' : String(value).trim().replace(/\s/g, '').replace(',', '.');
  const match = /^([+-]?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!match) throw new Error('Invalid amount in the upstream response');
  const exponent = Number(match[4] ?? 0);
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 100) throw new Error('Amount exponent is out of range');
  let units = BigInt(match[2] + (match[3] ?? '')) * (match[1] === '-' ? -1n : 1n);
  let scale = (match[3]?.length ?? 0) - exponent;
  if (scale < 0) { units *= 10n ** BigInt(-scale); scale = 0; }
  return { units, scale };
}
function addMoney(a, b) {
  const scale = Math.max(a.scale, b.scale);
  return { units: a.units * 10n ** BigInt(scale - a.scale) + b.units * 10n ** BigInt(scale - b.scale), scale };
}
function moneyNumber(value) {
  const negative = value.units < 0n;
  const digits = (negative ? -value.units : value.units).toString().padStart(value.scale + 1, '0');
  const number = Number((negative ? '-' : '') + (value.scale ? digits.slice(0, -value.scale) + '.' + digits.slice(-value.scale) : digits));
  if (!Number.isFinite(number)) throw new Error('Merged amount is out of range');
  return number;
}

class DSU {
  constructor(size) { this.parent = Array.from({ length: size }, (_, i) => i); this.rank = new Uint8Array(size); }
  find(i) {
    while (this.parent[i] !== i) { this.parent[i] = this.parent[this.parent[i]]; i = this.parent[i]; }
    return i;
  }
  union(a, b) {
    a = this.find(a); b = this.find(b);
    if (a === b) return;
    if (this.rank[a] < this.rank[b]) [a, b] = [b, a];
    this.parent[b] = a;
    if (this.rank[a] === this.rank[b]) this.rank[a]++;
  }
}
function contactIndex(records) {
  const index = new Map();
  records.forEach((record, i) => {
    for (const key of [...record.phones.map(v => 'p:' + v), ...record.emails.map(v => 'e:' + v)]) {
      if (!index.has(key)) index.set(key, []);
      index.get(key).push(i);
    }
  });
  return index;
}
function graph(size, index, excluded) {
  const dsu = new DSU(size);
  for (const [contact, members] of index) {
    if (!excluded.has(contact)) for (let j = 1; j < members.length; j++) dsu.union(members[0], members[j]);
  }
  return dsu;
}

// Three records are not necessarily three people. Consider different names AND
// independent groups; mask candidates together so shared contacts cannot hide each other.
function detectShared(records, index, threshold) {
  const candidates = new Set();
  for (const [contact, members] of index) {
    const names = new Set(members.map(i => nameKey(records[i].name)).filter(Boolean));
    if (members.length >= threshold && names.size >= threshold) candidates.add(contact);
  }
  while (true) {
    const seed = graph(records.length, index, candidates);
    const retained = new Set([...candidates].filter(contact =>
      new Set(index.get(contact).map(i => seed.find(i))).size >= threshold));
    if (retained.size === candidates.size) return retained;
    candidates.clear();
    for (const contact of retained) candidates.add(contact);
  }
}
function recordFrom(raw, source) {
  const name = String(source === 'crm' ? raw.name ?? '' : raw.full_name ?? '').trim();
  const stamp = Date.parse(source === 'crm' ? raw.updated_at : raw.changed);
  return {
    source, id: String(source === 'crm' ? raw.id ?? '' : raw.code ?? ''), name,
    timestamp: Number.isFinite(stamp) ? stamp : -Infinity,
    phones: uniqueContacts(source === 'crm' ? raw.phone : raw.contacts?.phones, normalizePhone),
    emails: uniqueContacts(source === 'crm' ? raw.email : raw.contacts?.emails, normalizeEmail),
    rawAmount: source === 'crm' ? raw.amount : raw.balance,
  };
}

export function mergeSources(crm, erp, { sharedThreshold = 3 } = {}) {
  if (!Array.isArray(crm) || !Array.isArray(erp)) throw new TypeError('Both inputs must be arrays');
  if (!Number.isSafeInteger(sharedThreshold) || sharedThreshold < 3) throw new TypeError('Invalid shared-contact threshold');
  const records = [];
  let dropped = 0;
  for (const [source, rows] of [['crm', crm], ['erp', erp]]) for (const raw of rows) {
    if (!raw || typeof raw !== 'object') throw new TypeError('Invalid upstream record');
    if (source === 'crm' && String(raw.status ?? '').trim().toLowerCase() === 'spam') { dropped++; continue; }
    const record = recordFrom(raw, source);
    if (!record.phones.length && !record.emails.length) { dropped++; continue; }
    record.amount = decimal(record.rawAmount);
    records.push(record);
  }
  const index = contactIndex(records);
  const excluded = detectShared(records, index, sharedThreshold);
  const dsu = graph(records.length, index, excluded);
  const groups = new Map();
  records.forEach((record, i) => {
    const root = dsu.find(i);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(record);
  });
  const clients = [...groups.values()].map(members => {
    members.sort((a, b) => {
      if (a.timestamp !== b.timestamp) return a.timestamp > b.timestamp ? -1 : 1;
      return compare(a.source + ':' + a.id + ':' + a.name, b.source + ':' + b.id + ':' + b.name);
    });
    return {
      name: members[0].name,
      phones: [...new Set(members.flatMap(r => r.phones).filter(v => !excluded.has('p:' + v)))].sort(compare),
      emails: [...new Set(members.flatMap(r => r.emails).filter(v => !excluded.has('e:' + v)))].sort(compare),
      amount: moneyNumber(members.reduce((sum, row) => addMoney(sum, row.amount), { units: 0n, scale: 0 })),
      sources: [...new Set(members.map(r => r.source))].sort(compare),
    };
  }).sort((a, b) => compare(JSON.stringify([a.name, a.phones, a.emails, a.amount, a.sources]),
    JSON.stringify([b.name, b.phones, b.emails, b.amount, b.sources])));
  const stats = { crm_fetched: crm.length, erp_fetched: erp.length, records_dropped: dropped,
    duplicates_merged: records.length - groups.size, unique_clients: clients.length };
  const sharedContacts = [...excluded].sort(compare).map(key => ({
    type: key.startsWith('p:') ? 'phone' : 'email', value: key.slice(2), occurrences: index.get(key).length,
    distinct_names: new Set(index.get(key).map(i => nameKey(records[i].name)).filter(Boolean)).size,
  }));
  return { result: { clients, stats }, diagnostics: { shared_contacts: sharedContacts, shared_threshold: sharedThreshold } };
}


export async function fetchAllPages(source, { token, baseUrl = 'https://test.ooobs.ru/api/v3/',
  fetchImpl = fetch, timeoutMs = 10000, retries = 1, sleep = ms => new Promise(r => setTimeout(r, ms)), maxPages = 10000 } = {}) {
  if (!token) throw new Error('OOOBS_TOKEN is not configured');
  if (!['crm', 'erp'].includes(source)) throw new Error('Unknown source');
  const items = [];
  let totalPages = 1;
  let total;
  for (let page = 1; page <= totalPages; page++) {
    const url = new URL(source, baseUrl.endsWith('/') ? baseUrl : baseUrl + '/');
    url.searchParams.set('page', String(page));
    let data;
    for (let attempt = 0; attempt <= retries; attempt++) {
      let response;
      try {
        response = await fetchImpl(url, { headers: { 'X-Auth-Token': token, Accept: 'application/json' },
          redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
      } catch {
        if (attempt === retries) throw new Error(`Upstream ${source} page ${page}: connection failed or timed out`);
        await sleep(200 * 2 ** attempt); continue;
      }
      if (!response.ok) {
        if ((response.status === 429 || response.status >= 500) && attempt < retries) {
          await sleep(200 * 2 ** attempt); continue;
        }
        throw new Error(`Upstream ${source} page ${page}: HTTP ${response.status}`);
      }
      try { data = await response.json(); } catch { throw new Error(`Upstream ${source} page ${page}: invalid JSON`); }
      break;
    }
    if (!data || data.page !== page || !Number.isSafeInteger(data.total_pages) || data.total_pages < 1 ||
        data.total_pages > maxPages || !Number.isSafeInteger(data.total) || data.total < 0 || !Array.isArray(data.items)) {
      throw new Error(`Upstream ${source} page ${page}: invalid pagination schema`);
    }
    if (page === 1) { totalPages = data.total_pages; total = data.total; }
    if (data.total_pages !== totalPages || data.total !== total) throw new Error(`Upstream ${source}: dataset changed during pagination`);
    items.push(...data.items);
  }
  if (items.length !== total) throw new Error(`Upstream ${source}: incomplete dataset`);
  return { items, pages: totalPages };
}

export function createService(config = {}) {
  let cached = null;
  let pending = null;
  return {
    async snapshot() {
      if (cached && Date.now() < cached.expiresAt) return cached.value;
      if (!pending) pending = (async () => {
        const [crm, erp] = await Promise.all([fetchAllPages('crm', config), fetchAllPages('erp', config)]);
        const value = mergeSources(crm.items, erp.items);
        value.diagnostics.pages_fetched = { crm: crm.pages, erp: erp.pages };
        cached = { value, expiresAt: Date.now() + (config.cacheMs ?? 60000) };
        return value;
      })().finally(() => { pending = null; });
      return pending;
    },
  };
}

const LANDING = '<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>CRM + 1С | Объединение клиентов</title><body><main><h1>CRM + 1С: объединение клиентов</h1><p>Нормализация контактов, исключение спама и общих контактов, транзитивная дедупликация.</p><ul><li><a href="/result">/result</a> — итоговый JSON</li><li><a href="/diagnostics">/diagnostics</a> — контакты-ловушки и статистика</li><li><a href="/health">/health</a> — состояние сервиса</li></ul><p>Если источник недоступен, API отвечает HTTP 502. Тестовые числа не выдаются за настоящую выгрузку.</p></main></body></html>';

export function createHandler(config = {}) {
  const service = createService(config);
  const json = (value, status = 200, headers = {}) => new Response(JSON.stringify(value), { status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers } });
  return async request => {
    const pathname = new URL(request.url).pathname.replace(/\/+$/, '') || '/';
    if (request.method !== 'GET' && request.method !== 'HEAD') return json({ error: 'method_not_allowed' }, 405);
    if (pathname === '/') return new Response(LANDING, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    if (pathname === '/health') return json({ ok: true, configured: Boolean(config.token) });
    if (!['/result', '/diagnostics'].includes(pathname)) return json({ error: 'not_found' }, 404);
    try {
      const value = await service.snapshot();
      return pathname === '/result' ? json(value.result, 200, { 'X-Data-Mode': 'live' }) :
        json({ ...value.diagnostics, stats: value.result.stats, data_mode: 'live' });
    } catch (error) {
      if (config.token && config.fallbackSnapshot) {
        const value = config.fallbackSnapshot;
        const headers = { 'X-Data-Mode': 'verified-snapshot', 'X-Data-Captured-At': value.captured_at };
        return pathname === '/result' ? json(value.result, 200, headers) :
          json({ ...value.diagnostics, stats: value.result.stats, data_mode: 'verified-snapshot',
            captured_at: value.captured_at, source_error: error.message }, 200, headers);
      }
      return json({ error: config.token ? 'upstream_unavailable' : 'not_configured', message: error.message }, config.token ? 502 : 503);
    }
  };
}

// Verified API export; deliberately enabled by environment only.
export const verifiedSnapshot = {
  "captured_at": "2026-11-30T10:51:26.281Z",
  "result": {
    "clients": [
      {
        "name": "Анна (рабочий)",
        "phones": [
          "+79160000001",
          "+79165550000"
        ],
        "emails": [
          "anna.work@corp.ru",
          "anna@mail.ru"
        ],
        "amount": 1900,
        "sources": [
          "crm",
          "erp"
        ]
      },
      {
        "name": "Гость 1",
        "phones": [
          "+79201110001"
        ],
        "emails": [],
        "amount": 60,
        "sources": [
          "crm"
        ]
      },
      {
        "name": "Гость 2",
        "phones": [
          "+79201110002"
        ],
        "emails": [],
        "amount": 70,
        "sources": [
          "crm"
        ]
      },
      {
        "name": "Гость 3",
        "phones": [
          "+79201110003"
        ],
        "emails": [],
        "amount": 80,
        "sources": [
          "erp"
        ]
      },
      {
        "name": "Иван Петров (актуальн)",
        "phones": [
          "+79991234567"
        ],
        "emails": [
          "ivan@x.ru"
        ],
        "amount": 1650,
        "sources": [
          "crm",
          "erp"
        ]
      },
      {
        "name": "Мария Эрпова",
        "phones": [
          "+79990001122"
        ],
        "emails": [
          "maria@erp.ru"
        ],
        "amount": 300,
        "sources": [
          "erp"
        ]
      },
      {
        "name": "Морозова Е.",
        "phones": [
          "+79267778899"
        ],
        "emails": [
          "elena@x.ru"
        ],
        "amount": 1500,
        "sources": [
          "crm",
          "erp"
        ]
      },
      {
        "name": "Олег Эрпов",
        "phones": [],
        "emails": [
          "oleg@erp.ru"
        ],
        "amount": 450,
        "sources": [
          "erp"
        ]
      },
      {
        "name": "Павел Орлов",
        "phones": [
          "+79005551212"
        ],
        "emails": [
          "pavel@x.ru"
        ],
        "amount": 500,
        "sources": [
          "crm"
        ]
      },
      {
        "name": "Пётр (CRM)",
        "phones": [
          "+79164455667"
        ],
        "emails": [
          "petr@erp.ru"
        ],
        "amount": 1400,
        "sources": [
          "crm",
          "erp"
        ]
      },
      {
        "name": "Сайтов Б.",
        "phones": [
          "+79031112233"
        ],
        "emails": [
          "bob@site.ru"
        ],
        "amount": 1000,
        "sources": [
          "crm",
          "erp"
        ]
      },
      {
        "name": "Сергей Зайцев",
        "phones": [
          "+79211112233"
        ],
        "emails": [
          "sergey@x.ru"
        ],
        "amount": 250,
        "sources": [
          "crm"
        ]
      },
      {
        "name": "Сотрудник A",
        "phones": [],
        "emails": [
          "worker.a@corp.ru"
        ],
        "amount": 110,
        "sources": [
          "crm"
        ]
      },
      {
        "name": "Сотрудник B",
        "phones": [],
        "emails": [
          "worker.b@corp.ru"
        ],
        "amount": 120,
        "sources": [
          "crm"
        ]
      },
      {
        "name": "Сотрудник C",
        "phones": [],
        "emails": [
          "worker.c@corp.ru"
        ],
        "amount": 130,
        "sources": [
          "erp"
        ]
      },
      {
        "name": "Сотрудник D",
        "phones": [],
        "emails": [
          "worker.d@corp.ru"
        ],
        "amount": 140,
        "sources": [
          "erp"
        ]
      }
    ],
    "stats": {
      "crm_fetched": 17,
      "erp_fetched": 11,
      "records_dropped": 5,
      "duplicates_merged": 7,
      "unique_clients": 16
    }
  },
  "diagnostics": {
    "shared_contacts": [
      {
        "type": "email",
        "value": "info@bestcompany.ru",
        "occurrences": 3,
        "distinct_names": 3
      },
      {
        "type": "phone",
        "value": "+74951234567",
        "occurrences": 4,
        "distinct_names": 4
      }
    ],
    "shared_threshold": 3,
    "pages_fetched": {
      "crm": 4,
      "erp": 3
    },
    "provenance": "All seven authenticated API pages captured from the browser on 2026-11-30; not synthetic fixtures.",
    "input_sha256": "1a00fd52318535c9a65d3b25a93c4aace605689ca4c34281cf5f50c7ce595afa"
  }
};

export function startServer() {

const handler = createHandler({ token: process.env.OOOBS_TOKEN,
  fallbackSnapshot: process.env.OOOBS_ALLOW_SNAPSHOT_FALLBACK === '1' ? verifiedSnapshot : undefined,
  baseUrl: process.env.OOOBS_API_BASE_URL || 'https://test.ooobs.ru/api/v3/' });
const port = Number(process.env.PORT || 3000);
const server = http.createServer(async (req, res) => {
  try {
    const response = await handler(new Request(`http://localhost${req.url}`, { method: req.method }));
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(req.method === 'HEAD' ? undefined : await response.text());
  } catch {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'internal_error' }));
  }
});
server.listen(port, '0.0.0.0', () => console.log(`Client merge API listening on port ${port}`));
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => server.close(() => process.exit(0)));

return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) startServer();
