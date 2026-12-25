import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  datetimeToTimestamptz,
  parseColumnLine,
  parseValuesList,
  readMysqldump,
} from './mysqldump.js';

/** Promise が失敗したときのメッセージを返す。成功したらテストを落とす */
async function rejectionOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('expected the promise to reject');
}

describe('parseValuesList', () => {
  test('複数行と NULL と数値を読む', () => {
    expect(parseValuesList("('a',NULL,12),('b','c',-3.5);")).toEqual([
      ['a', null, '12'],
      ['b', 'c', '-3.5'],
    ]);
  });

  test('MySQL のエスケープを戻す', () => {
    expect(parseValuesList("('it\\'s','a\\nb','c\\\\d','\\t','\\Z','x\\\"y');")).toEqual([
      ["it's", 'a\nb', 'c\\d', '\t', '\u001a', 'x"y'],
    ]);
  });

  test('文字列の中の区切り文字で切らない', () => {
    expect(parseValuesList("('a),(b;c','NULL');")).toEqual([['a),(b;c', 'NULL']]);
  });

  test("'' を ' 1 文字として読む", () => {
    expect(parseValuesList("('it''s');")).toEqual([["it's"]]);
  });

  test('日本語と絵文字をそのまま残す', () => {
    expect(parseValuesList("('記事 🎉','\\n本文');")).toEqual([['記事 🎉', '\n本文']]);
  });

  test('文が閉じていなければ止める', () => {
    expect(() => parseValuesList("('a'")).toThrow();
    expect(() => parseValuesList("('a',0x00);")).toThrow(/unsupported value/);
  });
});

describe('parseColumnLine', () => {
  test('列名と型を取り出す', () => {
    expect(parseColumnLine('  `published_at` datetime(6) DEFAULT NULL,')).toEqual({
      name: 'published_at',
      type: 'datetime(6)',
    });
    expect(parseColumnLine('  `content` longtext NOT NULL,')).toEqual({
      name: 'content',
      type: 'longtext',
    });
  });

  test('キーの定義は列ではない', () => {
    expect(parseColumnLine('  PRIMARY KEY (`article_id`),')).toBeNull();
    expect(parseColumnLine('  UNIQUE KEY `uq_tags_name` (`name`),')).toBeNull();
  });
});

describe('datetimeToTimestamptz', () => {
  test('UTC として印を付ける', () => {
    expect(datetimeToTimestamptz('2026-12-25 06:06:22.123456')).toBe(
      '2026-12-25 06:06:22.123456+00',
    );
    expect(datetimeToTimestamptz('2026-12-25 06:06:22')).toBe('2026-12-25 06:06:22+00');
    expect(datetimeToTimestamptz(null)).toBeNull();
  });

  test('想定外の形は止める', () => {
    expect(() => datetimeToTimestamptz('0000-00-00')).toThrow();
  });
});

describe('readMysqldump', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsql-cli-'));
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  const dump = (body: string) => {
    const file = path.join(dir, `${Math.random().toString(36).slice(2)}.sql`);
    fs.writeFileSync(file, body);
    return file;
  };

  const sample = [
    '-- MySQL dump 10.13',
    'CREATE TABLE `tags` (',
    '  `tag_id` char(36) NOT NULL DEFAULT (uuid()),',
    '  `name` varchar(255) NOT NULL,',
    '  `parent_tag_id` char(36) DEFAULT NULL,',
    '  PRIMARY KEY (`tag_id`) /*T![clustered_index] CLUSTERED */,',
    '  UNIQUE KEY `uq_tags_name` (`name`)',
    ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;',
    "INSERT INTO `tags` VALUES ('t1','aws',NULL),('t2','lambda','t1');",
    'CREATE TABLE `moments` (',
    '  `moment_id` char(26) NOT NULL,',
    ') ENGINE=InnoDB;',
    "INSERT INTO `moments` VALUES ('m1');",
    "INSERT INTO `tags` VALUES ('t3','snapstart','t2');",
    '-- Dump completed on 2026-12-25 15:06:35',
    '',
  ].join('\n');

  test('指定した表の列と行だけを集める', async () => {
    const tables = await readMysqldump(dump(sample), ['tags']);
    const tags = tables.get('tags');
    expect(tags?.columns.map((c) => c.name)).toEqual(['tag_id', 'name', 'parent_tag_id']);
    expect(tags?.rows).toEqual([
      ['t1', 'aws', null],
      ['t2', 'lambda', 't1'],
      ['t3', 'snapstart', 't2'],
    ]);
    expect(tables.has('moments')).toBe(false);
  });

  test('末尾の印が無いダンプは止める', async () => {
    const truncated = sample.replace(/-- Dump completed.*\n/, '');
    expect(await rejectionOf(readMysqldump(dump(truncated), ['tags']))).toMatch(/incomplete/);
  });

  test('ダンプに無い表を指定したら止める', async () => {
    expect(await rejectionOf(readMysqldump(dump(sample), ['users']))).toMatch(/not found/);
  });

  test('列の数が合わない行は止める', async () => {
    const broken = sample.replace("('t3','snapstart','t2')", "('t3','snapstart')");
    expect(await rejectionOf(readMysqldump(dump(broken), ['tags']))).toMatch(/2 values/);
  });
});
