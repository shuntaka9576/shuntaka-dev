import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';
import { buildSync } from 'esbuild';
import { type DbRoleName, ROLE_SCHEMAS, tablesBySchema } from './dsql-access/access.js';

const handlerDir = fileURLToPath(new URL('./dsql-access/', import.meta.url));
const repoRoot = path.resolve(handlerDir, '../../../../..');
const iacPackage = JSON.parse(
  fs.readFileSync(path.resolve(handlerDir, '../../../package.json'), 'utf8'),
) as { devDependencies: Record<string, string> };

/** 表を作る DDL。migrate が流すものと同じファイルを読む */
const defaultDslDir = path.join(repoRoot, 'tools/dsql-cli/dsl');

/**
 * custom resource が流す内容（access.ts）を変えたら上げる。properties が変わらないと
 * CloudFormation は custom resource を呼ばないため
 */
const ACCESS_VERSION = '1';

export type DsqlRoleAccessProps = {
  /** DB ロール。スキーマは ROLE_SCHEMAS で決まる */
  dbRole: DbRoleName;
  /** DB ロールで繋ぐ関数の実行ロール。これ以外の IAM ロールとの対応付けは外す */
  iamRoles: iam.IRole[];
};

/**
 * DSQL の DB ロール（blog_api、auth_app）と、そのスキーマと表の権限、IAM ロールとの対応付け
 * （AWS IAM GRANT）を CloudFormation の custom resource で持つ。手で GRANT はしない。
 *
 * custom resource の Lambda だけが、クラスタに admin で繋ぐ権限（dsql:DbConnectAdmin）を持つ。
 * 表を作る DDL（tools/dsql-cli の migrate）はデプロイの前に人が流す。あるはずの表が無ければ
 * custom resource が失敗し、デプロイは元に戻る
 */
export class DsqlAccessConstruct extends Construct {
  public readonly handler: lambda.Function;

  constructor(
    scope: Construct,
    id: string,
    props: {
      clusterEndpoint: string;
      clusterArn: string;
      roles: DsqlRoleAccessProps[];
      /** テスト用。既定は tools/dsql-cli/dsl */
      dslDir?: string;
    },
  ) {
    super(scope, id);
    const stack = cdk.Stack.of(this);

    const dslDir = props.dslDir ?? defaultDslDir;
    const tables = tablesBySchema(
      fs
        .readdirSync(dslDir)
        .filter((file) => file.endsWith('.sql'))
        .sort()
        .map((file) => fs.readFileSync(path.join(dslDir, file), 'utf8')),
    );

    const logGroup = new logs.LogGroup(this, 'Logs', {
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const role = new iam.Role(this, 'HandlerRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: 'Grants the DSQL database roles and maps them to IAM roles (admin)',
    });
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
        resources: [logGroup.logGroupArn],
      }),
    );
    // このスタックで admin として繋げるのは、この Lambda だけ
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ['dsql:DbConnectAdmin'],
        resources: [props.clusterArn],
      }),
    );

    this.handler = new lambda.Function(this, 'Handler', {
      description: 'Custom resource: DSQL database roles, grants and IAM role mappings',
      runtime: lambda.Runtime.NODEJS_24_X,
      architecture: lambda.Architecture.ARM_64,
      role,
      logGroup,
      handler: 'index.handler',
      memorySize: 256,
      timeout: cdk.Duration.minutes(5),
      code: lambda.Code.fromAsset(handlerDir, {
        // ハッシュはソースと、同梱する依存の版から取る。esbuild の出力は置き場所のパスを含みうるため使わない
        assetHashType: cdk.AssetHashType.CUSTOM,
        assetHash: cdk.FileSystem.fingerprint(handlerDir, {
          extraHash: JSON.stringify([
            iacPackage.devDependencies['pg'],
            iacPackage.devDependencies['@aws-sdk/dsql-signer'],
            iacPackage.devDependencies['esbuild'],
          ]),
        }),
        bundling: {
          // local の bundling だけを使う。イメージは CDK の型を満たすためだけに指定する
          image: cdk.DockerImage.fromRegistry('public.ecr.aws/docker/library/node:24'),
          local: {
            tryBundle(outputDir) {
              buildSync({
                entryPoints: [path.join(handlerDir, 'handler.ts')],
                outfile: path.join(outputDir, 'index.js'),
                bundle: true,
                platform: 'node',
                target: 'node24',
                format: 'cjs',
                // pg の任意の native 版は使わない
                external: ['pg-native'],
                legalComments: 'none',
                logLevel: 'warning',
              });
              return true;
            },
          },
        },
      }),
      environment: {
        CLUSTER_ENDPOINT: props.clusterEndpoint,
        // 対応付けてよいのは、このスタックが作った IAM ロール（名前がスタック名で始まる）だけ
        ALLOWED_ROLE_ARN_PREFIX: `arn:${stack.partition}:iam::${stack.account}:role/${stack.stackName}-`,
      },
    });

    for (const access of props.roles) {
      const schema = ROLE_SCHEMAS[access.dbRole];
      const schemaTables = tables[schema];
      if (!schemaTables?.length) {
        throw new Error(`no CREATE TABLE for schema ${schema} in ${dslDir}`);
      }
      new cdk.CustomResource(this, `${pascalCase(access.dbRole)}Access`, {
        serviceToken: this.handler.functionArn,
        resourceType: 'Custom::DsqlRoleAccess',
        properties: {
          Version: ACCESS_VERSION,
          ClusterEndpoint: props.clusterEndpoint,
          DbRole: access.dbRole,
          Schema: schema,
          IamRoles: access.iamRoles.map((iamRole) => ({
            Arn: iamRole.roleArn,
            RoleId: roleIdOf(iamRole),
          })),
          Tables: schemaTables,
        },
      });
    }
  }
}

const pascalCase = (name: string): string =>
  name
    .split('_')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');

/** IAM ロールの中の ID。同じ名前で作り直したロールを見分けるのに使う */
function roleIdOf(role: iam.IRole): string {
  if (role instanceof iam.Role) return role.roleId;
  throw new Error(`${role.node.path}: only roles created in this app can be mapped`);
}
