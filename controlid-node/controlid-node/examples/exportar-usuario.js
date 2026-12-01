/**
 * Exemplo: exportar um usuário com cartão, PIN e foto para um iDFace.
 *
 *   CONTROLID_HOST=192.168.0.129 CONTROLID_USER=admin CONTROLID_PASS=admin \
 *     node examples/exportar-usuario.js [foto.jpg]
 */
import { readFile } from 'node:fs/promises';
import {
  ControlIdClient,
  DuplicateCredentialError,
  ControlIdConnectionError,
  ControlIdAuthError,
  parseCardInput,
  cardValueToWiegand,
} from '../src/index.js';

const device = new ControlIdClient({
  host: process.env.CONTROLID_HOST ?? '192.168.0.129',
  login: process.env.CONTROLID_USER ?? 'admin',
  password: process.env.CONTROLID_PASS ?? 'admin',
  logger: console,
});

const face = process.argv[2] ? await readFile(process.argv[2]) : undefined;

try {
  // login antes, logout depois (mesmo se der erro)
  const report = await device.withSession((c) =>
    c.exportUser({
      user: { registration: '1001', name: 'Maria Souza' },
      cards: [parseCardInput('123,45678')], // área,código -> value da API
      pin: '4321',
      face,
      onDuplicate: 'report', // 'throw' | 'report' | 'transfer'
    }),
  );

  console.log(`\nUsuário id=${report.userId} ${report.created ? 'criado' : 'atualizado'}`);
  for (const r of report.credentials) {
    if (r.status === 'duplicate') {
      const shown = r.object === 'cards' ? Object.values(cardValueToWiegand(r.value)).join(',') : r.value;
      console.log(
        `  ✗ ${r.object} ${shown} já pertence a ${r.owner.name} ` +
          `(matrícula ${r.owner.registration}, id ${r.owner.userId})`,
      );
    } else {
      console.log(`  ✓ ${r.object} ${r.value}: ${r.status}`);
    }
  }
  if (report.face) console.log(`  face: ${report.face.status}${report.face.owner ? ` (dono: ${report.face.owner.name})` : ''}`);
} catch (err) {
  if (err instanceof ControlIdConnectionError) console.error('Equipamento inacessível:', err.message);
  else if (err instanceof ControlIdAuthError) console.error('Login recusado:', err.message);
  else if (err instanceof DuplicateCredentialError) console.error('Duplicado:', err.owner);
  else console.error(err);
  process.exitCode = 1;
}
