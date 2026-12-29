import { DsqlSigner } from '@aws-sdk/dsql-signer';
import pg from 'pg';
import type { DatabaseConfig } from './config.js';

// Better Auth の表は auth スキーマに置く（tools/dsql-cli/dsl/10_auth_*.sql から 17_auth_indexes.sql）。接続時の search_path で選ぶ
const SEARCH_PATH = '-c search_path=auth';

/**
 * Better Auth に渡す接続プール。DSQL では接続ごとに IAM の認証トークンを作る（トークンは 15 分で切れるが、
 * 確かめるのは接続を張るときだけ）。DSQL の接続は 1 時間で切られるので、その前に張り直す
 */
export function createPool(config: DatabaseConfig): pg.Pool {
  if (config.kind === 'postgres') {
    return new pg.Pool({ connectionString: config.url, options: SEARCH_PATH, max: 4 });
  }
  const signer = new DsqlSigner({ hostname: config.endpoint, region: config.region });
  const password =
    config.user === 'admin'
      ? () => signer.getDbConnectAdminAuthToken()
      : () => signer.getDbConnectAuthToken();
  return new pg.Pool({
    host: config.endpoint,
    port: 5432,
    database: 'postgres',
    user: config.user,
    password,
    ssl: true,
    options: SEARCH_PATH,
    max: 4,
    idleTimeoutMillis: 60_000,
    maxLifetimeSeconds: 50 * 60,
  });
}
