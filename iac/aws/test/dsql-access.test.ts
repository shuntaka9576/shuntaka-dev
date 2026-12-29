import * as fs from 'node:fs';
import * as path from 'node:path';
import pg from 'pg';
import {
  applyAccess,
  type Db,
  parseAccess,
  type RoleAccess,
  tablesBySchema,
} from '../lib/api/dsql-access/access.js';
import {
  assertResponseUrl,
  type CustomResourceEvent,
  type CustomResourceResponse,
  makeHandler,
} from '../lib/api/dsql-access/handler.js';

const dslDir = path.join(import.meta.dirname, '../../../tools/dsql-cli/dsl');
const readDsl = () =>
  fs
    .readdirSync(dslDir)
    .filter((file) => file.endsWith('.sql'))
    .sort()
    .map((file) => fs.readFileSync(path.join(dslDir, file), 'utf8'));

const PREFIX = 'arn:aws:iam::123456789012:role/d-st-main-';
const WEB = {
  arn: `${PREFIX}BlogAPIWebFunctionExecutionRole-AAAA`,
  roleId: 'AROAAAAAAAAAAAAAAAAAA',
};
const EVENT = {
  arn: `${PREFIX}BlogAPIWebApiLambdaServiceRole-BBBB`,
  roleId: 'AROABBBBBBBBBBBBBBBBB',
};
const APP_TABLES = [
  'article_sync_states',
  'articles',
  'articles_tags',
  'tag_article_counts',
  'tags',
  'users',
];

type State = {
  schemas: Set<string>;
  tables: Record<string, string[]>;
  roles: Set<string>;
  mappings: Map<string, Set<string>>;
};

/** DSQL の代わり。カタログの読み取りに答え、変更の文を記録する */
class FakeDb implements Db {
  statements: string[] = [];
  failOnce = new Set<string>();
  ended = false;
  constructor(public state: State) {}

  async query<R extends Record<string, unknown>>(sql: string, params: unknown[] = []) {
    const rows = (list: Record<string, unknown>[]) => ({ rows: list as R[] });
    const [first] = params as string[];
    if (sql.startsWith('SELECT 1 FROM pg_namespace')) {
      return rows(this.state.schemas.has(first!) ? [{}] : []);
    }
    if (sql.startsWith('SELECT tablename')) {
      return rows((this.state.tables[first!] ?? []).map((tablename) => ({ tablename })));
    }
    if (sql.startsWith('SELECT 1 FROM pg_roles'))
      return rows(this.state.roles.has(first!) ? [{}] : []);
    if (sql.startsWith('SELECT arn FROM sys.iam_pg_role_mappings')) {
      return rows([...(this.state.mappings.get(first!) ?? [])].map((arn) => ({ arn })));
    }
    if (this.failOnce.delete(sql)) throw Object.assign(new Error('conflict'), { code: '40001' });
    this.statements.push(sql);
    let match = /^CREATE ROLE (\w+) WITH LOGIN$/.exec(sql);
    if (match) this.state.roles.add(match[1]!);
    match = /^AWS IAM GRANT (\w+) TO '(.+)'$/.exec(sql);
    if (match) {
      const set = this.state.mappings.get(match[1]!) ?? new Set();
      set.add(match[2]!);
      this.state.mappings.set(match[1]!, set);
    }
    match = /^AWS IAM REVOKE (\w+) FROM '(.+)'$/.exec(sql);
    if (match) this.state.mappings.get(match[1]!)?.delete(match[2]!);
    return rows([]);
  }

  async end() {
    this.ended = true;
  }
}

const freshState = (): State => ({
  schemas: new Set(['app', 'auth']),
  tables: { app: [...APP_TABLES] },
  roles: new Set(),
  mappings: new Map(),
});

const blogApi = (iamRoles = [WEB, EVENT]): RoleAccess => ({
  dbRole: 'blog_api',
  schema: 'app',
  iamRoles,
  tables: APP_TABLES,
});

