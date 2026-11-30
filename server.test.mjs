import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeSources, normalizePhone, normalizeEmail, createHandler, createService, fetchAllPages } from './server.mjs';


const crm = (id, extra = {}) => ({ id, name: 'Person ' + id, phone: null, email: null,
  amount: 10, updated_at: '2026-01-01T00:00:00Z', status: 'active', ...extra });
const erp = (code, extra = {}) => ({ code, full_name: 'Person ' + code, contacts: { phones: [], emails: [] },
  balance: 20, changed: '2026-01-02T00:00:00Z', ...extra });

test('normalizes Russian mobile and landline numbers', () => {
  for (const value of ['+7 (999) 123-45-67', '8 999 1234567', '9991234567', '79991234567']) {
    assert.equal(normalizePhone(value), '+79991234567');
  }
  assert.equal(normalizePhone('8 (495) 123-45-67'), '+74951234567');
  for (const value of [null, '', '123', '+1 212 555 0123', '+799912345678']) assert.equal(normalizePhone(value), null);
});
test('normalizes email and rejects invalid empty contacts', () => {
  assert.equal(normalizeEmail(' IVAN@EXAMPLE.RU '), 'ivan@example.ru');
  for (const value of [null, '', 'no-email', 'a@@b.ru', 'a b@example.ru']) assert.equal(normalizeEmail(value), null);
});
test('retains phone-only and email-only clients; drops only when both are unusable', () => {
  const { result } = mergeSources([crm(1, { phone: '89991234567' }), crm(2, { email: 'a@x.ru' }), crm(3)], []);
  assert.equal(result.clients.length, 2);
  assert.equal(result.stats.records_dropped, 1);
});
test('drops spam before merging, summing or classifying shared contacts', () => {
  const { result, diagnostics } = mergeSources([crm(1, { email: 'a@x.ru' }),
    crm(2, { email: 'a@x.ru', phone: '89991234567', status: 'spam', amount: 'broken' }),
    crm(3, { status: 'spam' })], []);
  assert.deepEqual(result.stats, { crm_fetched: 3, erp_fetched: 0, records_dropped: 2, duplicates_merged: 0, unique_clients: 1 });
  assert.equal(result.clients[0].amount, 10);
  assert.deepEqual(diagnostics.shared_contacts, []);
});
test('merges transitive cross-source chains and selects the latest record name', () => {
  const { result } = mergeSources([crm(1, { name: 'Older', phone: '89991234567' }),
    crm(2, { phone: '+79991234567', email: ' BRIDGE@X.RU ' })],
  [erp('A', { full_name: 'Latest', contacts: { phones: ['+79997654321'], emails: ['bridge@x.ru'] } }),
    erp('B', { contacts: { phones: ['89997654321'], emails: ['other@x.ru'] }, changed: '2025-01-01' })]);
  assert.equal(result.clients.length, 1);
  assert.deepEqual(result.clients[0], { name: 'Latest', phones: ['+79991234567', '+79997654321'],
    emails: ['bridge@x.ru', 'other@x.ru'], amount: 60, sources: ['crm', 'erp'] });
  assert.equal(result.stats.duplicates_merged, 3);
});
test('sums decimal money exactly, including negatives and exponent notation', () => {
  const { result } = mergeSources([crm(1, { name: 'Same Person', email: 'same@x.ru', amount: 0.1 }),
    crm(2, { name: 'Same Person', email: 'same@x.ru', amount: 0.2 }),
    crm(3, { name: 'Same Person', email: 'same@x.ru', amount: '-0.05' })],
  [erp('A', { full_name: 'Same Person', contacts: { emails: ['same@x.ru'] }, balance: '1e-3' })]);
  assert.equal(result.clients[0].amount, 0.251);
});
test('excludes a shared company telephone instead of merging unrelated people', () => {
  const rows = ['Alice', 'Boris', 'Carol'].flatMap((name, n) => [
    crm(n, { name, phone: '8 495 123-45-67', email: name.toLowerCase() + '@x.ru' }),
    crm(n + 10, { name, email: name.toLowerCase() + '@x.ru' }),
  ]);
  const { result, diagnostics } = mergeSources(rows, []);
  assert.equal(result.clients.length, 3);
  assert.equal(result.stats.duplicates_merged, 3);
  assert.equal(diagnostics.shared_contacts[0].value, '+74951234567');
  assert.ok(result.clients.every(c => c.phones.length === 0 && c.amount === 20));
});
test('simultaneous shared telephone and email cannot conceal each other', () => {
  const rows = ['Alice', 'Boris', 'Carol'].map((name, n) => erp(String(n), { full_name: name,
    contacts: { phones: ['+74951234567', '+7999000000' + n], emails: ['INFO@COMPANY.RU', name.toLowerCase() + '@x.ru'] } }));
  const { result, diagnostics } = mergeSources([], rows);
  assert.equal(result.clients.length, 3);
  assert.deepEqual(diagnostics.shared_contacts.map(c => c.value).sort(), ['+74951234567', 'info@company.ru'].sort());
  assert.ok(result.clients.every(c => c.phones.length === 1 && c.emails.length === 1));
});
test('does not classify three records of the same person as a shared contact', () => {
  const { result, diagnostics } = mergeSources([1, 2, 3, 4].map(id => crm(id,
    { name: id % 2 ? 'Иван Иванов' : 'Иванов Иван', phone: '89991234567' })), []);
  assert.equal(result.clients.length, 1);
  assert.equal(result.clients[0].amount, 40);
  assert.deepEqual(diagnostics.shared_contacts, []);
});
test('does not exclude a frequent contact when other personal contacts establish one person', () => {
  const { result, diagnostics } = mergeSources([
    crm(1, { name: 'Ivan', phone: '89991234567', email: 'a@x.ru' }),
    crm(2, { name: 'Ivan Ivanov', phone: '89991234567', email: 'b@x.ru' }),
    crm(3, { name: 'Ivan I', phone: '89991234567', email: 'c@x.ru' }),
  ], [erp('A', { contacts: { emails: ['a@x.ru', 'b@x.ru', 'c@x.ru'] } })]);
  assert.equal(result.clients.length, 1);
  assert.deepEqual(diagnostics.shared_contacts, []);
});
test('does not merge names alone', () => {
  assert.equal(mergeSources([crm(1, { name: 'Alex', email: 'one@x.ru' }),
    crm(2, { name: 'Alex', email: 'two@x.ru' })], []).result.clients.length, 2);
});
test('is idempotent, order-independent and deterministic on timestamp ties', () => {
  const rows = [crm(2, { email: 'same@x.ru', amount: 2 }), crm(1, { email: 'same@x.ru', amount: 1 })];
  const a = mergeSources(rows, []).result;
  assert.deepEqual(a, mergeSources(rows, []).result);
  assert.deepEqual(a, mergeSources([...rows].reverse(), []).result);
  assert.equal(a.clients[0].name, 'Person 1');
});
test('has only the exact required result and client keys', () => {
  const result = mergeSources([crm(1, { email: 'one@x.ru' })], []).result;
  assert.deepEqual(Object.keys(result).sort(), ['clients', 'stats']);
  assert.deepEqual(Object.keys(result.clients[0]).sort(), ['amount', 'emails', 'name', 'phones', 'sources']);
});
test('empty inputs and full rejection preserve correct statistics', () => {
  assert.deepEqual(mergeSources([], []).result, { clients: [], stats:
    { crm_fetched: 0, erp_fetched: 0, records_dropped: 0, duplicates_merged: 0, unique_clients: 0 } });
  assert.equal(mergeSources([crm(1)], [erp('A')]).result.stats.records_dropped, 2);
});


