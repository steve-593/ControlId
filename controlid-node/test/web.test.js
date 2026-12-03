import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { startMockDevice } from './mock-device.js';
import { createApp } from '../server/app.js';
import { credentialText } from '../server/people.js';
import { ControlIdClient, describeOwner, isForeignKeyError, hexToCardValue, describeHex, cardInputToValue, explainError, ControlIdError, ControlIdConnectionError, FaceEnrollError } from '../src/index.js';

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
  app = await createApp({ dataDir, eventsHost: '127.0.0.1' });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${app.server.address().port}`;
});

after(async () => {
  app.events.closeAll();
  await app.receiver.close();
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
  assert.match(r.body.error, /recusou o login: usuário ou senha incorretos/);
  assert.equal(r.body.known, true);
  assert.match(r.body.detail, /login\.fcgi · HTTP 401/);
  assert.match(r.body.detail, /Invalid login or password/);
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

test('horários padrão existem e são protegidos', async () => {
  const list = (await call('GET', '/api/schedules')).body;
  const def = list.find((s) => s.id === '24h');
  assert.equal(def.name, '24 horas');
  assert.equal(def.builtin, true);
  assert.equal(def.spans.length, 1);
  assert.ok(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'hol1', 'hol2', 'hol3'].every((k) => def.spans[0][k]));
  const none = list.find((s) => s.id === 'sem-acesso');
  assert.equal(none.name, 'Sem acesso');
  assert.deepEqual(none.spans, []);

  assert.equal((await call('DELETE', '/api/schedules/24h')).status, 400);
  assert.equal((await call('PUT', '/api/schedules/sem-acesso', { name: 'x', spans: [] })).status, 400);
});

test('cria horário, sincroniza e troca o horário do usuário', async () => {
  const bad = await call('POST', '/api/schedules', { name: 'Ruim', spans: [{ start: '18:00', end: '08:00', mon: true }] });
  assert.equal(bad.status, 400);
  assert.equal((await call('POST', '/api/schedules', { name: '24 HORAS', spans: [{ start: '00:00', end: '01:00', mon: true }] })).status, 409);

  const created = await call('POST', '/api/schedules', {
    name: 'Comercial',
    spans: [{ start: '08:00', end: '18:00', mon: true, tue: true, wed: true, thu: true, fri: true }],
  });
  assert.equal(created.status, 200);
  const comercialId = created.body.id;

  // horário sozinho
  const s = await call('POST', '/api/schedules/sync', { scheduleIds: [comercialId], deviceIds: [deviceId] });
  assert.equal(s.body.results[0].ok, true);
  const tz = dev.db.time_zones.find((z) => z.name === 'Comercial');
  const span = dev.db.time_spans.find((x) => x.time_zone_id === tz.id);
  assert.deepEqual([span.start, span.end, span.mon, span.sat, span.hol1], [8 * 3600, 18 * 3600 + 59, 1, 0, 0]);
  const rule = dev.db.access_rules.find((r) => r.name === 'Comercial');
  assert.equal(rule.type, 1);
  assert.ok(dev.db.access_rule_time_zones.some((l) => l.access_rule_id === rule.id && l.time_zone_id === tz.id));
  assert.ok(dev.db.portal_access_rules.some((l) => l.access_rule_id === rule.id && l.portal_id === 1));

  // sincronizar de novo não duplica nada
  await call('POST', '/api/schedules/sync', { scheduleIds: [comercialId], deviceIds: [deviceId] });
  assert.equal(dev.db.time_zones.filter((z) => z.name === 'Comercial').length, 1);
  assert.equal(dev.db.time_spans.filter((x) => x.time_zone_id === tz.id).length, 1);

  // usuário sem horário informado recebe o padrão 24 horas
  const p = await call('POST', '/api/people', { registration: '2001', name: 'Ana' });
  assert.equal(p.body.scheduleId, '24h');

  // regra criada por outro sistema não pode ser removida pela sincronização
  dev.db.access_rules.push({ id: 500, name: 'Regra manual', type: 1, priority: 0 });

  await call('PUT', '/api/people/2001', { registration: '2001', name: 'Ana', scheduleId: comercialId });
  let r = await call('POST', '/api/sync', { registrations: ['2001'], deviceIds: [deviceId] });
  assert.equal(r.body.results[0].ok, true);
  assert.equal(r.body.results[0].report.schedule.status, 'ok');
  const user = dev.db.users.find((u) => u.registration === '2001');
  dev.db.user_access_rules.push({ user_id: user.id, access_rule_id: 500 });
  const rulesOf = () => dev.db.user_access_rules.filter((l) => l.user_id === user.id).map((l) => l.access_rule_id).sort();
  assert.deepEqual(rulesOf(), [rule.id, 500].sort());

  // troca para "Sem acesso": sai Comercial, entra Sem acesso (sem intervalos), regra manual fica
  await call('PUT', '/api/people/2001', { registration: '2001', name: 'Ana', scheduleId: 'sem-acesso' });
  r = await call('POST', '/api/sync', { registrations: ['2001'], deviceIds: [deviceId] });
  assert.equal(r.body.results[0].ok, true);
  const noneRule = dev.db.access_rules.find((x) => x.name === 'Sem acesso');
  const noneTz = dev.db.time_zones.find((z) => z.name === 'Sem acesso');
  assert.equal(dev.db.time_spans.filter((x) => x.time_zone_id === noneTz.id).length, 0);
  assert.deepEqual(rulesOf(), [noneRule.id, 500].sort());

  // horário em uso não pode ser excluído; depois de liberado, pode
  await call('PUT', '/api/people/2001', { registration: '2001', name: 'Ana', scheduleId: comercialId });
  assert.equal((await call('DELETE', `/api/schedules/${comercialId}`)).status, 409);
  await call('PUT', '/api/people/2001', { registration: '2001', name: 'Ana', scheduleId: '24h' });
  assert.equal((await call('DELETE', `/api/schedules/${comercialId}`)).status, 200);

  assert.equal((await call('PUT', '/api/people/2001', { registration: '2001', name: 'Ana', scheduleId: 'nao-existe' })).status, 400);

  const onDevice = (await call('GET', `/api/devices/${deviceId}/schedules`)).body;
  assert.equal(onDevice.find((z) => z.name === 'Comercial').spans[0].end, '18:00');

  // consulta com regras, usuários e comparação com o cadastro
  dev.db.time_zones.push({ id: 900, name: 'Criado no equipamento' });
  const consult = (await call('GET', `/api/devices/${deviceId}/schedules/consult`)).body;
  const tz24 = consult.schedules.find((z) => z.name === '24 horas');
  assert.equal(tz24.local.status, 'igual');
  assert.equal(tz24.rules[0].name, '24 horas');
  assert.ok(tz24.users >= 1);
  assert.equal(consult.schedules.find((z) => z.name === 'Comercial').local, null); // excluído do cadastro
  assert.equal(consult.schedules.find((z) => z.name === 'Criado no equipamento').local, null);
  assert.deepEqual(consult.missing, []);

  const tz24Id = dev.db.time_zones.find((z) => z.name === '24 horas').id;
  const span24 = dev.db.time_spans.find((x) => x.time_zone_id === tz24Id);
  span24.end = 3600;
  const changed = (await call('GET', `/api/devices/${deviceId}/schedules/consult`)).body;
  assert.equal(changed.schedules.find((z) => z.name === '24 horas').local.status, 'diferente');
  span24.end = 86399;

  // importar horários que estão só no equipamento
  dev.db.time_spans.push(
    { id: 9001, time_zone_id: 900, start: 28800, end: 43199, mon: 1, tue: 1, wed: 0, thu: 0, fri: 0, sat: 0, sun: 0, hol1: 0, hol2: 0, hol3: 0 },
    { id: 9002, time_zone_id: 900, start: 50000, end: 60000, mon: 0, tue: 0, wed: 0, thu: 0, fri: 0, sat: 0, sun: 0, hol1: 0, hol2: 0, hol3: 0 },
  );
  assert.equal((await call('POST', `/api/devices/${deviceId}/schedules/import`, { zoneIds: ['99999'] })).status, 404);
  const imp = (await call('POST', `/api/devices/${deviceId}/schedules/import`, { zoneIds: ['900'] })).body;
  assert.equal(imp.imported.length, 1);
  assert.equal(imp.imported[0].dropped, 1); // intervalo sem dia
  const local = (await call('GET', '/api/schedules')).body.find((s) => s.name === 'Criado no equipamento');
  assert.deepEqual(local.spans.map((s) => [s.start, s.end, s.mon, s.wed]), [['08:00', '11:59', true, false]]);
  assert.equal(local.syncs[deviceId].ok, true);
  const after = (await call('GET', `/api/devices/${deviceId}/schedules/consult`)).body;
  assert.equal(after.schedules.find((z) => z.name === 'Criado no equipamento').local.status, 'igual');

  // pedido explícito de um horário já cadastrado: não importa
  const tz24Again = (await call('POST', `/api/devices/${deviceId}/schedules/import`, { zoneIds: [String(tz24Id)] })).body;
  assert.equal(tz24Again.imported.length, 0);
  assert.match(tz24Again.skipped[0].error, /Já existe no cadastro/);

  // "todos": só os que estão só no equipamento (Comercial foi excluído do cadastro)
  const all = (await call('POST', `/api/devices/${deviceId}/schedules/import`, {})).body;
  assert.deepEqual(all.imported.map((i) => i.name), ['Comercial']);
  assert.deepEqual(all.skipped, []);

  for (const name of ['Criado no equipamento', 'Comercial']) {
    const s = (await call('GET', '/api/schedules')).body.find((x) => x.name === name);
    assert.equal((await call('DELETE', `/api/schedules/${s.id}`)).status, 200);
  }
  dev.db.time_zones = dev.db.time_zones.filter((z) => z.id !== 900);
  dev.db.time_spans = dev.db.time_spans.filter((x) => x.time_zone_id !== 900);
});

test('consulta as informações do sistema do equipamento', async () => {
  const r = await call('GET', `/api/devices/${deviceId}/system`);
  assert.equal(r.status, 200);
  assert.equal(r.body.info.version, '9.9.9');
  assert.equal(r.body.info.serial, 'XX0000/000000');
  assert.equal(String(r.body.info.device_id), '123456789');
  assert.equal(r.body.info.network.mac, '00:00:5E:00:53:01');
  assert.equal(r.body.counts.portals, 1);
  assert.equal(typeof r.body.counts.users, 'number');
  assert.ok(r.body.serverTime);
  assert.equal((await call('GET', '/api/devices/xyz/system')).status, 404);
});

test('eventos: consulta e configura o servidor do monitor', async () => {
  const cfg = (await call('GET', '/api/config')).body;
  assert.ok(cfg.monitorEvents.some((e) => e.name === 'dao'));

  const before = await call('GET', `/api/devices/${deviceId}/monitor`);
  assert.equal(before.status, 200);
  assert.equal(before.body.monitor.hostname, '');
  assert.equal(before.body.url, null);

  // URL inteira no campo do servidor: porta e caminho saem dela
  const r = await call('POST', '/api/monitor', { deviceIds: [deviceId], hostname: 'http://servidor.exemplo:8000/api/notifications/', requestTimeout: '5000', enablePhotoUpload: '1' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.values, { hostname: 'servidor.exemplo', port: '8000', path: 'api/notifications', request_timeout: '5000', enable_photo_upload: '1' });
  assert.equal(r.body.results[0].ok, true);
  assert.equal(r.body.results[0].url, 'http://servidor.exemplo:8000/api/notifications');
  assert.deepEqual(r.body.results[0].mismatch, []);
  assert.equal(dev.config.monitor.port, '8000'); // gravado como string
  assert.equal(dev.config.monitor.alive_interval, '30000'); // campo em branco não é enviado

  // campos separados; porta padrão 80 e caminho padrão
  const r2 = await call('POST', '/api/monitor', { deviceIds: [deviceId], hostname: '192.0.2.20' });
  assert.deepEqual(r2.body.values, { hostname: '192.0.2.20', port: '80', path: 'api/notifications' });

  // https gera aviso
  const r3 = await call('POST', '/api/monitor', { deviceIds: [deviceId], hostname: 'https://servidor.exemplo/eventos' });
  assert.deepEqual(r3.body.values, { hostname: 'servidor.exemplo', port: '443', path: 'eventos' });
  assert.equal(r3.body.warnings.length, 1);

  // validações
  assert.equal((await call('POST', '/api/monitor', { deviceIds: [deviceId], hostname: '' })).status, 400);
  assert.equal((await call('POST', '/api/monitor', { deviceIds: [deviceId], hostname: 'srv', port: '70000' })).status, 400);
  assert.equal((await call('POST', '/api/monitor', { deviceIds: [deviceId], hostname: 'srv', requestTimeout: 'abc' })).status, 400);
  assert.equal((await call('POST', '/api/monitor', { deviceIds: [], hostname: 'srv' })).status, 400);
  assert.equal((await call('POST', '/api/monitor', { deviceIds: ['xyz'], hostname: 'srv' })).status, 404);

  // firmware que não conhece um parâmetro opcional: leitura cai para os básicos, gravação mostra o erro
  dev.state.unknownConfig.add('alive_interval');
  const old = await call('GET', `/api/devices/${deviceId}/monitor`);
  assert.equal(old.status, 200);
  assert.equal(old.body.monitor.hostname, 'servidor.exemplo');
  assert.ok(!('alive_interval' in old.body.monitor));
  const fail = await call('POST', '/api/monitor', { deviceIds: [deviceId], hostname: 'srv', aliveInterval: '10000' });
  assert.equal(fail.body.results[0].ok, false);
  assert.match(fail.body.results[0].detail ?? fail.body.results[0].error, /alive_interval/);
  dev.state.unknownConfig.clear();

  // desativar apaga o hostname
  const off = await call('POST', '/api/monitor', { deviceIds: [deviceId], disable: true });
  assert.deepEqual(off.body.values, { hostname: '' });
  assert.equal(off.body.results[0].url, null);
  assert.equal(dev.config.monitor.hostname, '');
});

test('logs ao vivo: o receptor só aceita a rota de logs e exibe o que chegou', async (t) => {
  // nada escuta até alguém escolher a porta na tela
  let st = (await call('GET', '/api/events/listener')).body;
  assert.deepEqual([st.port, st.listening], [null, false]);

  // validações da porta
  assert.equal((await call('PUT', '/api/events/listener', { port: 'abc' })).status, 400);
  assert.equal((await call('PUT', '/api/events/listener', { port: '70000' })).status, 400);
  const own = await call('PUT', '/api/events/listener', { port: String(new URL(base).port) });
  assert.equal(own.status, 400);
  assert.match(own.body.error, /própria interface/);
  const busyPort = await call('PUT', '/api/events/listener', { port: dev.host.split(':')[1] }); // porta já usada
  assert.equal(busyPort.status, 409);
  assert.match(busyPort.body.error, /já está em uso/);

  const freePort = await new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  st = (await call('PUT', '/api/events/listener', { port: String(freePort) })).body;
  assert.deepEqual([st.port, st.listening, st.listeningPort, st.path], [freePort, true, freePort, 'api/notifications']);
  const saved = JSON.parse(await readFile(path.join(dataDir, 'settings.json'), 'utf8'));
  assert.equal(saved.eventsPort, freePort); // fica salva para a próxima vez
  const recv = `http://127.0.0.1:${freePort}`;
  await call('DELETE', '/api/events');

  // a tela conecta na transmissão antes do log chegar
  const ac = new AbortController();
  t.after(() => ac.abort());
  const stream = await fetch(`${base}/api/events/stream`, { signal: ac.signal });
  assert.equal(stream.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  const reader = stream.body.getReader();

  const log = { object_changes: [{ object: 'access_logs', type: 'inserted', values: { id: '519', event: '7', user_id: '4242' } }], device_id: 123456789 };
  const ok = await fetch(`${recv}/api/notifications/dao`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(log) });
  assert.equal(ok.status, 200);

  // guardado como chegou, sem processamento
  const { events } = (await call('GET', '/api/events')).body;
  assert.equal(events.length, 1);
  assert.equal(events[0].event, 'dao');
  assert.equal(events[0].source, '127.0.0.1');
  assert.deepEqual(events[0].body, log);

  let text = '';
  while (!text.includes('"event":"dao"')) text += new TextDecoder().decode((await reader.read()).value);

  // o receptor não responde nenhuma outra rota, nem a interface
  assert.equal((await fetch(`${recv}/`)).status, 404);
  assert.equal((await fetch(`${recv}/api/devices`)).status, 404);
  assert.equal((await fetch(`${recv}/api/notifications/dao`)).status, 404); // GET
  assert.equal((await fetch(`${recv}/api/events`, { method: 'POST' })).status, 404);
  assert.equal((await fetch(`${recv}/api/notifications/../devices`, { method: 'POST' })).status, 404);
  // e a interface não recebe logs
  assert.equal((await fetch(`${base}/api/notifications/dao`, { method: 'POST', body: '{}' })).status, 404);

  // JSON inválido e corpo grande demais são recusados
  assert.equal((await fetch(`${recv}/api/notifications/dao`, { method: 'POST', body: '{x' })).status, 400);
  assert.equal((await fetch(`${recv}/api/notifications/dao`, { method: 'POST', body: JSON.stringify({ a: 'x'.repeat(1100000) }) })).status, 413);
  assert.equal((await call('GET', '/api/events')).body.events.length, 1);

  assert.equal((await call('DELETE', '/api/events')).status, 200);
  assert.equal((await call('GET', '/api/events')).body.events.length, 0);

  // parar: a porta fecha e a escolha é apagada
  st = (await call('PUT', '/api/events/listener', { port: '' })).body;
  assert.deepEqual([st.port, st.listening], [null, false]);
  await assert.rejects(fetch(`${recv}/api/notifications/dao`, { method: 'POST', body: '{}' }));
});

