import * as fs from 'node:fs';
import * as path from 'node:path';
import type pg from 'pg';
import { assertIdentifier } from './connection.js';

/**
 * SQL ファイルを 1 文ずつに分ける。
 * DSQL は 1 トランザクションに DDL を 1 文しか置けず、複数の文を 1 回の query で送ると
 * 暗黙の 1 トランザクションになって失敗するため。`--` の行コメントを除き、行末の `;` で区切る
 * （DDL の中に `;` を含む文字列を書かない前提）。
 */
export function splitStatements(sql: string): string[] {
  const withoutComments = sql
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n');
  return withoutComments
    .split(/;\s*(?:\n|$)/)
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

/** ローカルの PostgreSQL には CREATE INDEX ASYNC が無いので、通常の CREATE INDEX にする */
export function toPlainPostgres(statement: string): string {
  return statement.replace(/\bINDEX\s+ASYNC\b/i, 'INDEX');
}

function getSqlFiles(sqlDir: string): string[] {
  return fs
    .readdirSync(sqlDir)
    .filter((file) => file.endsWith('.sql'))
    .sort()
    .map((file) => path.join(sqlDir, file));
}

export async function runMigrations(
  client: pg.Client,
  sqlDir: string,
  options: { isDsql: boolean },
): Promise<void> {
  const sqlFiles = getSqlFiles(sqlDir);
  if (sqlFiles.length === 0) {
    console.log(`No SQL files found in ${sqlDir}`);
    return;
  }

  console.log(`Found ${sqlFiles.length} SQL files`);
  for (const filePath of sqlFiles) {
    const fileName = path.basename(filePath);
    const statements = splitStatements(fs.readFileSync(filePath, 'utf-8'));
    console.log(`Executing: ${fileName} (${statements.length} statements)`);

    for (const raw of statements) {
      const statement = options.isDsql ? raw : toPlainPostgres(raw);
      const result = await client.query(statement);
      // CREATE INDEX ASYNC は job_id を返す。次の文（や投入）が索引を前提にできるよう、終わるまで待つ
      const jobId = result.rows?.[0]?.job_id;
      if (options.isDsql && typeof jobId === 'string') {
        console.log(`  Waiting for job ${jobId}`);
        // sys.wait_for_job はプロシージャ。失敗しても戻るので、終わったあとに状態を確かめる
        await client.query('CALL sys.wait_for_job($1)', [jobId]);
        const job = await client.query<{ status: string }>(
          'SELECT status FROM sys.jobs WHERE job_id = $1',
          [jobId],
        );
        const status = job.rows[0]?.status;
        if (status !== 'completed') {
          throw new Error(`async job ${jobId} ended with status ${status ?? 'unknown'}`);
        }
      }
    }
    console.log(`  Done: ${fileName}`);
  }
  console.log('All migrations completed successfully');
}

/**
 * スキーマの表をすべて消し、スキーマも消す。
 * DSQL で DROP SCHEMA ... CASCADE に頼らず、表を 1 つずつ消す（1 トランザクションに DDL は 1 文）。
 * dryRun のときは消す対象を表示するだけにする。
 */
export async function dropSchema(
  client: pg.Client,
  schema: string,
  options: { dryRun: boolean },
): Promise<void> {
  assertIdentifier(schema, 'schema name');

  const { rows } = await client.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = $1 AND table_type = 'BASE TABLE'
     ORDER BY table_name`,
    [schema],
  );
  const tables = rows.map((row) => row.table_name);

  if (options.dryRun) {
    console.log(`Would drop ${tables.length} tables in schema ${schema}: ${tables.join(', ')}`);
    console.log('Re-run with --yes to drop them.');
    return;
  }

  for (const table of tables) {
    assertIdentifier(table, 'table name');
    console.log(`Dropping table ${schema}.${table}`);
    await client.query(`DROP TABLE IF EXISTS ${schema}.${table}`);
  }
  console.log(`Dropping schema ${schema}`);
  await client.query(`DROP SCHEMA IF EXISTS ${schema}`);
  console.log('Schema dropped successfully');
}
