import { buildApp } from './app.js';
import { loadConfig } from './config.js';

const config = loadConfig();
const app = await buildApp(config);
await app.http.listen({ port: config.port, host: config.host });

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