test('rotas desconhecidas e equipamento inexistente', async () => {
  assert.equal((await call('GET', '/api/nada')).status, 404);
  assert.equal((await call('POST', '/api/devices/xyz/login')).status, 404);
  assert.equal((await call('POST', '/api/sync', { registrations: [], deviceIds: [] })).status, 400);
});

test('tratativa de erros: mensagem nossa quando conhecida, erro do módulo quando não', async () => {
  const dev = (endpoint, status, body, message) => new ControlIdError(message, { status, body, endpoint });

  // conhecidos: mensagem de tratativa + resposta original no detalhe
  const unique = explainError(dev('create_objects.fcgi', 400, { error: 'UNIQUE constraint failed: users.registration' }, 'UNIQUE constraint failed: users.registration'));
  assert.equal(unique.known, true);
  assert.match(unique.message, /outro usuário com esta matrícula/);
  assert.match(unique.detail, /create_objects\.fcgi · HTTP 400/);
  assert.match(unique.detail, /UNIQUE constraint failed: users\.registration/);

  const fkText = 'constraint failed: foreign key constraint failed';
  const fk = explainError(dev('create_objects.fcgi', 400, { error: fkText }, fkText));
  assert.equal(fk.known, true);
  assert.match(fk.message, /ressincroniza os horários e o usuário e tenta de novo/);
  assert.match(fk.detail, /constraint failed: foreign key constraint failed/);
  assert.equal(isForeignKeyError(dev('create_objects.fcgi', 400, { error: fkText }, fkText)), true);
  assert.equal(isForeignKeyError(dev('create_objects.fcgi', 400, { error: 'UNIQUE constraint failed: x' }, 'UNIQUE constraint failed: x')), false);

  const missing = explainError(dev('x.fcgi', 404, 'not found', 'not found'));
  assert.match(missing.message, /não tem a função x\.fcgi/);

  const refused = explainError(new ControlIdConnectionError('Sem comunicação com http://10.0.0.9 (login.fcgi): ECONNREFUSED'));
  assert.equal(refused.known, true);
  assert.match(refused.message, /recusou a conexão/);
  assert.match(refused.detail, /ECONNREFUSED/);

  const timeout = explainError(new ControlIdConnectionError('Sem comunicação com http://10.0.0.9 (login.fcgi): timeout após 15000 ms'));
  assert.match(timeout.message, /não respondeu a tempo/);

  const face = explainError(new FaceEnrollError([{ code: 2, message: 'Face not detected' }], { endpoint: 'user_set_image.fcgi' }));
  assert.equal(face.known, true);
  assert.match(face.message, /Nenhum rosto foi encontrado/);
  assert.match(face.detail, /Face not detected/);

  // sem tratativa: a mensagem traz o erro do módulo
  const odd = explainError(dev('load_objects.fcgi', 500, { error: 'Segmentation fault in module X' }, 'Segmentation fault in module X'));
  assert.equal(odd.known, false);
  assert.match(odd.message, /sem tratativa específica/);
  assert.match(odd.message, /Segmentation fault in module X/);
  assert.match(odd.detail, /load_objects\.fcgi · HTTP 500/);

  const oddFace = explainError(new FaceEnrollError([{ code: 99, message: 'Algo novo' }], {}));
  assert.equal(oddFace.known, false);
  assert.match(oddFace.message, /Algo novo/);

  const internal = explainError(new Error('boom'));
  assert.equal(internal.known, false);
  assert.match(internal.message, /Erro interno do sistema: boom/);
});

