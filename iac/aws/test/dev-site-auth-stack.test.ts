import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { AwsSolutionsChecks } from 'cdk-nag';
import { DevSiteAuthStack } from '../lib/api/dev-site-auth-stack.js';
import { devViewerCode } from '../lib/api/dev-site-auth.js';

function makeStack(app = new cdk.App()) {
  return new DevSiteAuthStack(app, 'd-st-site-auth', {
    env: { account: '123456789012', region: 'ap-northeast-1' },
  });
}

const app = new cdk.App();
const template = Template.fromStack(makeStack(app));
const roles = ['viewer', 'web', 'mcp'];
const secrets = template.findResources('AWS::SecretsManager::Secret');
const [bucket] = Object.keys(template.findResources('AWS::S3::Bucket'));
const [store] = Object.keys(template.findResources('AWS::CloudFront::KeyValueStore'));
const [writer] = Object.values(template.findResources('AWS::Lambda::Function')).filter(
  (resource) => resource.Properties.Environment?.Variables?.VIEWER,
);

it('初回に3用途の認証情報を生成し、同じ構成の再デプロイでは設定を変更しない', () => {
  const stack = makeStack();
  expect(
    new AwsSolutionsChecks(undefined, { verbose: true }).validateScope(stack).violations,
  ).toEqual([]);
  expect(Template.fromStack(stack).toJSON()).toEqual(template.toJSON());
  template.resourceCountIs('AWS::SecretsManager::Secret', 3);
  for (const role of roles) {
    const { Ref } = writer.Properties.Environment.Variables[role.toUpperCase()];
    expect(secrets[Ref].Properties).toEqual({
      Name: '/dev/shuntaka/site-auth/' + role,
      GenerateSecretString: {
        PasswordLength: 40,
        ExcludePunctuation: true,
        ...(role === 'viewer' && {
          GenerateStringKey: 'password',
          SecretStringTemplate: JSON.stringify({ username: 'viewer' }),
        }),
      },
    });
    expect(secrets[Ref].DeletionPolicy).toBe('RetainExceptOnCreate');
  }
  template.resourceCountIs('AWS::SSM::Parameter', 2);
  template.hasResourceProperties('AWS::SSM::Parameter', {
    Name: '/dev/shuntaka/site-auth/store-arn',
    Value: { 'Fn::GetAtt': [store, 'Arn'] },
  });
  template.hasResourceProperties('AWS::SSM::Parameter', {
    Name: '/dev/shuntaka/site-auth/mcp-secret-arn',
    Value: writer.Properties.Environment.Variables.MCP,
  });
});

it('初期データの作成後にストアを作る。書き込み先は非公開バケット内の1ファイルに限定', () => {
  const [trigger] = Object.keys(template.findResources('Custom::Trigger'));
  template.hasResourceProperties('Custom::Trigger', {
    ExecuteOnHandlerChange: false,
    InvocationType: 'RequestResponse',
  });
  const target = { 'Fn::Join': ['', [{ 'Fn::GetAtt': [bucket, 'Arn'] }, '/basic-v1.json']] };
  template.hasResource('AWS::CloudFront::KeyValueStore', {
    DependsOn: [trigger],
    Properties: { Name: 'd-st-site-auth', ImportSource: { SourceType: 'S3', SourceArn: target } },
  });
  template.hasResourceProperties('AWS::S3::Bucket', {
    LifecycleConfiguration: { Rules: [{ ExpirationInDays: 1, Status: 'Enabled' }] },
    PublicAccessBlockConfiguration: {
      BlockPublicAcls: true,
      BlockPublicPolicy: true,
      IgnorePublicAcls: true,
      RestrictPublicBuckets: true,
    },
  });
  const [policy] = Object.values(template.findResources('AWS::IAM::Policy'));
  expect(policy.Properties.PolicyDocument.Statement).toEqual([
    expect.objectContaining({ Action: ['logs:CreateLogStream', 'logs:PutLogEvents'] }),
    {
      Effect: 'Allow',
      Action: 'secretsmanager:GetSecretValue',
      Resource: roles.map((role) => writer.Properties.Environment.Variables[role.toUpperCase()]),
    },
    { Effect: 'Allow', Action: 's3:PutObject', Resource: target },
  ]);
});

