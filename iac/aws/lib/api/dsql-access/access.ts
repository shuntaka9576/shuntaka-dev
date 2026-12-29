// DSQL の DB ロールと、その権限と、IAM ロールとの対応付けを揃える。main スタックの custom resource
// （DsqlAccessConstruct）の Lambda が、デプロイのたびに admin で流す。手で GRANT はしない。
//
// ここは SQL を組み立てて流すだけで、接続や CloudFormation とのやり取りは handler.ts が持つ。
// 表を作る DDL（tools/dsql-cli の migrate）は先に流しておく。あるはずの表が無ければ、何も変えずに止める。

/** DB ロールと、読み書きを許すスキーマ。ここに無い組み合わせは、custom resource から渡されても断る */
export const ROLE_SCHEMAS = { blog_api: 'app', auth_app: 'auth' } as const;
export type DbRoleName = keyof typeof ROLE_SCHEMAS;

/** スキーマの表に許す権限。どちらのロールも表を読み書きするだけで、DDL は持たない */
const TABLE_PRIVILEGES = 'SELECT, INSERT, UPDATE, DELETE';

export type IamRole = { arn: string; roleId: string };

export type RoleAccess = {
  dbRole: DbRoleName;
  schema: string;
  /** DB ロールに対応付ける IAM ロール。これ以外の対応付けは外す */
  iamRoles: IamRole[];
  /** スキーマにあるはずの表（tools/dsql-cli/dsl の CREATE TABLE から読む） */
  tables: string[];
};

export type Db = {
  query<R extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: R[] }>;
};

const ROLE_ARN = /^arn:aws:iam::\d{12}:role\/[\w+=,.@/-]+$/;
const ROLE_ID = /^AROA[A-Z0-9]{16,}$/;
const TABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

const isRoleName = (value: unknown): value is DbRoleName =>
  typeof value === 'string' && Object.hasOwn(ROLE_SCHEMAS, value);

/**
 * custom resource の properties を読む。CloudFormation から来た値なので、形と中身を確かめる。
 * IAM ロールは、このスタックが作ったもの（ARN が allowedRoleArnPrefix で始まる）に限る
 */
export function parseAccess(
  properties: Record<string, unknown>,
  allowedRoleArnPrefix: string,
): RoleAccess {
  // 環境変数が空だと、どの ARN も通ってしまう
  if (!/^arn:aws:iam::\d{12}:role\/\S+$/.test(allowedRoleArnPrefix)) {
    throw new Error('the allowed IAM role ARN prefix is not set');
  }
  const { DbRole, Schema, IamRoles, Tables } = properties;
  if (!isRoleName(DbRole)) throw new Error(`unknown database role: ${String(DbRole)}`);
  if (Schema !== ROLE_SCHEMAS[DbRole]) {
    throw new Error(`${DbRole} may only use the ${ROLE_SCHEMAS[DbRole]} schema`);
  }
  if (!Array.isArray(IamRoles) || IamRoles.length === 0) {
    throw new Error('IamRoles must list at least one IAM role');
  }
  const iamRoles = IamRoles.map((role: unknown) => {
    const { Arn, RoleId } = (role ?? {}) as Record<string, unknown>;
    if (typeof Arn !== 'string' || !ROLE_ARN.test(Arn) || !Arn.startsWith(allowedRoleArnPrefix)) {
      throw new Error(`IAM role not allowed: ${String(Arn)}`);
    }
    if (typeof RoleId !== 'string' || !ROLE_ID.test(RoleId)) {
      throw new Error(`invalid IAM role id for ${Arn}`);
    }
    return { arn: Arn, roleId: RoleId };
  });
  if (!Array.isArray(Tables) || Tables.length === 0) {
    throw new Error('Tables must list at least one table');
  }
  const tables = Tables.map((table: unknown) => {
    if (typeof table !== 'string' || !TABLE_NAME.test(table)) {
      throw new Error(`invalid table name: ${String(table)}`);
    }
    return table;
  });
  return { dbRole: DbRole, schema: ROLE_SCHEMAS[DbRole], iamRoles, tables };
}

/**
 * DB ロールを作り、スキーマと表の権限を与え、IAM ロールとの対応付けを access のとおりにする。
 * 何度流しても同じ結果になる。previous は更新の前の値で、同じ ARN の IAM ロールが作り直されたこと
 * （ロール ID が変わったこと）を知るのに使う
 */