const quiet = () => {};

describe('tablesBySchema', () => {
  it('reads the tables of each schema from the DDL', () => {
    expect(tablesBySchema(readDsl())).toEqual({
      app: APP_TABLES,
      auth: ['account', 'passkey', 'rateLimit', 'session', 'user', 'verification'],
    });
  });

  it('ignores CREATE TABLE in comments', () => {
    expect(
      tablesBySchema(['-- CREATE TABLE app.old (id int);\nCREATE TABLE app.kept (id int);']),
    ).toEqual({
      app: ['kept'],
    });
  });
});

describe('parseAccess', () => {
  const properties = (overrides: Record<string, unknown> = {}) => ({
    DbRole: 'blog_api',
    Schema: 'app',
    IamRoles: [{ Arn: WEB.arn, RoleId: WEB.roleId }],
    Tables: ['users'],
    ...overrides,
  });

  it('reads valid properties', () => {
    expect(parseAccess(properties(), PREFIX)).toEqual({
      dbRole: 'blog_api',
      schema: 'app',
      iamRoles: [WEB],
      tables: ['users'],
    });
  });

  it('refuses a role or schema outside the allowlist', () => {
    expect(() => parseAccess(properties({ DbRole: 'admin' }), PREFIX)).toThrow(
      'unknown database role',
    );
    expect(() => parseAccess(properties({ Schema: 'auth' }), PREFIX)).toThrow(
      'only use the app schema',
    );
    expect(() => parseAccess(properties({ DbRole: 'auth_app' }), PREFIX)).toThrow(
      'only use the auth schema',
    );
  });

  it('refuses IAM roles that this stack did not create', () => {
    const other = { Arn: 'arn:aws:iam::123456789012:role/someone-else', RoleId: WEB.roleId };
    expect(() => parseAccess(properties({ IamRoles: [other] }), PREFIX)).toThrow(
      'IAM role not allowed',
    );
    const injected = { Arn: `${PREFIX}x' TO admin; --`, RoleId: WEB.roleId };
    expect(() => parseAccess(properties({ IamRoles: [injected] }), PREFIX)).toThrow(
      'IAM role not allowed',
    );
  });

  it('refuses to run without the allowed prefix', () => {
    expect(() => parseAccess(properties(), '')).toThrow('prefix is not set');
  });

  it('refuses table names that are not identifiers', () => {
    expect(() => parseAccess(properties({ Tables: ['users; DROP'] }), PREFIX)).toThrow(
      'invalid table name',
    );
  });
});