// CDK のアセットに含まれる ESM を、SDK だけモックして読み込む。
const asset = join(app.outdir, 'asset.' + writer.Properties.Code.S3Key.replace(/\.zip$/, ''));
const entry = join(asset, 'index.mjs');
it('初期化 Lambda は index.mjs だけを配信する', () => {
  expect(writer.Properties.Handler).toBe('index.handler');
  expect(readdirSync(asset)).toEqual(['index.mjs']);
  const code = readFileSync(entry, 'utf8');
  expect(code).not.toContain('console.');
  expect(code).toEqual(
    readFileSync(new URL('../lib/api/dev-site-auth-import/index.mjs', import.meta.url), 'utf8'),
  );
});

const passwords = { viewer: 'v'.repeat(40), web: 'w'.repeat(40), mcp: 'm'.repeat(40) };
const { read, send } = vi.hoisted(() => ({ read: vi.fn(), send: vi.fn() }));
vi.mock('@aws-sdk/client-secrets-manager', () => ({
  SecretsManagerClient: class {
    send = read;
  },
  GetSecretValueCommand: class {
    constructor(readonly input: { SecretId: string }) {}
  },
}));
vi.mock('@aws-sdk/client-s3', () => ({
  S3Client: class {
    send = send;
  },
  PutObjectCommand: class {
    constructor(readonly input: Record<string, string>) {}
  },
}));
afterEach(() => {
  // cspell:ignore unstubAllEnvs
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

async function prepare(
  viewer = JSON.stringify({ username: 'viewer', password: passwords.viewer }),
) {
  const values: Record<string, string> = { ...passwords, viewer };
  for (const role of roles) vi.stubEnv(role.toUpperCase(), role);
  vi.stubEnv('BUCKET', 'source');
  vi.stubEnv('KEY', writer.Properties.Environment.Variables.KEY);
  read.mockImplementation(async ({ input }) => ({ SecretString: values[input.SecretId] }));
  const { handler } = await import(entry);
  return handler;
}

it('インポートファイルはハッシュのみを含み、CloudFront が用途に応じて認証する', async () => {
  const handler = await prepare();
  expect(await handler()).toBeUndefined();
  expect(send).toHaveBeenCalledTimes(1);
  const { Body, Bucket, Key } = send.mock.calls[0][0].input;
  expect([Bucket, Key]).toEqual(['source', 'basic-v1.json']);
  const token = (role: keyof typeof passwords) =>
    Buffer.from(role + ':' + passwords[role]).toString('base64');
  const hashes = Object.fromEntries(
    (Object.keys(passwords) as (keyof typeof passwords)[]).map((role) => [
      role,
      createHash('sha256').update(token(role)).digest('hex'),
    ]),
  );
  expect(JSON.parse(Body)).toEqual({ data: [{ key: 'basic-v1', value: JSON.stringify(hashes) }] });
  const record = JSON.parse(Body).data[0];
  const get = vi.fn(async (key: string) =>
    key === record.key ? JSON.parse(record.value) : undefined,
  );
  for (const [role, uri, allowed] of [
    ['viewer', '/', true],
    ['web', '/api/users/shuntaka/moments', true],
    ['mcp', '/api/users/shuntaka/articles', true],
    ['mcp', '/api/users/shuntaka/moments', false],
    ['web', '/', false],
  ] as const) {
    const edge = runInNewContext(
      devViewerCode(uri.startsWith('/api/')).replace(/^import .*;$/gm, '') + '\nhandler',
      {
        cf: { kvs: () => ({ get }) },
        crypto: { createHash },
      },
    );
    const result = await edge({
      request: {
        method: 'GET',
        uri,
        headers: { authorization: { value: 'Basic ' + token(role) } },
      },
    });
    expect(result).toMatchObject(
      allowed ? { uri: uri.replace(/^\/api/, ''), headers: {} } : { statusCode: 401 },
    );
  }
});

it('不正なシークレットでは書き込まずエラーにも秘密値を含めない', async () => {
  const handler = await prepare('invalid fixture');
  await expect(handler()).rejects.toThrow(/^Failed to prepare dev authentication import$/);
  expect(send).not.toHaveBeenCalled();
});
