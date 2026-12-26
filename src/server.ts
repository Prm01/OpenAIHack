import { buildApp } from './app.js';
import { loadConfig } from './config.js';

const config = loadConfig();
const app = await buildApp(config);
await app.http.listen({ port: config.port, host: config.host });

// Render's free plan stops a site after 15 minutes without visitors, and dispatch would stop with it.
// So the site visits its own public address every 10 minutes.
if (config.keepAwakeUrl) {
  setInterval(() => {
    fetch(`${config.keepAwakeUrl}/healthz`, { signal: AbortSignal.timeout(30_000) })
      .then((res) => app.http.log.info({ status: res.status }, 'keep awake'))
      .catch((err) => app.http.log.warn({ err }, 'keep awake failed'));
  }, 10 * 60_000).unref();
}

let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    app.http.log.info(`${signal}: finishing work, then stopping`);
    setTimeout(() => process.exit(1), 15_000).unref();
    app.close().then(() => process.exit(0), (err) => { app.http.log.error({ err }, 'unclean stop'); process.exit(1); });
  });
}