test('equipamento fora do ar: tratativa na API e na sincronização', async () => {
  // porta livre: ninguém escutando, conexão recusada
  const free = net.createServer();
  await new Promise((r) => free.listen(0, '127.0.0.1', r));
  const port = free.address().port;
  await new Promise((r) => free.close(r));

  const d = (await call('POST', '/api/devices', { name: 'Desligado', host: `127.0.0.1:${port}` })).body;
  const r = await call('POST', `/api/devices/${d.id}/login`);
  assert.equal(r.status, 502);
  assert.equal(r.body.known, true);
  assert.match(r.body.error, /recusou a conexão/);
  assert.match(r.body.detail, /ECONNREFUSED/);

  await call('POST', '/api/people', { registration: '7001', name: 'Erro Teste' });
  const sync = (await call('POST', '/api/sync', { registrations: ['7001'], deviceIds: [d.id] })).body.results[0];
  assert.equal(sync.ok, false);
  assert.match(sync.error, /recusou a conexão/);
  assert.match(sync.detail, /ECONNREFUSED/);
  const person = (await call('GET', '/api/people')).body.find((p) => p.registration === '7001');
  assert.match(person.syncs[d.id].detail, /ECONNREFUSED/);

  await call('DELETE', '/api/people/7001');
  await call('DELETE', `/api/devices/${d.id}`);
});

