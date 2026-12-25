import { DsqlSigner } from '@aws-sdk/dsql-signer';
import pg from 'pg';

const { Client } = pg;

/** postgres:// の URL ならローカルの PostgreSQL、それ以外は DSQL のエンドポイントとして扱う */
export function isPostgresUrl(endpoint: string): boolean {
  return endpoint.startsWith('postgresql://') || endpoint.startsWith('postgres://');
}

export function targetLabel(endpoint: string): string {
  return isPostgresUrl(endpoint) ? 'PostgreSQL' : 'DSQL';
}

// DSQL には admin で繋ぐ（スキーマ・ロール・IAM の紐付けを作れるのは admin だけ）。
// トークンは呼び出したシェルの AWS 認証（aws-vault exec など）で作る
async function connectDsql(endpoint: string): Promise<pg.Client> {
  const signer = new DsqlSigner({
    hostname: endpoint,
  });

  const token = await signer.getDbConnectAdminAuthToken();

  const client = new Client({
    host: endpoint,
    port: 5432,
    database: 'postgres',
    user: 'admin',
    password: token,
    ssl: true,
  });

  await client.connect();
  return client;
}

async function connectPostgres(connectionString: string): Promise<pg.Client> {
  const client = new Client({
    connectionString,
  });

  await client.connect();
  return client;
}

export async function connect(endpoint: string): Promise<pg.Client> {
  if (isPostgresUrl(endpoint)) {
    return connectPostgres(endpoint);
  }
  return connectDsql(endpoint);
}

/** SQL の識別子として安全な名前か（スキーマ名・表名・ロール名をそのまま SQL に埋め込むため） */
export function assertIdentifier(name: string, what: string): void {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) {
    throw new Error(`invalid ${what}: ${name}`);
  }
}
