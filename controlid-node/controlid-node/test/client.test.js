import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startMockDevice, DUPLICATE_FORMATS } from './mock-device.js';
import {
  ControlIdClient,
  ControlIdAuthError,
  ControlIdConnectionError,
  DuplicateCredentialError,
  DuplicateFaceError,
  FaceEnrollError,
  OnDuplicate,
  wiegandToCardValue,
  cardValueToWiegand,
  parseCardInput,
  parseJson,
  stringifyJson,
} from '../src/index.js';

let dev;
let client;
const CARD = wiegandToCardValue(123, 45678);

before(async () => {
  dev = await startMockDevice();
});
after(async () => dev.close());

beforeEach(async () => {
  client = new ControlIdClient({ host: dev.host });
  for (const k of Object.keys(dev.db)) dev.db[k].length = 0;
  dev.faces.clear();
  dev.state.duplicateErrorFormat = 'cardValueUnique';
  // dono original do cartão
  await client.withSession(async (c) => {
    const { id } = await c.upsertUser({ registration: '500', name: 'João Antigo' });
    await c.addCredential('cards', CARD, id);
  });
});

test('login, sessão válida e logout', async () => {
  await client.login();
  assert.ok(client.session);
  assert.equal(await client.isSessionValid(), true);
  const s = client.session;
  await client.logout();
  assert.equal(client.session, null);
  assert.equal(dev.sessions.has(s), false);
});

test('senha errada gera ControlIdAuthError', async () => {
  const c = new ControlIdClient({ host: dev.host, password: 'errada' });
  await assert.rejects(c.login(), ControlIdAuthError);
});

test('equipamento offline gera ControlIdConnectionError', async () => {
  const c = new ControlIdClient({ host: '127.0.0.1:1', timeout: 1000 });
  await assert.rejects(c.login(), ControlIdConnectionError);
});

test('refaz login sozinho quando a sessão expira', async () => {
  await client.login();
  dev.sessions.clear(); // equipamento reiniciou / sessão expirou
  const users = await client.loadObjects('users');
  assert.equal(users.length, 1);
});

test('logins simultâneos compartilham a mesma sessão', async () => {
  const before = dev.state.calls.filter((c) => c === 'login.fcgi').length;
  await Promise.all([client.loadObjects('users'), client.loadObjects('cards'), client.loadObjects('pins')]);
  assert.equal(dev.state.calls.filter((c) => c === 'login.fcgi').length - before, 1);
});

for (const format of Object.keys(DUPLICATE_FORMATS)) {
  test(`cartão duplicado detectado com resposta no formato "${format}"`, async () => {
    dev.state.duplicateErrorFormat = format;
    await client.withSession(async (c) => {
      const { id } = await c.upsertUser({ registration: '1001', name: 'Maria' });
      await assert.rejects(c.addCredential('cards', CARD, id), (err) => {
        assert.ok(err instanceof DuplicateCredentialError);
        assert.equal(err.owner.registration, '500');
        assert.equal(err.owner.name, 'João Antigo');
        return true;
      });
    });
  });
}

test('exportUser com onDuplicate=report devolve o dono e continua', async () => {
  const report = await client.withSession((c) =>
    c.exportUser({ user: { registration: '1001', name: 'Maria' }, cards: [CARD, parseCardInput('10,20')], pin: '1234' }),
  );
  assert.equal(report.ok, false);
  assert.equal(report.duplicates.length, 1);
  assert.equal(report.duplicates[0].owner.name, 'João Antigo');
  assert.deepEqual(report.credentials.map((r) => r.status), ['duplicate', 'created', 'created']);
});

test('exportUser com onDuplicate=transfer move o cartão', async () => {
  const report = await client.withSession((c) =>
    c.exportUser({ user: { registration: '1001', name: 'Maria' }, cards: [CARD], onDuplicate: OnDuplicate.TRANSFER }),
  );
  assert.equal(report.credentials[0].status, 'transferred');
  assert.equal(dev.db.cards.find((r) => r.value === CARD).user_id, report.userId);
});

test('reexportar o próprio dono não gera erro', async () => {
  const report = await client.withSession((c) => c.exportUser({ user: { registration: '500', name: 'João Antigo' }, cards: [CARD] }));
  assert.equal(report.ok, true);
  assert.equal(report.credentials[0].status, 'already_owned');
  assert.equal(report.created, false);
});

test('erro que não é duplicidade é repassado', async () => {
  await client.login();
  // usuário inexistente: falha, a consulta não acha dono, o erro original sobe
  await assert.rejects(client.addCredential('cards', 99, 12345), (err) => {
    assert.ok(!(err instanceof DuplicateCredentialError));
    assert.match(err.message, /FOREIGN KEY/);
    return true;
  });
  // forçando erro: objeto inexistente
  await assert.rejects(client.createObjects('nao_existe', [{}]), /Invalid object/);
});

test('PIN: atualiza o do usuário e detecta PIN de outro', async () => {
  await client.withSession(async (c) => {
    const a = (await c.upsertUser({ registration: 'A', name: 'A' })).id;
    const b = (await c.upsertUser({ registration: 'B', name: 'B' })).id;
    assert.equal((await c.addCredential('pins', '1111', a)).status, 'created');
    assert.equal((await c.addCredential('pins', '2222', a)).status, 'updated');
    const r = await c.addCredential('pins', '2222', b, { onDuplicate: 'report' });
    assert.equal(r.status, 'duplicate');
    assert.equal(r.owner.registration, 'A');
  });
});

test('face duplicada vira DuplicateFaceError com o dono', async () => {
  const img = Buffer.from('rosto-do-joao');
  await client.withSession(async (c) => {
    const joao = (await c.findUserByRegistration('500')).id;
    await c.setUserImage(joao, img);
    const maria = (await c.upsertUser({ registration: '1001', name: 'Maria' })).id;
    await assert.rejects(c.setUserImage(maria, img), (err) => {
      assert.ok(err instanceof DuplicateFaceError);
      assert.equal(err.owner.name, 'João Antigo');
      return true;
    });
    await assert.rejects(c.setUserImage(maria, Buffer.from('x')), FaceEnrollError);
  });
});

test('deleteUser remove usuário e credenciais', async () => {
  await client.withSession(async (c) => {
    const u = await c.findUserByRegistration('500');
    await c.deleteUser(u.id);
  });
  assert.equal(dev.db.users.length, 0);
  assert.equal(dev.db.cards.length, 0);
});

test('cartões acima de 2^53 não perdem precisão', async () => {
  const big = 18446744073709551000n; // perto do limite de unsigned int64
  await client.withSession(async (c) => {
    const { id } = await c.upsertUser({ registration: 'BIG', name: 'Big' });
    await c.addCredential('cards', big, id);
    const owner = await c.findCardOwner(big);
    assert.equal(owner.value, big);
    assert.equal(owner.registration, 'BIG');
  });
  assert.equal(stringifyJson({ v: big }), '{"v":18446744073709551000}');
  assert.equal(parseJson('{"v":18446744073709551000,"s":"12345678901234567890"}').v, big);
  assert.equal(parseJson('{"s":"12345678901234567890"}').s, '12345678901234567890');
});

test('conversão Wiegand', () => {
  assert.equal(wiegandToCardValue(123, 45678), 528281023086);
  assert.deepEqual(cardValueToWiegand(528281023086), { facility: 123, code: 45678 });
  assert.equal(wiegandToCardValue(10, 1234, 16), 10 * 65536 + 1234);
  assert.equal(parseCardInput('123,45678'), 528281023086);
});