test('dono do cartão sem matrícula no equipamento (cadastrado por outro sistema)', async () => {
  const client = new ControlIdClient({ host: dev.host, login: 'admin', password: 'admin' });
  const [userId] = await client.createObjects('users', [{ name: 'Outro Sistema', registration: '' }]);
  await client.createObjects('cards', [{ value: 0x1234abcd, user_id: userId }]);
  await client.logout();

  const owner = await call('GET', `/api/devices/${deviceId}/card-owner?number=1234ABCD&format=raw`);
  assert.equal(owner.body.owner.name, 'Outro Sistema');
  assert.equal(owner.body.owner.registration, null);
  assert.equal(describeOwner(owner.body.owner), `Outro Sistema (sem matrícula no equipamento, ID ${userId} no equipamento)`);
  assert.equal(describeOwner({ name: 'Maria', registration: '42', userId: 7 }), 'Maria (matrícula 42, ID 7 no equipamento)');

  await call('POST', '/api/people', { registration: '7002', name: 'Quer o cartão', cards: [{ number: '1234ABCD', format: 'raw' }] });
  const r = (await call('POST', '/api/sync', { registrations: ['7002'], deviceIds: [deviceId] })).body.results[0];
  const dup = r.report.duplicates[0];
  assert.equal(dup.owner.registration, null);
  assert.equal(String(dup.owner.userId), String(userId));
  const person = (await call('GET', '/api/people')).body.find((p) => p.registration === '7002');
  assert.match(person.syncs[deviceId].error, /Outro Sistema \(sem matrícula no equipamento, ID \d+ no equipamento\)/);
  await call('DELETE', '/api/people/7002');
});

