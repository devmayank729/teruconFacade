#!/usr/bin/env node
// server2, the experiment beside the original backend: its own port (8010, apitest 8766). See experiment/.
// Usage: node src/cli.js serve [--host H] [--port P] [--env-file F]
//        node src/cli.js selftest         offline pipeline check on a synthetic facade
//        node src/cli.js apitest [--port] start the server and walk the whole API contract
import path from 'node:path';
import { serve } from './server.js';
import { SERVER_DIR } from './runtime.js';

function arg(name, dflt) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}

const cmd = process.argv[2];
if (cmd === 'serve') {
  const code = await serve({ host: arg('host', '127.0.0.1'), port: Number(arg('port', '8010')), envFile: arg('env-file', path.join(SERVER_DIR, '.env')) });
  process.exit(code);
} else if (cmd === 'selftest') {
  const { selftest } = await import('./selftest.js');
  process.exit(await selftest());
} else if (cmd === 'apitest') {
  const { apitest } = await import('./selftest.js');
  process.exit(await apitest(Number(arg('port', '8766'))));
} else {
  console.log('Terucon Facade Studio server\n\n  serve    [--host H] [--port P] [--env-file F]   run the API\n  selftest                                         offline pipeline check\n  apitest  [--port P]                              exercise every endpoint');
  process.exit(cmd ? 1 : 0);
}
