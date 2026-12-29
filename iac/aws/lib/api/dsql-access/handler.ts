// DsqlAccessConstruct の custom resource の Lambda。CloudFormation の要求を受け、DSQL に admin で繋いで
// access.ts を流し、結果を ResponseURL に返す。esbuild で 1 つの index.js にまとめて置く。
//
// 削除（Delete）では何もしない。作成に失敗したときやロールバックでも Delete が来るため、そこで対応付けを
// 外すと、前から動いている関数が DB に繋げなくなる。消えた IAM ロールへの対応付けは、次の作成・更新で外れる。
import { request } from 'node:https';
import { DsqlSigner } from '@aws-sdk/dsql-signer';
import pg from 'pg';
import { applyAccess, type Db, parseAccess, type RoleAccess } from './access.js';

export type CustomResourceEvent = {
  RequestType: 'Create' | 'Update' | 'Delete';
  ResponseURL: string;
  StackId: string;
  RequestId: string;
  LogicalResourceId: string;
  PhysicalResourceId?: string;
  ResourceProperties: Record<string, unknown>;
  OldResourceProperties?: Record<string, unknown>;
};

export type CustomResourceResponse = {
  Status: 'SUCCESS' | 'FAILED';
  Reason: string;
  PhysicalResourceId: string;
  StackId: string;
  RequestId: string;
  LogicalResourceId: string;
};

export type Deps = {
  /** CDK が Lambda の環境変数に入れる値。custom resource の properties より先に、こちらを信じる */
  env: { clusterEndpoint: string; allowedRoleArnPrefix: string };
  connect(endpoint: string): Promise<Db & { end(): Promise<void> }>;
  respond(url: string, response: CustomResourceResponse): Promise<void>;
  log(message: string): void;
};

type Context = { getRemainingTimeInMillis(): number };

const RETRYABLE = '40001';

/** DSQL は競合を SQLSTATE 40001 で返す。権限の変更は何度流しても同じなので、そのまま流し直す */
function retrying(db: Db): Db {
  return {
    async query(sql, params) {
      for (let attempt = 1; ; attempt++) {
        try {
          return await db.query(sql, params);
        } catch (error) {
          if ((error as { code?: string }).code !== RETRYABLE || attempt >= 5) throw error;
          await new Promise((resolve) => setTimeout(resolve, 200 * attempt));
        }
      }
    },
  };
}

function describe(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  // CloudFormation の Reason は応答全体で 4 KB まで
  return message.slice(0, 1000);
}

export function makeHandler(deps: Deps) {
  async function run(event: CustomResourceEvent): Promise<string> {
    const endpoint = event.ResourceProperties.ClusterEndpoint;
    const role = event.ResourceProperties.DbRole;
    const physicalId = `${String(endpoint)}/${String(role)}`;

    if (event.RequestType === 'Delete') {
      deps.log(`Delete ${event.PhysicalResourceId ?? physicalId}: leaving the database as it is`);
      return event.PhysicalResourceId ?? physicalId;
    }
    if (endpoint !== deps.env.clusterEndpoint) {
      throw new Error('ClusterEndpoint does not match the cluster this function may change');
    }
    const access = parseAccess(event.ResourceProperties, deps.env.allowedRoleArnPrefix);
    let previous: RoleAccess | undefined;
    if (event.RequestType === 'Update' && event.OldResourceProperties) {
      try {
        previous = parseAccess(event.OldResourceProperties, deps.env.allowedRoleArnPrefix);
      } catch {
        previous = undefined;
      }
    }

    const db = await deps.connect(deps.env.clusterEndpoint);
    try {
      await applyAccess(retrying(db), access, previous, (message) => deps.log(message));
    } finally {
      await db.end();
    }
    return physicalId;
  }

  return async (event: CustomResourceEvent, context: Context): Promise<void> => {
    deps.log(`${event.RequestType} ${event.LogicalResourceId}`);
    const reply = (status: CustomResourceResponse['Status'], physicalId: string, reason: string) =>
      deps.respond(event.ResponseURL, {
        Status: status,
        Reason: reason,
        PhysicalResourceId: physicalId,
        StackId: event.StackId,
        RequestId: event.RequestId,
        LogicalResourceId: event.LogicalResourceId,
      });

    // 応答を返さずに Lambda が時間切れになると、CloudFormation は 1 時間待つ。その前に失敗を返す
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error('timed out while changing the database')),
        Math.max(1_000, context.getRemainingTimeInMillis() - 10_000),
      );
    });
    try {
      const physicalId = await Promise.race([run(event), deadline]);
      await reply('SUCCESS', physicalId, 'OK');
    } catch (error) {
      deps.log(`failed: ${describe(error)}`);
      // 作成の失敗には、ほかと重ならない ID を返す。続く Delete は何もしない
      const physicalId =
        event.PhysicalResourceId ?? `failed/${event.LogicalResourceId}/${event.RequestId}`;
      await reply('FAILED', physicalId, describe(error));
    } finally {
      clearTimeout(timer);
    }
  };
}

/** ResponseURL は CloudFormation が渡す S3 の署名付き URL。ほかの宛先には送らない */
export function assertResponseUrl(url: string): URL {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || !parsed.hostname.endsWith('.amazonaws.com')) {
    throw new Error('ResponseURL is not an AWS endpoint');
  }
  return parsed;
}

async function respond(url: string, response: CustomResourceResponse): Promise<void> {
  const target = assertResponseUrl(url);
  const body = JSON.stringify(response);
  await new Promise<void>((resolve, reject) => {
    const req = request(
      target,
      {
        method: 'PUT',
        headers: { 'content-type': '', 'content-length': Buffer.byteLength(body) },
      },
      (res) => {
        res.resume();
        res.on('end', () =>
          res.statusCode === 200
            ? resolve()
            : reject(new Error(`ResponseURL returned ${res.statusCode}`)),
        );
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

async function connect(endpoint: string): Promise<Db & { end(): Promise<void> }> {
  const signer = new DsqlSigner({ hostname: endpoint, region: process.env.AWS_REGION });
  const client = new pg.Client({
    host: endpoint,
    port: 5432,
    database: 'postgres',
    user: 'admin',
    // 認証トークンはログに出さない
    password: await signer.getDbConnectAdminAuthToken(),
    ssl: true,
    connectionTimeoutMillis: 10_000,
    query_timeout: 60_000,
  });
  await client.connect();
  return client;
}

export const handler = makeHandler({
  env: {
    clusterEndpoint: process.env.CLUSTER_ENDPOINT ?? '',
    allowedRoleArnPrefix: process.env.ALLOWED_ROLE_ARN_PREFIX ?? '',
  },
  connect,
  respond,
  log: (message) => console.log(message),
});
