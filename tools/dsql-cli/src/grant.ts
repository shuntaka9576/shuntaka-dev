import type pg from 'pg';
import { assertIdentifier } from './connection.js';

// blog-api が使う DB のロールを作り、スキーマの表に読み書きの権限を与え、Lambda の IAM ロールに紐付ける。
// DSQL は admin 以外のロールで繋ぐとき、IAM の dsql:DbConnect と、DB 側の
// `AWS IAM GRANT <role> TO '<IAM ロールの ARN>'` の両方が要る。
// 紐付けは IAM ロールの実体（principal id）に結ばれるので、IAM ロールを作り直したら付け直す。

const IAM_ROLE_ARN = /^arn:aws:iam::\d{12}:role\/[\w+=,.@/-]+$/;

export function assertIamRoleArn(arn: string): void {
  if (!IAM_ROLE_ARN.test(arn)) {
    throw new Error(`invalid IAM role ARN: ${arn}`);
  }
}

export async function setupRole(
  client: pg.Client,
  options: { role: string; schema: string; iamRoleArns: string[]; isDsql: boolean },
): Promise<void> {
  const { role, schema, iamRoleArns, isDsql } = options;
  assertIdentifier(role, 'role name');
  assertIdentifier(schema, 'schema name');
  for (const arn of iamRoleArns) assertIamRoleArn(arn);

  // DSQL は 1 トランザクションに DDL / DCL を 1 文しか置けないので、1 文ずつ流す
  const exists = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]);
  if (exists.rowCount === 0) {
    console.log(`Creating role ${role}`);
    await client.query(`CREATE ROLE ${role} WITH LOGIN`);
  } else {
    console.log(`Role ${role} already exists`);
  }

  console.log(`Granting USAGE on schema ${schema} and DML on its tables to ${role}`);
  await client.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
  await client.query(
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${schema} TO ${role}`,
  );

  if (!isDsql) {
    if (iamRoleArns.length > 0) console.log('Skipping IAM role mapping (not DSQL)');
    return;
  }

  const { rows } = await client.query<{ arn: string }>(
    'SELECT arn FROM sys.iam_pg_role_mappings WHERE pg_role_name = $1',
    [role],
  );
  const mapped = new Set(rows.map((row) => row.arn));
  for (const arn of iamRoleArns) {
    if (mapped.has(arn)) {
      console.log(`Already mapped: ${arn}`);
      continue;
    }
    console.log(`Mapping ${role} to ${arn}`);
    // ARN は上で形を確かめている。AWS IAM GRANT はバインド変数を受け付けない
    await client.query(`AWS IAM GRANT ${role} TO '${arn}'`);
  }

  const after = await client.query<{ arn: string }>(
    'SELECT arn FROM sys.iam_pg_role_mappings WHERE pg_role_name = $1 ORDER BY arn',
    [role],
  );
  console.log(`IAM roles mapped to ${role}:`);
  for (const row of after.rows) console.log(`  ${row.arn}`);
}
