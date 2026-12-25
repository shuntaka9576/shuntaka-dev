import type pg from 'pg';
import { assertIdentifier } from './connection.js';
import {
  type DumpTable,
  datetimeToTimestamptz,
  type MysqlValue,
  readMysqldump,
} from './mysqldump.js';

// TiDB の mysqldump を DSQL（または PostgreSQL）の app スキーマに入れる。
// 2026-12 の Phase E（TiDB → DSQL）で使う。移すのは users / tags / articles / articles_tags だけで、
// tag_article_counts は投入後に blog-api と同じ集計で作り直す。

/** 入れる順番。外部キーは無いが、読み手が追いやすいよう親から入れる */
export const DEFAULT_TABLES = ['users', 'tags', 'articles', 'articles_tags'];

// DSQL の書き込みトランザクションの上限は 3,000 行・10 MiB。大きい記事（〜400 KB）があるので、
// 行数と大きさの両方で区切る
const BATCH_MAX_ROWS = 500;
const BATCH_MAX_BYTES = 2 * 1024 * 1024;

/**
 * 公開記事 × leaf タグ × 祖先のタグで数え直す。blog-api の sync_tag_article_counts と同じ集計
 * （apps/blog-api/adapter/src/repository/articles.rs）を全利用者に対して行う
 */
const recomputeTagArticleCountsSql = (schema: string) => `
WITH RECURSIVE tag_ancestors AS (
    SELECT tag_id AS leaf_tag_id, tag_id AS anc_tag_id FROM ${schema}.tags
    UNION ALL
    SELECT ta.leaf_tag_id, t.parent_tag_id AS anc_tag_id
    FROM tag_ancestors ta
    JOIN ${schema}.tags t ON t.tag_id = ta.anc_tag_id
    WHERE t.parent_tag_id IS NOT NULL
)
INSERT INTO ${schema}.tag_article_counts (user_id, type, tag_id, article_count)
SELECT a.user_id, 'all', ta.anc_tag_id, COUNT(DISTINCT ats.article_id)
FROM ${schema}.articles a
JOIN ${schema}.articles_tags ats ON ats.article_id = a.article_id
JOIN tag_ancestors ta ON ta.leaf_tag_id = ats.tag_id
WHERE a.status = 'published'
GROUP BY a.user_id, ta.anc_tag_id`;

async function countRows(client: pg.Client, schema: string, table: string): Promise<number> {
  const { rows } = await client.query<{ n: string }>(
    `SELECT count(*) AS n FROM ${schema}.${table}`,
  );
  return Number(rows[0].n);
}

async function targetColumns(
  client: pg.Client,
  schema: string,
  table: string,
): Promise<Set<string>> {
  const { rows } = await client.query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = $1 AND table_name = $2`,
    [schema, table],
  );
  return new Set(rows.map((row) => row.column_name));
}

function convertRow(table: DumpTable, row: MysqlValue[]): MysqlValue[] {
  return row.map((value, index) =>
    table.columns[index].type.startsWith('datetime') ? datetimeToTimestamptz(value) : value,
  );
}

function rowBytes(row: MysqlValue[]): number {
  return row.reduce((sum, value) => sum + (value === null ? 0 : Buffer.byteLength(value)), 0);
}

/** 行を、DSQL の 1 トランザクションに収まる大きさの塊に分ける */
export function chunkRows(
  rows: MysqlValue[][],
  limits: { maxRows: number; maxBytes: number } = {
    maxRows: BATCH_MAX_ROWS,
    maxBytes: BATCH_MAX_BYTES,
  },
): MysqlValue[][][] {
  const chunks: MysqlValue[][][] = [];
  let current: MysqlValue[][] = [];
  let currentBytes = 0;
  for (const row of rows) {
    const bytes = rowBytes(row);
    if (
      current.length > 0 &&
      (current.length >= limits.maxRows || currentBytes + bytes > limits.maxBytes)
    ) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(row);
    currentBytes += bytes;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

async function insertChunk(
  client: pg.Client,
  schema: string,
  table: string,
  columns: string[],
  rows: MysqlValue[][],
): Promise<void> {
  const params: MysqlValue[] = [];
  const tuples = rows.map((row) => {
    const placeholders = row.map((value) => {
      params.push(value);
      return `$${params.length}`;
    });
    return `(${placeholders.join(', ')})`;
  });
  const sql = `INSERT INTO ${schema}.${table} (${columns.join(', ')}) VALUES ${tuples.join(', ')}`;

  await client.query('BEGIN');
  try {
    await client.query(sql, params);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

export async function importMysqldump(
  client: pg.Client,
  options: { dumpPath: string; schema: string; tables: string[] },
): Promise<void> {
  const { dumpPath, schema, tables } = options;
  assertIdentifier(schema, 'schema name');
  for (const table of tables) assertIdentifier(table, 'table name');

  console.log(`Reading ${dumpPath}`);
  const dump = await readMysqldump(dumpPath, tables);

  // 入れ直しの事故（二重投入）を防ぐため、空の表にだけ入れる
  const recount = tables.includes('articles') && tables.includes('articles_tags');
  for (const table of recount ? [...tables, 'tag_article_counts'] : tables) {
    const existing = await countRows(client, schema, table);
    if (existing > 0) {
      throw new Error(
        `${schema}.${table} already has ${existing} rows. Drop and migrate the schema first.`,
      );
    }
  }

  for (const table of tables) {
    const data = dump.get(table);
    if (!data) throw new Error(`table ${table} was not read from the dump`);

    const columns = data.columns.map((column) => column.name);
    const available = await targetColumns(client, schema, table);
    for (const column of columns) {
      assertIdentifier(column, 'column name');
      if (!available.has(column)) {
        throw new Error(`${schema}.${table} has no column ${column} (found in the dump)`);
      }
    }

    const rows = data.rows.map((row) => convertRow(data, row));
    const chunks = chunkRows(rows);
    for (const [index, chunk] of chunks.entries()) {
      await insertChunk(client, schema, table, columns, chunk);
      console.log(`  ${table}: chunk ${index + 1}/${chunks.length} (${chunk.length} rows)`);
    }
  }

  if (recount) {
    console.log('Recomputing tag_article_counts');
    await client.query('BEGIN');
    try {
      await client.query(recomputeTagArticleCountsSql(schema));
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  }

  console.log('\nRow counts (dump -> target)');
  let mismatch = false;
  for (const table of tables) {
    const expected = dump.get(table)?.rows.length ?? 0;
    const actual = await countRows(client, schema, table);
    if (expected !== actual) mismatch = true;
    console.log(
      `  ${table.padEnd(20)} ${String(expected).padStart(6)} -> ${String(actual).padStart(6)}${expected === actual ? '' : '  MISMATCH'}`,
    );
  }
  if (recount) {
    console.log(
      `  ${'tag_article_counts'.padEnd(20)} ${'-'.padStart(6)} -> ${String(await countRows(client, schema, 'tag_article_counts')).padStart(6)}`,
    );
  }
  if (mismatch) {
    throw new Error('row counts do not match');
  }
  console.log('Import completed successfully');
}
