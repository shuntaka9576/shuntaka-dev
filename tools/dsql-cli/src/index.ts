import * as fs from 'node:fs';
import { program } from 'commander';
import type pg from 'pg';
import { connect, isPostgresUrl, targetLabel } from './connection.js';
import { convertJsonlToSql } from './convert.js';
import { exportTables } from './export.js';
import { setupRole } from './grant.js';
import { DEFAULT_TABLES, importMysqldump } from './import.js';
import { dropSchema, runMigrations } from './migrate.js';

const endpointOption = [
  '-e, --endpoint <endpoint>',
  'DSQL endpoint or PostgreSQL URL (postgresql://...)',
  process.env.DSQL_CLUSTER_ENDPOINT,
] as const;

/** 接続して処理を行い、失敗したら終了コード 1 で抜ける */
async function withClient(
  endpoint: string | undefined,
  label: string,
  action: (client: pg.Client, endpoint: string) => Promise<void>,
): Promise<void> {
  if (!endpoint) {
    console.error(
      'Error: endpoint is required. Use --endpoint or set DSQL_CLUSTER_ENDPOINT env var',
    );
    process.exit(1);
  }

  console.log(`Connecting to ${targetLabel(endpoint)}: ${endpoint}`);
  let client: pg.Client | undefined;
  try {
    client = await connect(endpoint);
    console.log('Connected successfully');
    await action(client, endpoint);
  } catch (error) {
    console.error(`${label} failed:`, error);
    process.exitCode = 1;
  } finally {
    await client?.end();
  }
}

const splitList = (value: string): string[] =>
  value
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

program.name('dsql-cli').description('DSQL migration tool').version('0.1.0');

program
  .command('migrate')
  .description('Run migrations (one statement per transaction; waits for CREATE INDEX ASYNC jobs)')
  .option(...endpointOption)
  .option('-s, --sql-dir <dir>', 'Path to SQL files directory', 'dsl')
  .action(async (options) => {
    await withClient(options.endpoint, 'Migration', (client, endpoint) =>
      runMigrations(client, options.sqlDir, { isDsql: !isPostgresUrl(endpoint) }),
    );
  });

program
  .command('drop')
  .description('Drop every table in the schema and the schema itself (dry run without --yes)')
  .option(...endpointOption)
  .option('--schema <name>', 'Schema name', 'app')
  .option('--yes', 'Actually drop the tables', false)
  .action(async (options) => {
    await withClient(options.endpoint, 'Drop', (client) =>
      dropSchema(client, options.schema, { dryRun: !options.yes }),
    );
  });

program
  .command('import-mysqldump')
  .description('Load tables from a TiDB mysqldump (the 2026-12-25 dump in S3) into empty tables')
  .option(...endpointOption)
  .requiredOption('-d, --dump <path>', 'mysqldump file')
  .option('--schema <name>', 'Target schema name', 'app')
  .option(
    '-t, --tables <list>',
    'Comma-separated table list (load order)',
    DEFAULT_TABLES.join(','),
  )
  .action(async (options) => {
    if (!fs.existsSync(options.dump)) {
      console.error(`Error: dump file not found: ${options.dump}`);
      process.exit(1);
    }
    await withClient(options.endpoint, 'Import', (client) =>
      importMysqldump(client, {
        dumpPath: options.dump,
        schema: options.schema,
        tables: splitList(String(options.tables)),
      }),
    );
  });

program
  .command('grant')
  .description('Create the application role, grant DML on the schema, and map it to IAM roles')
  .option(...endpointOption)
  .option('--role <name>', 'Database role name', 'blog_api')
  .option('--schema <name>', 'Schema name', 'app')
  .option(
    '--iam-role-arn <arn>',
    'IAM role ARN to map (repeatable)',
    (value: string, previous: string[]) => [...previous, value],
    [] as string[],
  )
  .action(async (options) => {
    await withClient(options.endpoint, 'Grant', (client, endpoint) =>
      setupRole(client, {
        role: options.role,
        schema: options.schema,
        iamRoleArns: options.iamRoleArn,
        isDsql: !isPostgresUrl(endpoint),
      }),
    );
  });

program
  .command('export')
  .description('Export tables to PostgreSQL TEXT-format TSV (for TiDB LOAD DATA)')
  .option(...endpointOption)
  .option('-o, --out-dir <dir>', 'Output directory for TSV files', 'backup')
  .option('-s, --schema <name>', 'Source schema name', 'app')
  .option(
    '-t, --tables <list>',
    'Comma-separated table list (load order)',
    DEFAULT_TABLES.join(','),
  )
  .option('--page-size <n>', 'Rows per page (keyset pagination)', '1000')
  .action(async (options) => {
    const { outDir, schema, tables, pageSize } = options;
    const tableList = splitList(String(tables));
    const pageSizeNum = Number.parseInt(String(pageSize), 10);
    if (!Number.isInteger(pageSizeNum) || pageSizeNum <= 0) {
      console.error(`Error: --page-size must be a positive integer (got ${pageSize})`);
      process.exit(1);
    }

    await withClient(options.endpoint, 'Export', async (client) => {
      console.log(`Exporting ${tableList.length} tables from schema "${schema}" -> ${outDir}/`);
      await exportTables({
        client,
        schema,
        tables: tableList,
        outDir,
        pageSize: pageSizeNum,
      });
      console.log('Export completed successfully');
    });
  });

program
  .command('convert')
  .description('Convert DynamoDB JSONL to SQL INSERT statements')
  .requiredOption('-i, --input <path>', 'Input JSONL file path')
  .option('-o, --output <path>', 'Output SQL file path', 'dsl/99_seed_data.sql')
  .action(async (options) => {
    const { input, output } = options;

    if (!fs.existsSync(input)) {
      console.error(`Error: Input file not found: ${input}`);
      process.exit(1);
    }

    try {
      await convertJsonlToSql(input, output);
    } catch (error) {
      console.error('Conversion failed:', error);
      process.exit(1);
    }
  });

program.parse();