describe('applyAccess', () => {
  it('creates the role, grants the schema and maps the IAM roles', async () => {
    const db = new FakeDb(freshState());
    await applyAccess(db, blogApi(), undefined, quiet);
    expect(db.statements).toEqual([
      'CREATE ROLE blog_api WITH LOGIN',
      'GRANT USAGE ON SCHEMA app TO blog_api',
      'GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA app TO blog_api',
      `AWS IAM GRANT blog_api TO '${WEB.arn}'`,
      `AWS IAM GRANT blog_api TO '${EVENT.arn}'`,
    ]);
  });

  it('keeps what is already there and only grants the tables again', async () => {
    const state = freshState();
    state.roles.add('blog_api');
    state.mappings.set('blog_api', new Set([WEB.arn, EVENT.arn]));
    const db = new FakeDb(state);
    await applyAccess(db, blogApi(), blogApi(), quiet);
    expect(db.statements).toEqual([
      'GRANT USAGE ON SCHEMA app TO blog_api',
      'GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA app TO blog_api',
    ]);
  });

  it('maps the new IAM role before removing a mapping this stack does not manage', async () => {
    const state = freshState();
    state.roles.add('blog_api');
    const stale = `${PREFIX}OldRole-CCCC`;
    state.mappings.set('blog_api', new Set([WEB.arn, stale]));
    const db = new FakeDb(state);
    await applyAccess(db, blogApi(), undefined, quiet);
    expect(db.statements.slice(2)).toEqual([
      `AWS IAM GRANT blog_api TO '${EVENT.arn}'`,
      `AWS IAM REVOKE blog_api FROM '${stale}'`,
    ]);
    expect([...state.mappings.get('blog_api')!].sort()).toEqual([EVENT.arn, WEB.arn].sort());
  });

  it('maps an IAM role again when it was recreated with the same name', async () => {
    const state = freshState();
    state.roles.add('blog_api');
    state.mappings.set('blog_api', new Set([WEB.arn, EVENT.arn]));
    const db = new FakeDb(state);
    const recreated = { ...WEB, roleId: 'AROAZZZZZZZZZZZZZZZZZ' };
    await applyAccess(db, blogApi([recreated, EVENT]), blogApi(), quiet);
    expect(db.statements.slice(2)).toEqual([
      `AWS IAM REVOKE blog_api FROM '${WEB.arn}'`,
      `AWS IAM GRANT blog_api TO '${WEB.arn}'`,
    ]);
  });

  it('changes nothing before migrate has made the schema and its tables', async () => {
    const noSchema = new FakeDb({ ...freshState(), schemas: new Set() });
    await expect(applyAccess(noSchema, blogApi(), undefined, quiet)).rejects.toThrow(
      'schema app does not exist: run dsql-cli migrate',
    );
    const state = freshState();
    state.tables.app = APP_TABLES.filter((table) => table !== 'article_sync_states');
    const missingTable = new FakeDb(state);
    await expect(applyAccess(missingTable, blogApi(), undefined, quiet)).rejects.toThrow(
      'tables missing in app: article_sync_states: run dsql-cli migrate',
    );
    expect([...noSchema.statements, ...missingTable.statements]).toEqual([]);
  });
});

