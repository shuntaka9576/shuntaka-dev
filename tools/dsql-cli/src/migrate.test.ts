import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { assertIamRoleArn } from './grant.js';
import { chunkRows } from './import.js';
import { splitStatements, toPlainPostgres } from './migrate.js';

describe('splitStatements', () => {
  test('行コメントを除き、行末の ; で区切る', () => {
    const sql = [
      '-- comment; with semicolon',
      'CREATE INDEX ASYNC a ON t (x);',
      '',
      'CREATE INDEX ASYNC b',
      '  ON t (y);',
    ].join('\n');
    expect(splitStatements(sql)).toEqual([
      'CREATE INDEX ASYNC a ON t (x)',
      'CREATE INDEX ASYNC b\n  ON t (y)',
    ]);
  });

  test('dsl/ の各ファイルは DSQL に流せる形（索引以外は 1 ファイル 1 文）', () => {
    const dir = path.join(import.meta.dir, '..', 'dsl');
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.sql'))) {
      const statements = splitStatements(fs.readFileSync(path.join(dir, file), 'utf-8'));
      expect(statements.length).toBeGreaterThan(0);
      if (!file.includes('indexes')) expect(statements.length).toBe(1);
      for (const statement of statements) expect(statement).not.toContain(';');
    }
  });
});

describe('toPlainPostgres', () => {
  test('ASYNC を外す', () => {
    expect(toPlainPostgres('CREATE INDEX ASYNC IF NOT EXISTS i ON app.t (x)')).toBe(
      'CREATE INDEX IF NOT EXISTS i ON app.t (x)',
    );
    expect(toPlainPostgres('CREATE TABLE app.t (x int)')).toBe('CREATE TABLE app.t (x int)');
  });
});

describe('chunkRows', () => {
  test('行数の上限で区切る', () => {
    const rows = Array.from({ length: 5 }, (_, i) => [String(i)]);
    expect(chunkRows(rows, { maxRows: 2, maxBytes: 1024 }).map((c) => c.length)).toEqual([2, 2, 1]);
  });

  test('大きさの上限で区切り、上限を超える 1 行も 1 つの塊にする', () => {
    const rows = [['a'.repeat(6)], ['b'.repeat(3)], ['c'.repeat(20)], [null]];
    expect(chunkRows(rows, { maxRows: 10, maxBytes: 10 }).map((c) => c.length)).toEqual([2, 1, 1]);
  });

  test('空なら空', () => {
    expect(chunkRows([], { maxRows: 10, maxBytes: 10 })).toEqual([]);
  });
});

describe('assertIamRoleArn', () => {
  test('IAM ロールの ARN だけを通す', () => {
    expect(() =>
      assertIamRoleArn('arn:aws:iam::123456789012:role/d-st-main-BlogAPIRole-AbC123'),
    ).not.toThrow();
    expect(() => assertIamRoleArn("arn:aws:iam::123456789012:role/x'; DROP TABLE t; --")).toThrow();
    expect(() => assertIamRoleArn('arn:aws:iam::123456789012:user/someone')).toThrow();
  });
});
