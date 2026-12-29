// Lambda Web Functions のエントリ（bun build で dist/index.mjs にまとめる）。
// Lambda は待ち受け先を AWS_LAMBDA_HTTP_ENDPOINT（host:port）で渡す。手元では AUTH_PORT（既定 43006）。
// PORT は手元の .env.local で blog-api のポートに使っているので読まない
import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { createAuth } from './auth.js';
import { loadConfig } from './config.js';
import { createPool } from './db.js';

const config = loadConfig();
const pool = createPool(config.database);
const app = createApp({
  auth: createAuth(config, pool),
  siteUrl: config.siteUrl,
  cdn: config.cdn,
  allowedGithubIds: config.allowedGithubIds,
});

const address =
  process.env.AWS_LAMBDA_HTTP_ENDPOINT ?? `localhost:${process.env.AUTH_PORT ?? '43006'}`;
const separator = address.lastIndexOf(':');
const hostname = address.slice(0, separator);
const port = Number(address.slice(separator + 1));

serve({ fetch: app.fetch, hostname, port }, (info) => {
  process.stdout.write(
    `${JSON.stringify({ type: 'app.ready', address: `${info.address}:${info.port}` })}\n`,
  );
});
