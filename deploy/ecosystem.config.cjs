const path = require('node:path');

// Single API process only: RenderBroker rate limits, per-session locks, SSE wakeup bus,
// and Modal warm-up throttling live in memory inside one Node process.
module.exports = {
  apps: [
    {
      name: 'terucon-facade',
      cwd: path.resolve(__dirname, '../server'),
      script: 'src/cli.js',
      args: 'serve --host 127.0.0.1 --port 8000',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      max_restarts: 10,
      min_uptime: '10s',
      kill_timeout: 20000,
      time: true,
      merge_logs: true,
      env: {
        TERUCON_INSTANCES: '1',
      },
      env_production: {
        NODE_ENV: 'production',
        TERUCON_INSTANCES: '1',
      },
    },
  ],
};