describe('handler', () => {
  const ENDPOINT = 'abc.dsql.ap-northeast-1.on.aws';

  function setup(state = freshState()) {
    const db = new FakeDb(state);
    const responses: CustomResourceResponse[] = [];
    let connected = 0;
    const handler = makeHandler({
      env: { clusterEndpoint: ENDPOINT, allowedRoleArnPrefix: PREFIX },
      connect: async () => {
        connected++;
        return db;
      },
      respond: async (_url, response) => {
        responses.push(response);
      },
      log: quiet,
    });
    return { db, responses, handler, connections: () => connected };
  }

  const event = (overrides: Partial<CustomResourceEvent> = {}): CustomResourceEvent => ({
    RequestType: 'Create',
    ResponseURL: 'https://cloudformation-custom-resource-response-apnortheast1.s3.amazonaws.com/x',
    StackId: 'stack',
    RequestId: 'request-1',
    LogicalResourceId: 'BlogApiAccess',
    ResourceProperties: {
      ServiceToken: 'arn:aws:lambda:ap-northeast-1:123456789012:function:x',
      Version: '1',
      ClusterEndpoint: ENDPOINT,
      DbRole: 'blog_api',
      Schema: 'app',
      IamRoles: [
        { Arn: WEB.arn, RoleId: WEB.roleId },
        { Arn: EVENT.arn, RoleId: EVENT.roleId },
      ],
      Tables: APP_TABLES,
    },
    ...overrides,
  });
  const context = { getRemainingTimeInMillis: () => 60_000 };

  it('applies the access on create and answers with a stable id', async () => {
    const { db, responses, handler } = setup();
    await handler(event(), context);
    expect(responses).toEqual([
      expect.objectContaining({ Status: 'SUCCESS', PhysicalResourceId: `${ENDPOINT}/blog_api` }),
    ]);
    expect(db.statements).toContain(`AWS IAM GRANT blog_api TO '${EVENT.arn}'`);
    expect(db.ended).toBe(true);
  });

  it('does not touch the database on delete', async () => {
    const state = freshState();
    state.mappings.set('blog_api', new Set([WEB.arn]));
    const { responses, handler, connections } = setup(state);
    await handler(
      event({ RequestType: 'Delete', PhysicalResourceId: `${ENDPOINT}/blog_api` }),
      context,
    );
    expect(connections()).toBe(0);
    expect(responses).toEqual([
      expect.objectContaining({ Status: 'SUCCESS', PhysicalResourceId: `${ENDPOINT}/blog_api` }),
    ]);
    expect(state.mappings.get('blog_api')).toEqual(new Set([WEB.arn]));
  });

  it('fails a create before migrate with an id that the following delete ignores', async () => {
    const state = freshState();
    state.tables.app = ['users'];
    const { db, responses, handler } = setup(state);
    await handler(event(), context);
    expect(responses).toEqual([
      expect.objectContaining({
        Status: 'FAILED',
        PhysicalResourceId: 'failed/BlogApiAccess/request-1',
        Reason: expect.stringContaining('run dsql-cli migrate'),
      }),
    ]);
    expect(db.statements).toEqual([]);
  });

  it('refuses another cluster and roles outside this stack without connecting', async () => {
    const { responses, handler, connections } = setup();
    const otherCluster = event();
    otherCluster.ResourceProperties = {
      ...otherCluster.ResourceProperties,
      ClusterEndpoint: 'x.on.aws',
    };
    await handler(otherCluster, context);
    const outsider = event();
    outsider.ResourceProperties = {
      ...outsider.ResourceProperties,
      IamRoles: [{ Arn: 'arn:aws:iam::123456789012:role/attacker', RoleId: WEB.roleId }],
    };
    await handler(outsider, context);
    expect(responses.map((response) => response.Status)).toEqual(['FAILED', 'FAILED']);
    expect(connections()).toBe(0);
  });

  it('maps the recreated IAM role again on update', async () => {
    const state = freshState();
    state.roles.add('blog_api');
    state.mappings.set('blog_api', new Set([WEB.arn, EVENT.arn]));
    const { db, handler } = setup(state);
    const update = event({ RequestType: 'Update', PhysicalResourceId: `${ENDPOINT}/blog_api` });
    update.OldResourceProperties = update.ResourceProperties;
    update.ResourceProperties = {
      ...update.ResourceProperties,
      IamRoles: [
        { Arn: WEB.arn, RoleId: 'AROAZZZZZZZZZZZZZZZZZ' },
        { Arn: EVENT.arn, RoleId: EVENT.roleId },
      ],
    };
    await handler(update, context);
    expect(db.statements.slice(2)).toEqual([
      `AWS IAM REVOKE blog_api FROM '${WEB.arn}'`,
      `AWS IAM GRANT blog_api TO '${WEB.arn}'`,
    ]);
  });

  it('runs a statement again after a DSQL conflict', async () => {
    const { db, responses, handler } = setup();
    db.failOnce.add('GRANT USAGE ON SCHEMA app TO blog_api');
    await handler(event(), context);
    expect(responses[0]?.Status).toBe('SUCCESS');
    expect(db.statements).toContain('GRANT USAGE ON SCHEMA app TO blog_api');
  });

  it('answers only to an AWS endpoint over https', () => {
    expect(() => assertResponseUrl('http://x.s3.amazonaws.com/a')).toThrow();
    expect(() => assertResponseUrl('https://example.com/a')).toThrow();
    expect(() => assertResponseUrl('https://amazonaws.com.example.com/a')).toThrow();
    expect(assertResponseUrl('https://b.s3.ap-northeast-1.amazonaws.com/a').hostname).toBe(
      'b.s3.ap-northeast-1.amazonaws.com',
    );
  });
});