export async function applyAccess(
  db: Db,
  access: RoleAccess,
  previous?: RoleAccess,
  log: (message: string) => void = console.log,
): Promise<void> {
  // 識別子はバインド変数にできないので、ここで許した名前だけを SQL に埋める
  const role = access.dbRole;
  const schema = ROLE_SCHEMAS[role];
  if (access.schema !== schema) throw new Error(`${role} may only use the ${schema} schema`);

  // migrate の前なら、何も変えずに止める（デプロイは失敗し、CloudFormation が元に戻す）
  const schemas = await db.query('SELECT 1 FROM pg_namespace WHERE nspname = $1', [schema]);
  if (schemas.rows.length === 0) {
    throw new Error(`schema ${schema} does not exist: run dsql-cli migrate before deploying`);
  }
  const existing = await db.query<{ tablename: string }>(
    'SELECT tablename FROM pg_tables WHERE schemaname = $1',
    [schema],
  );
  const present = new Set(existing.rows.map((row) => row.tablename));
  const missing = access.tables.filter((table) => !present.has(table));
  if (missing.length > 0) {
    throw new Error(
      `tables missing in ${schema}: ${missing.join(', ')}: run dsql-cli migrate before deploying`,
    );
  }

  const roles = await db.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]);
  if (roles.rows.length === 0) {
    log(`CREATE ROLE ${role} WITH LOGIN`);
    await db.query(`CREATE ROLE ${role} WITH LOGIN`);
  }
  // ON ALL TABLES は流した時点の表にしか付かない。表を足すと properties の Tables が変わり、
  // 次のデプロイでここがまた流れる
  log(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
  await db.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
  log(`GRANT ${TABLE_PRIVILEGES} ON ALL TABLES IN SCHEMA ${schema} TO ${role}`);
  await db.query(`GRANT ${TABLE_PRIVILEGES} ON ALL TABLES IN SCHEMA ${schema} TO ${role}`);

  const mapped = new Set(
    (
      await db.query<{ arn: string }>(
        'SELECT arn FROM sys.iam_pg_role_mappings WHERE pg_role_name = $1',
        [role],
      )
    ).rows.map((row) => row.arn),
  );
  const previousIds = new Map((previous?.iamRoles ?? []).map((r) => [r.arn, r.roleId]));
  const wanted = new Set(access.iamRoles.map((r) => r.arn));

  // 先に付けてから外す。付け替えの途中で、どの関数も繋げない時間を作らない
  for (const { arn, roleId } of access.iamRoles) {
    // ARN は parseAccess で形を確かめている。AWS IAM GRANT はバインド変数を受け付けない
    const before = previousIds.get(arn);
    if (mapped.has(arn) && before !== undefined && before !== roleId) {
      // 同じ名前で作り直した IAM ロール。古いロールへの対応付けを外してから付け直す
      log(`AWS IAM REVOKE ${role} FROM '${arn}' (the IAM role was recreated)`);
      await db.query(`AWS IAM REVOKE ${role} FROM '${arn}'`);
      mapped.delete(arn);
    }
    if (!mapped.has(arn)) {
      log(`AWS IAM GRANT ${role} TO '${arn}'`);
      await db.query(`AWS IAM GRANT ${role} TO '${arn}'`);
    }
  }
  for (const arn of mapped) {
    if (wanted.has(arn)) continue;
    if (!ROLE_ARN.test(arn)) throw new Error(`unexpected ARN in sys.iam_pg_role_mappings: ${arn}`);
    log(`AWS IAM REVOKE ${role} FROM '${arn}' (not managed by this stack)`);
    await db.query(`AWS IAM REVOKE ${role} FROM '${arn}'`);
  }
}

/**
 * tools/dsql-cli/dsl の SQL から、スキーマごとの表の名前を読む。custom resource の Tables に渡し、
 * migrate の前のデプロイを止めるのと、表を足したときに GRANT を流し直させるのに使う
 */
export function tablesBySchema(sqlFiles: string[]): Record<string, string[]> {
  const tables: Record<string, string[]> = {};
  const createTable =
    /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?("?)([A-Za-z_]\w*)\1\.("?)([A-Za-z_]\w*)\3/gi;
  for (const sql of sqlFiles) {
    // 行コメントの中の CREATE TABLE は数えない
    const code = sql.replace(/--.*$/gm, '');
    for (const match of code.matchAll(createTable)) {
      const [, , schema, , table] = match;
      if (schema === undefined || table === undefined) continue;
      (tables[schema] ??= []).push(table);
    }
  }
  for (const list of Object.values(tables)) list.sort();
  return tables;
}
