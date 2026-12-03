/**
 * Inicia a interface web.
 *
 *   PORT=3000 HOST=127.0.0.1 DATA_DIR=./data APP_USER=admin APP_PASSWORD=segredo EVENTS_PORT=3001 npm start
 *
 * O receptor de logs (EVENTS_PORT) escuta em todas as interfaces, mas aceita só
 * POST /api/notifications/<evento>; a interface continua em HOST:PORT.
 */

import path from 'node:path';
import { createApp } from './app.js';

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '127.0.0.1';
const dataDir = path.resolve(process.env.DATA_DIR ?? 'data');
const eventsPort = Number(process.env.EVENTS_PORT ?? 3001);
const verbose = process.env.LOG_LEVEL === 'debug';

const logger = {
  debug: verbose ? (...a) => console.debug(...a) : () => {},
  info: (...a) => console.info(...a),
  warn: (...a) => console.warn(...a),
  error: (...a) => console.error(...a),
};

const { server, receiver, devices, events } = await createApp({
  eventsPort,
  dataDir,
  logger,
  deviceTimeout: Number(process.env.DEVICE_TIMEOUT ?? 15000),
  auth: { user: process.env.APP_USER ?? 'admin', password: process.env.APP_PASSWORD ?? '' },
});

server.listen(port, host, () => {
  console.info(`Control iD web em http://${host === '0.0.0.0' ? 'localhost' : host}:${port} (dados em ${dataDir})`);
  if (!process.env.APP_PASSWORD && host !== '127.0.0.1' && host !== 'localhost') {
    console.warn('Atenção: interface exposta na rede sem senha. Defina APP_PASSWORD.');
  }
});

receiver.listen(eventsPort, '0.0.0.0', () => {
  console.info(`Recebendo logs dos equipamentos na porta ${eventsPort} (rota /api/notifications/<evento>)`);
});

// encerra as sessões nos equipamentos ao parar o servidor
let closing = false;
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    if (closing) return;
    closing = true;
    console.info('Encerrando sessões nos equipamentos...');
    await devices.logoutAll();
    events.closeAll(); // telas abertas na transmissão ao vivo seguram o close
    receiver.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