// 手元の PostgreSQL で SQL を確かめる。表は tools/dsql-cli の migrate で作っておく。
// DB ロール blog_api と auth_app を作るので、捨ててよい DB でだけ流す。
// AWS IAM GRANT と sys.iam_pg_role_mappings は PostgreSQL に無いので、ここだけ記録で代える
const databaseUrl = process.env.DSQL_ACCESS_TEST_DATABASE_URL;
describe.skipIf(!databaseUrl)('applyAccess on PostgreSQL', () => {
  let client: pg.Client;
  const mappings = new Map<string, Set<string>>();
  const db: Db = {
    async query(sql, params) {
      if (sql.startsWith('SELECT arn FROM sys.iam_pg_role_mappings')) {
        const role = String(params?.[0]);
        return { rows: [...(mappings.get(role) ?? [])].map((arn) => ({ arn })) as never[] };
      }
      const grant = /^AWS IAM (GRANT|REVOKE) (\w+) (?:TO|FROM) '(.+)'$/.exec(sql);
      if (grant) {
        const set = mappings.get(grant[2]!) ?? new Set();
        if (grant[1] === 'GRANT') set.add(grant[3]!);
        else set.delete(grant[3]!);
        mappings.set(grant[2]!, set);
        return { rows: [] };
      }
      return client.query(sql, params);
    },
  };
  const privilege = async (sql: string) =>
    (await client.query<{ ok: boolean }>(`SELECT ${sql} AS ok`)).rows[0]?.ok;

  beforeAll(async () => {
    client = new pg.Client({ connectionString: databaseUrl });
    await client.connect();
  });
  afterAll(async () => {
    await client.end();
  });

  it('grants each role its own schema and nothing else', async () => {
    const tables = tablesBySchema(readDsl());
    await applyAccess(db, { ...blogApi(), tables: tables.app! }, undefined, quiet);
    await applyAccess(
      db,
      {
        dbRole: 'auth_app',
        schema: 'auth',
        iamRoles: [
          {
            arn: `${PREFIX}AdminAuthWebFunctionExecutionRole-DDDD`,
            roleId: 'AROADDDDDDDDDDDDDDDDD',
          },
        ],
        tables: tables.auth!,
      },
      undefined,
      quiet,
    );
    // 2 回目は何も変えない
    await applyAccess(db, { ...blogApi(), tables: tables.app! }, blogApi(), quiet);

    expect(await privilege(`has_schema_privilege('blog_api', 'app', 'USAGE')`)).toBe(true);
    expect(
      await privilege(
        `has_table_privilege('blog_api', 'app.article_sync_states', 'INSERT, UPDATE, DELETE, SELECT')`,
      ),
    ).toBe(true);
    expect(await privilege(`has_table_privilege('blog_api', 'app.users', 'TRUNCATE')`)).toBe(false);
    expect(await privilege(`has_schema_privilege('blog_api', 'app', 'CREATE')`)).toBe(false);
    expect(await privilege(`has_schema_privilege('blog_api', 'auth', 'USAGE')`)).toBe(false);
    expect(await privilege(`has_table_privilege('blog_api', 'auth.session', 'SELECT')`)).toBe(
      false,
    );

    expect(await privilege(`has_schema_privilege('auth_app', 'auth', 'USAGE')`)).toBe(true);
    expect(
      await privilege(
        `has_table_privilege('auth_app', 'auth."rateLimit"', 'INSERT, UPDATE, DELETE, SELECT')`,
      ),
    ).toBe(true);
    expect(await privilege(`has_schema_privilege('auth_app', 'app', 'USAGE')`)).toBe(false);
    expect(await privilege(`has_table_privilege('auth_app', 'app.users', 'SELECT')`)).toBe(false);

    expect(mappings.get('blog_api')).toEqual(new Set([WEB.arn, EVENT.arn]));
  });

  it('stops before changing anything when a table is missing', async () => {
    await expect(
      applyAccess(db, { ...blogApi(), tables: ['users', 'not_migrated_yet'] }, undefined, quiet),
    ).rejects.toThrow('tables missing in app: not_migrated_yet');
  });
});