const page = (number, totalPages, total, items) => Response.json({ page: number, total_pages: totalPages, total, items });
test('loads every page with the token in the header', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ page: Number(url.searchParams.get('page')), token: options.headers['X-Auth-Token'], url: String(url) });
    return page(calls.length, 3, 3, [{ id: calls.length }]);
  };
  assert.deepEqual(await fetchAllPages('crm', { token: 'test-token', fetchImpl }),
    { items: [{ id: 1 }, { id: 2 }, { id: 3 }], pages: 3 });
  assert.ok(calls.every(c => c.token === 'test-token' && !c.url.includes('test-token')));
});
test('rejects partial data and inconsistent pagination', async () => {
  await assert.rejects(fetchAllPages('crm', { token: 'x', fetchImpl: async () => page(1, 1, 2, [{}]) }), /incomplete/);
  await assert.rejects(fetchAllPages('erp', { token: 'x', fetchImpl: async () => page(2, 1, 0, []) }), /pagination/);
});
test('does not retry authentication failures or disclose the token', async () => {
  let calls = 0;
  await assert.rejects(fetchAllPages('crm', { token: 'sensitive-secret', fetchImpl: async () => {
    calls++; return new Response('sensitive-secret', { status: 401 });
  } }), error => /HTTP 401/.test(error.message) && !error.message.includes('sensitive-secret'));
  assert.equal(calls, 1);
});
test('retries transient upstream failures', async () => {
  let calls = 0;
  const result = await fetchAllPages('crm', { token: 'x', sleep: async () => {}, fetchImpl: async () =>
    ++calls === 1 ? new Response('', { status: 503 }) : page(1, 1, 0, []) });
  assert.equal(calls, 2);
  assert.deepEqual(result.items, []);
});
test('coalesces simultaneous refreshes and does not accumulate duplicate results', async () => {
  let calls = 0;
  const service = createService({ token: 'x', fetchImpl: async url => {
    calls++;
    return url.pathname.endsWith('crm') ? page(1, 1, 1,
      [{ id: 1, name: 'A', email: 'a@x.ru', amount: 10, updated_at: '2026-01-01' }]) : page(1, 1, 0, []);
  } });
  const [a, b] = await Promise.all([service.snapshot(), service.snapshot()]);
  assert.deepEqual(a, b);
  assert.deepEqual(a, await service.snapshot());
  assert.equal(calls, 2);
  assert.equal(a.result.stats.unique_clients, 1);
});
test('HTTP endpoint returns exact JSON and exposes diagnostics separately', async () => {
  const handler = createHandler({ token: 'x', fetchImpl: async () => page(1, 1, 0, []) });
  const response = await handler(new Request('https://example.test/result'));
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /application\/json/);
  assert.deepEqual(Object.keys(await response.json()).sort(), ['clients', 'stats']);
  assert.equal((await handler(new Request('https://example.test/diagnostics'))).status, 200);
  assert.equal((await handler(new Request('https://example.test/result', { method: 'POST' }))).status, 405);
});
test('unavailable upstream is an explicit 502, never fabricated empty results', async () => {
  const handler = createHandler({ token: 'private-token', retries: 0,
    fetchImpl: async () => { throw new Error('private-token'); } });
  const response = await handler(new Request('https://example.test/result'));
  assert.equal(response.status, 502);
  const body = await response.text();
  assert.ok(!body.includes('private-token') && !body.includes('clients'));
});
test('missing token prevents source access while health remains available', async () => {
  const handler = createHandler();
  assert.equal((await handler(new Request('https://example.test/result'))).status, 503);
  assert.deepEqual(await (await handler(new Request('https://example.test/health'))).json(), { ok: true, configured: false });
});
test('explicit verified fallback preserves exact result schema and identifies stale data in headers', async () => {
  const result = { clients: [{ name: 'Verified', phones: [], emails: ['v@x.ru'], amount: 12, sources: ['crm'] }],
    stats: { crm_fetched: 1, erp_fetched: 0, records_dropped: 0, duplicates_merged: 0, unique_clients: 1 } };
  const handler = createHandler({ token: 'x', retries: 0,
    fallbackSnapshot: { captured_at: '2026-11-30T10:00:00.000Z', result, diagnostics: {} },
    fetchImpl: async () => { throw new Error('offline'); } });
  const response = await handler(new Request('https://example.test/result'));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-data-mode'), 'verified-snapshot');
  assert.deepEqual(await response.json(), result);
  const diagnostic = await (await handler(new Request('https://example.test/diagnostics'))).json();
  assert.equal(diagnostic.data_mode, 'verified-snapshot');
  assert.match(diagnostic.source_error, /connection/);
});
