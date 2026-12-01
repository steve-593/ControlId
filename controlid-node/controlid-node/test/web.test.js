import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startMockDevice } from './mock-device.js';
import { createApp } from '../server/app.js';
import { hexToCardValue, describeHex, cardInputToValue } from '../src/index.js';

let dev, app, base, dataDir, deviceId;

async function call(method, url, body) {
  const resp = await fetch(base + url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: resp.status, body: await resp.json() };
}

before(async () => {
  dev = await startMockDevice();
  dataDir = await mkdtemp(path.join(tmpdir(), 'cid-web-'));
  app = await createApp({ dataDir });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${app.server.address().port}`;
});

after(async () => {
  await app.devices.logoutAll();
  await new Promise((r) => app.server.close(r));
  await dev.close();
  await rm(dataDir, { recursive: true, force: true });
});

test('conversão de hex', () => {
  assert.equal(hexToCardValue('7BB26E', 'w26'), 123 * 2 ** 32 + 45678);
  assert.equal(hexToCardValue('0x007BB26E', 'w34'), 123 * 2 ** 32 + 45678);
  assert.equal(hexToCardValue('7B:B2:6E', 'raw'), 0x7bb26e);
  assert.equal(hexToCardValue('01020304', 'raw_rev'), 0x04030201);
  assert.equal(hexToCardValue('FFFFFFFFFFFFFFFF', 'raw'), 18446744073709551615n);
  assert.throws(() => hexToCardValue('1FFFFFF', 'w26'), RangeError);
  assert.throws(() => hexToCardValue('XYZ'), TypeError);
  assert.equal(describeHex('7BB26E').formats.w26.wiegand, '123,45678');
});

test('Wiegand é digitado como área,código em decimal, não como hex', () => {
  const W = 123 * 2 ** 32 + 45678;
  assert.deepEqual(cardInputToValue('123,45678', 'w26'), { number: '123,45678', value: W });
  assert.deepEqual(cardInputToValue(' 123 . 45678 ', 'w26'), { number: '123,45678', value: W });
  assert.equal(cardInputToValue('1234,45678', 'w34').value, 1234 * 2 ** 32 + 45678);
  assert.throws(() => cardInputToValue('7BB26E', 'w26'), /área,código/);
  assert.throws(() => cardInputToValue('256,1', 'w26'), /Área 256/);
  assert.throws(() => cardInputToValue('1,65536', 'w34'), /65535/);
  assert.deepEqual(cardInputToValue('0x7b b2 6e', 'raw'), { number: '7BB26E', value: 0x7bb26e });
});

test('cadastro de equipamento, login e logout', async () => {
  const created = await call('POST', '/api/devices', { name: 'Portaria', host: dev.host, login: 'admin', password: 'admin' });
  assert.equal(created.status, 200);
  assert.equal(created.body.hasPassword, true);
  assert.equal('password' in created.body, false);
  deviceId = created.body.id;

  const login = await call('POST', `/api/devices/${deviceId}/login`);
  assert.equal(login.body.loggedIn, true);
  assert.equal(login.body.sessionValid, true);
  assert.equal(dev.sessions.size, 1);

  const logout = await call('POST', `/api/devices/${deviceId}/logout`);
  assert.equal(logout.body.loggedIn, false);
  assert.equal(dev.sessions.size, 0);
});

test('senha errada vira 401 com mensagem', async () => {
  const d = await call('POST', '/api/devices', { name: 'Errado', host: dev.host, password: 'x' });
  const r = await call('POST', `/api/devices/${d.body.id}/login`);
  assert.equal(r.status, 401);
  assert.match(r.body.error, /Login recusado/);
  await call('DELETE', `/api/devices/${d.body.id}`);
});

test('cadastro local valida hex e impede cartão repetido', async () => {
  const bad = await call('POST', '/api/people', { registration: '1', name: 'X', cards: [{ hex: 'ZZ', format: 'raw' }] });
  assert.equal(bad.status, 400);

  const ok = await call('POST', '/api/people', {
    registration: '1001', name: 'Maria', pin: '4321',
    cards: [{ number: '123,45678', format: 'w26' }], uhfTags: ['e2 00 00 17 22 11 01 44 18 90 ab cd'],
  });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body.cards[0], { number: '123,45678', format: 'w26', value: String(123 * 2 ** 32 + 45678) });
  assert.equal(ok.body.uhfTags[0], 'E2000017221101441890ABCD');

  const hexInWiegand = await call('POST', '/api/people', { registration: '1003', name: 'Y', cards: [{ number: '7BB26E', format: 'w26' }] });
  assert.equal(hexInWiegand.status, 400);
  assert.match(hexInWiegand.body.error, /Wiegand 26/);

  // mesmo cartão em Wiegand 34 (o campo antigo `hex` continua aceito)
  const dup = await call('POST', '/api/people', { registration: '1002', name: 'João', cards: [{ hex: '123,45678', format: 'w34' }] });
  assert.equal(dup.status, 409);
  assert.match(dup.body.error, /Maria/);
});

test('sincroniza, remove credencial retirada do cadastro e informa dono de cartão duplicado', async () => {
  let r = await call('POST', '/api/sync', { registrations: ['1001'], deviceIds: [deviceId] });
  assert.equal(r.status, 200);
  assert.equal(r.body.results[0].ok, true);
  assert.equal(dev.db.users.length, 1);
  assert.equal(dev.db.cards.length, 1);
  assert.equal(dev.db.uhf_tags.length, 1);
  assert.equal(dev.db.pins.length, 1);

  // troca o cartão e tira a tag UHF: a sincronização deixa o equipamento igual
  await call('PUT', '/api/people/1001', { registration: '1001', name: 'Maria S.', pin: '4321', cards: [{ number: 'ABCDEF', format: 'raw' }] });
  r = await call('POST', '/api/sync', { registrations: ['1001'], deviceIds: [deviceId] });
  assert.equal(r.body.results[0].ok, true);
  assert.deepEqual(dev.db.cards.map((c) => c.value), [0xabcdef]);
  assert.equal(dev.db.uhf_tags.length, 0);
  assert.equal(dev.db.users[0].name, 'Maria S.');

  // cartão já pertence a outra pessoa no equipamento
  dev.db.users.push({ id: 99, registration: '777', name: 'Dono Antigo' });
  dev.db.cards.push({ id: 99, value: 0x111111, user_id: 99 });
  await call('POST', '/api/people', { registration: '1002', name: 'João', cards: [{ number: '111111', format: 'raw' }] });
  r = await call('POST', '/api/sync', { registrations: ['1002'], deviceIds: [deviceId] });
  const res = r.body.results[0];
  assert.equal(res.ok, false);
  assert.equal(res.report.duplicates[0].owner.name, 'Dono Antigo');

  const people = (await call('GET', '/api/people')).body;
  assert.equal(people.find((p) => p.registration === '1002').syncs[deviceId].ok, false);
});

test('consulta usuários e dono de cartão no equipamento', async () => {
  const list = await call('GET', `/api/devices/${deviceId}/users?search=dono`);
  assert.equal(list.body.users.length, 1);
  assert.equal(list.body.users[0].cards[0].hex, '111111');

  const owner = await call('GET', `/api/devices/${deviceId}/card-owner?number=111111&format=raw`);
  assert.equal(owner.body.owner.registration, '777');
});

test('importa do equipamento e remove dos equipamentos', async () => {
  const imp = await call('POST', `/api/devices/${deviceId}/import`);
  assert.equal(imp.body.created, 1); // 777
  const people = (await call('GET', '/api/people')).body;
  assert.equal(people.find((p) => p.registration === '777').cards[0].number, '111111');

  const r = await call('POST', '/api/unsync', { registrations: ['1001'], deviceIds: [deviceId] });
  assert.equal(r.body.results[0].removed, true);
  assert.equal(dev.db.users.some((u) => u.registration === '1001'), false);
  assert.equal(dev.db.cards.some((c) => c.value === 0xabcdef), false);
});

test('rotas desconhecidas e equipamento inexistente', async () => {
  assert.equal((await call('GET', '/api/nada')).status, 404);
  assert.equal((await call('POST', '/api/devices/xyz/login')).status, 404);
  assert.equal((await call('POST', '/api/sync', { registrations: [], deviceIds: [] })).status, 400);
});