test('resultado mostra o cartão como foi cadastrado e o número gravado no equipamento', async () => {
  const W = String(201 * 2 ** 32 + 4321);
  await call('POST', '/api/people', { registration: '7003', name: 'Cartões', cards: [{ number: '201,4321', format: 'w26' }, { number: '1A2B3C', format: 'raw' }] });
  let r = (await call('POST', '/api/sync', { registrations: ['7003'], deviceIds: [deviceId] })).body.results[0];
  const [w26, hex] = r.report.credentials;
  assert.equal(w26.display, '201,4321 (Wiegand 26)');
  assert.equal(String(w26.value), W);
  assert.equal(hex.display, '1A2B3C (Hex)');
  assert.equal(credentialText(w26), `Cartão 201,4321 (Wiegand 26) – ${W}`);

  // cartão retirado do cadastro: formato desconhecido, mostra as leituras possíveis
  await call('PUT', '/api/people/7003', { registration: '7003', name: 'Cartões', cards: [{ number: '201,4321', format: 'w26' }] });
  r = (await call('POST', '/api/sync', { registrations: ['7003'], deviceIds: [deviceId] })).body.results[0];
  assert.equal(r.report.removed[0].display, 'hex 1A2B3C / área,código 0,1715004');

  // duplicado com "Interromper": o cartão está no equipamento com outro usuário (criado por outro sistema)
  const W2 = String(219 * 2 ** 32 + 100);
  const client = new ControlIdClient({ host: dev.host, login: 'admin', password: 'admin' });
  const [otherId] = await client.createObjects('users', [{ name: 'Dono no equipamento', registration: '' }]);
  await client.createObjects('cards', [{ value: Number(W2), user_id: otherId }]);
  await client.logout();
  await call('POST', '/api/people', { registration: '7004', name: 'Outro', cards: [{ number: '219,100', format: 'w26' }] });
  r = (await call('POST', '/api/sync', { registrations: ['7004'], deviceIds: [deviceId], onDuplicate: 'throw' })).body.results[0];
  assert.ok(r.error.startsWith(`Cartão 219,100 (Wiegand 26) – ${W2} já está cadastrado no equipamento para Dono no equipamento (sem matrícula`), r.error);

  await call('POST', '/api/unsync', { registrations: ['7003', '7004'], deviceIds: [deviceId] });
  await call('DELETE', '/api/people/7003');
  await call('DELETE', '/api/people/7004');
});

