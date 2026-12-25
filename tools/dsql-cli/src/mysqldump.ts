import * as fs from 'node:fs';
import * as readline from 'node:readline';

// mysqldump（旧 TiDB の scripts/dump-tidb.sh が出した SQL）から、指定した表の列と行を取り出す。
// mysqldump は 1 つの INSERT 文を 1 行に書き（文字列中の改行は \n にエスケープされる）、
// 列名を省いた `INSERT INTO `t` VALUES (...),(...);` の形にする。列の順番は同じダンプの
// CREATE TABLE から取る（ALTER TABLE で足した列も、ダンプの CREATE TABLE では正しい位置に出る）。

export type MysqlValue = string | null;

export type DumpColumn = {
  name: string;
  /** CREATE TABLE に書かれた型（小文字。例: char(36), datetime(6), longtext） */
  type: string;
};

export type DumpTable = {
  columns: DumpColumn[];
  rows: MysqlValue[][];
};

const ESCAPES: Record<string, string> = {
  '0': '\u0000',
  "'": "'",
  '"': '"',
  b: '\b',
  n: '\n',
  r: '\r',
  t: '\t',
  Z: '\u001a',
  '\\': '\\',
};

/**
 * `VALUES` より後ろ（`(...),(...);`）を行の配列にする。
 * 文字列は MySQL のエスケープ（\0 \' \" \b \n \r \t \Z \\）を戻す。数値は文字列のまま返し、NULL は null にする。
 */
export function parseValuesList(input: string): MysqlValue[][] {
  const rows: MysqlValue[][] = [];
  let i = 0;

  const skipSpaces = () => {
    while (i < input.length && /\s/.test(input[i])) i++;
  };

  const fail = (message: string): never => {
    const context = input.slice(Math.max(0, i - 20), i + 20);
    throw new Error(`${message} at offset ${i}: ...${context}...`);
  };

  const parseString = (): string => {
    // 開きの ' は呼び出し側で確認済み
    i++;
    let out = '';
    while (i < input.length) {
      const ch = input[i];
      if (ch === '\\') {
        const next = input[i + 1];
        if (next === undefined) fail('unterminated escape');
        // MySQL は知らないエスケープの \ を捨てて次の文字を残す
        out += ESCAPES[next] ?? next;
        i += 2;
        continue;
      }
      if (ch === "'") {
        // '' は ' 1 文字（mysqldump は出さないが、SQL として正しいので受け付ける）
        if (input[i + 1] === "'") {
          out += "'";
          i += 2;
          continue;
        }
        i++;
        return out;
      }
      out += ch;
      i++;
    }
    return fail('unterminated string');
  };

  const parseValue = (): MysqlValue => {
    skipSpaces();
    if (input[i] === "'") return parseString();
    if (input.startsWith('NULL', i)) {
      i += 4;
      return null;
    }
    // 0x00 のような 16 進を数値の 0 と読まないよう、直後に英数字が続くものは数値にしない
    const match = /^-?\d+(\.\d+)?([eE][+-]?\d+)?(?![0-9A-Za-z_])/.exec(input.slice(i, i + 64));
    if (match) {
      i += match[0].length;
      return match[0];
    }
    // _binary '...' や 0x... は移す表に無い。来たら黙って壊さずに止める
    return fail('unsupported value');
  };

  skipSpaces();
  while (i < input.length) {
    if (input[i] !== '(') fail("expected '('");
    i++;
    const row: MysqlValue[] = [];
    for (;;) {
      row.push(parseValue());
      skipSpaces();
      if (input[i] === ',') {
        i++;
        continue;
      }
      if (input[i] === ')') {
        i++;
        break;
      }
      fail("expected ',' or ')'");
    }
    rows.push(row);
    skipSpaces();
    if (input[i] === ',') {
      i++;
      skipSpaces();
      continue;
    }
    if (input[i] === ';') {
      i++;
      skipSpaces();
      if (i < input.length) fail('unexpected text after statement');
      break;
    }
    fail("expected ',' or ';'");
  }
  return rows;
}

/** CREATE TABLE の 1 行（`  `col` type ...,`）から列を取り出す。列の定義でなければ null */
export function parseColumnLine(line: string): DumpColumn | null {
  const match = /^\s*`([^`]+)`\s+([a-z]+(?:\([^)]*\))?)/i.exec(line);
  if (!match) return null;
  return { name: match[1], type: match[2].toLowerCase() };
}

/** ダンプを 1 行ずつ読み、指定した表の列と行を集める */
export async function readMysqldump(
  dumpPath: string,
  tables: string[],
): Promise<Map<string, DumpTable>> {
  const wanted = new Set(tables);
  const result = new Map<string, DumpTable>();
  for (const table of tables) {
    result.set(table, { columns: [], rows: [] });
  }

  const reader = readline.createInterface({
    input: fs.createReadStream(dumpPath, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });

  let currentCreate: string | null = null;
  let completed = false;

  for await (const line of reader) {
    if (line.startsWith('-- Dump completed')) {
      completed = true;
      continue;
    }

    const create = /^CREATE TABLE `([^`]+)` \($/.exec(line);
    if (create) {
      currentCreate = wanted.has(create[1]) ? create[1] : null;
      continue;
    }
    if (currentCreate !== null) {
      if (line.startsWith(')')) {
        currentCreate = null;
        continue;
      }
      const column = parseColumnLine(line);
      if (column) result.get(currentCreate)?.columns.push(column);
      continue;
    }

    const insert = /^INSERT INTO `([^`]+)` VALUES /.exec(line);
    if (insert && wanted.has(insert[1])) {
      const table = result.get(insert[1]);
      if (!table) continue;
      if (table.columns.length === 0) {
        throw new Error(`INSERT for ${insert[1]} appeared before its CREATE TABLE`);
      }
      const rows = parseValuesList(line.slice(insert[0].length));
      for (const row of rows) {
        if (row.length !== table.columns.length) {
          throw new Error(
            `${insert[1]}: row has ${row.length} values but the table has ${table.columns.length} columns`,
          );
        }
        table.rows.push(row);
      }
    }
  }

  // 旧 dump-tidb.sh と同じく、末尾の印が無いダンプは途中で切れたものとして扱う
  if (!completed) {
    throw new Error(`dump seems incomplete (no '-- Dump completed' footer): ${dumpPath}`);
  }
  for (const [name, table] of result) {
    if (table.columns.length === 0) {
      throw new Error(`table ${name} was not found in the dump`);
    }
  }
  return result;
}

/**
 * TiDB の DATETIME（タイムゾーンなし）を timestamptz に入れられる文字列にする。
 * TiDB は UTC で運用しており、ダンプも SET TIME_ZONE='+00:00' で取っているので、値は UTC として読む。
 */
export function datetimeToTimestamptz(value: MysqlValue): MysqlValue {
  if (value === null) return null;
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?$/.test(value)) {
    throw new Error(`unexpected DATETIME value: ${value}`);
  }
  return `${value}+00`;
}