test('foreign key na sincronização: ressincroniza horários e usuário e tenta de novo', async () => {
  const sched = (await call('POST', '/api/schedules', { name: 'FK Comercial', spans: [{ start: '08:00', end: '18:00', mon: true }] })).body;
  await call('POST', '/api/people', { registration: '7010', name: 'FK Teste', scheduleId: sched.id, cards: [{ number: '220,1', format: 'w26' }] });
  // primeira sincronização deixa o horário e o usuário no equipamento
  assert.equal((await call('POST', '/api/sync', { registrations: ['7010'], deviceIds: [deviceId] })).body.results[0].ok, true);
  // vínculo usuário↔regra apagado por fora, para o sistema precisar recriá-lo
  const unlink = () => { dev.db.user_access_rules.length = 0; };

  // erro uma vez ao vincular o usuário à regra de acesso: a tratativa resolve
  unlink();
  dev.state.failNext.push({ object: 'user_access_rules', times: 1 });
  let r = (await call('POST', '/api/sync', { registrations: ['7010'], deviceIds: [deviceId] })).body.results[0];
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.recovery.retryOk, true);
  const names = r.recovery.schedules.map((s) => s.name);
  assert.ok(names.includes('FK Comercial'), names.join());
  assert.ok(r.recovery.schedules.every((s) => s.ok));
  assert.equal('foreignKey' in r, false);
  assert.equal(dev.db.user_access_rules.length, 1, 'vínculo recriado na nova tentativa');
  let person = (await call('GET', '/api/people')).body.find((p) => p.registration === '7010');
  assert.match(person.syncs[deviceId].error, /foreign key: horários ressincronizados .*FK Comercial.*nova tentativa concluída/);

  // erro ao gravar o cartão (fora da etapa de horário): também ressincroniza e tenta de novo
  dev.db.cards.length = 0;
  dev.state.failNext.push({ object: 'cards', times: 1 });
  r = (await call('POST', '/api/sync', { registrations: ['7010'], deviceIds: [deviceId] })).body.results[0];
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.recovery.retryOk, true);
  assert.equal(dev.db.cards.length, 1);

  // erro persistente: tenta uma vez só e mostra a tratativa com a falha
  unlink();
  dev.state.failNext.push({ object: 'user_access_rules', times: 2 });
  r = (await call('POST', '/api/sync', { registrations: ['7010'], deviceIds: [deviceId] })).body.results[0];
  assert.equal(r.ok, false);
  assert.equal(r.recovery.retryOk, false);
  assert.equal(r.recovery.foreignKeyAgain, true);
  assert.match(r.report.schedule.message, /ressincroniza os horários/);
  assert.match(r.report.schedule.detail, /constraint failed: foreign key constraint failed/);
  person = (await call('GET', '/api/people')).body.find((p) => p.registration === '7010');
  assert.match(person.syncs[deviceId].error, /nova tentativa também falhou/);
  assert.equal(dev.state.failNext.at(-1).times, 0, 'tenta de novo uma vez só');
  dev.state.failNext.length = 0;

  await call('POST', '/api/unsync', { registrations: ['7010'], deviceIds: [deviceId] });
  await call('DELETE', '/api/people/7010');
  await call('DELETE', `/api/schedules/${sched.id}`);
});
