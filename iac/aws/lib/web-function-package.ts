import { execFileSync, execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import type { Construct } from 'constructs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const repoRoot = path.resolve(__dirname, '../../..');

// zip の作り方 (このファイル) を変えたら asset を作り直させるため、各 asset のハッシュに含める
const packagingHash = createHash('sha256').update(fs.readFileSync(__filename)).digest('hex');

// Web Functions の zip は CDK に作らせない。CDK の zip は実行権限と更新日時を残さないため
// (Rust のバイナリが起動できない / Next.js の事前生成ページが常に期限切れ扱いになる)。
// local bundling だけを使い、Docker のイメージは CDK の型を満たすためだけに指定する
const unusedBundlingImage = cdk.DockerImage.fromRegistry('public.ecr.aws/docker/library/node:24');

const zipDirectory = (dir: string, outputDir: string): void => {
  // zip はタイムゾーンを持たない現地時刻で日時を記録するので、Lambda と同じ UTC で作る。
  // -y でシンボリックリンクをリンクのまま入れる (bun の node_modules はリンクで組まれており、
  // 実体化すると Node.js の realpath による解決が崩れて依存が見つからなくなる)
  execSync(`zip -qry ${JSON.stringify(path.join(outputDir, 'app.zip'))} .`, {
    cwd: dir,
    env: { ...process.env, TZ: 'UTC' },
  });
};

const blogApiTarget = 'aarch64-unknown-linux-musl';

// blog-api のソースのハッシュ。Rust のビルドに関わるファイル (ワークスペースの Cargo.toml と
// Cargo.lock、apps/blog-api) だけから取る。Web Function と Event Function で共有する
const blogApiSourceHash = (): string =>
  cdk.FileSystem.fingerprint(repoRoot, {
    ignoreMode: cdk.IgnoreMode.DOCKER,
    exclude: ['*', '!Cargo.toml', '!Cargo.lock', '!apps/blog-api/'],
  });

let blogApiBinary: string | undefined;

/**
 * blog-api の server を aarch64 の musl で静的リンクしてビルドし、バイナリのパスを返す (cargo-zigbuild が必要)。
 *
 * Web Function と Event Function は同じバイナリを使う。どちらの bundling から先に呼ばれても
 * 1 回の synth で 1 回だけビルドする
 */
const buildBlogApiBinary = (): string => {
  if (blogApiBinary === undefined) {
    execSync(`cargo zigbuild --release --target ${blogApiTarget} --bin server`, {
      cwd: repoRoot,
      stdio: 'inherit',
    });
    blogApiBinary = path.join(repoRoot, `target/${blogApiTarget}/release/server`);
  }
  return blogApiBinary;
};

/**
 * blog-api (Rust / Axum) を Web Function 用に包む。
 *
 * Web Functions のランタイムは Node.js のみのため、index.mjs から server バイナリを
 * 子プロセスで起動し、HTTP は Rust が AWS_LAMBDA_HTTP_ENDPOINT で直接待ち受ける。
 * 実行環境の glibc に依存しないよう aarch64 の musl で静的リンクする。
 */
export const blogApiWebFunctionCode = (): s3deploy.ISource =>
  s3deploy.Source.asset(repoRoot, {
    assetHashType: cdk.AssetHashType.CUSTOM,
    assetHash: createHash('sha256').update(blogApiSourceHash()).update(packagingHash).digest('hex'),
    bundling: {
      image: unusedBundlingImage,
      outputType: cdk.BundlingOutput.ARCHIVED,
      local: {
        tryBundle(outputDir) {
          const packageDir = path.join(repoRoot, 'target/web-function/blog-api');
          fs.rmSync(packageDir, { recursive: true, force: true });
          fs.mkdirSync(packageDir, { recursive: true });
          const server = path.join(packageDir, 'server');
          fs.copyFileSync(buildBlogApiBinary(), server);
          fs.chmodSync(server, 0o755);
          fs.copyFileSync(
            path.join(repoRoot, 'apps/blog-api/web-function/index.mjs'),
            path.join(packageDir, 'index.mjs'),
          );
          zipDirectory(packageDir, outputDir);
          return true;
        },
      },
    },
  });

/**
 * apps/auth (Hono + Better Auth) を Web Function 用に包む。
 *
 * bun build で依存ごと 1 つの index.mjs にまとめるので、node_modules は入れない。
 * ハッシュはソースと bun.lock から取る
 */
export const authWebFunctionCode = (): s3deploy.ISource => {
  const authDir = path.join(repoRoot, 'apps/auth');
  const sourceHash = cdk.FileSystem.fingerprint(authDir, {
    exclude: ['node_modules', 'dist', '.turbo', '.env*', '*.test.ts'],
  });
  return s3deploy.Source.asset(authDir, {
    assetHashType: cdk.AssetHashType.CUSTOM,
    assetHash: createHash('sha256')
      .update(sourceHash)
      .update(fs.readFileSync(path.join(repoRoot, 'bun.lock')))
      .update(packagingHash)
      .digest('hex'),
    bundling: {
      image: unusedBundlingImage,
      outputType: cdk.BundlingOutput.ARCHIVED,
      local: {
        tryBundle(outputDir) {
          execSync('bun run build', { cwd: authDir, stdio: 'inherit' });
          const packageDir = path.join(repoRoot, 'target/web-function/auth');
          fs.rmSync(packageDir, { recursive: true, force: true });
          fs.mkdirSync(packageDir, { recursive: true });
          fs.copyFileSync(path.join(authDir, 'dist/index.mjs'), path.join(packageDir, 'index.mjs'));
          zipDirectory(packageDir, outputDir);
          return true;
        },
      },
    },
  });
};

/**
 * blog-api の Event Function のイメージ。
 *
 * イメージの中では Rust をビルドしない。Web Function と同じ musl のバイナリを
 * apps/blog-api/event-function/Dockerfile の隣に置き、その Dockerfile でイメージにする
 * (Docker の中で依存から glibc 向けにビルドすると、GitHub ホストのランナーで 30 分以上かかった)。
 *
 * ハッシュは Web Function と同じくソースから取る。バイナリから取らないので、Rust のソースが
 * 変わらなければ同じタグになり、cdk-assets は ECR に既にあるイメージを見てビルドを飛ばす。
 * そのために DockerImageAsset ではなく、AssetStaging と synthesizer.addDockerImageAsset を直接使う
 * (DockerImageAsset は staging したディレクトリの中身でハッシュを取る)
 */
export const blogApiEventFunctionCode = (scope: Construct): lambda.DockerImageCode => {
  const stack = cdk.Stack.of(scope);
  const dockerfileDir = path.join(repoRoot, 'apps/blog-api/event-function');
  const dockerfile = path.join(dockerfileDir, 'Dockerfile');
  // bundlingRequired が false のスタック (--exclusively で別のスタックを配信するとき、テスト) では
  // AssetStaging が tryBundle を呼ばないので、Rust はビルドされない
  const staging = new cdk.AssetStaging(scope, 'EventFunctionImage', {
    sourcePath: dockerfileDir,
    assetHashType: cdk.AssetHashType.CUSTOM,
    assetHash: createHash('sha256')
      .update(blogApiSourceHash())
      .update(fs.readFileSync(dockerfile))
      .update(packagingHash)
      .digest('hex'),
    bundling: {
      image: unusedBundlingImage,
      outputType: cdk.BundlingOutput.NOT_ARCHIVED,
      local: {
        tryBundle(outputDir) {
          fs.copyFileSync(dockerfile, path.join(outputDir, 'Dockerfile'));
          const server = path.join(outputDir, 'server');
          fs.copyFileSync(buildBlogApiBinary(), server);
          fs.chmodSync(server, 0o755);
          return true;
        },
      },
    },
  });
  const location = stack.synthesizer.addDockerImageAsset({
    sourceHash: staging.assetHash,
    directoryName: staging.relativeStagedPath(stack),
    // fromEcr は関数の architecture からプラットフォームを決めないので明示する
    platform: 'linux/arm64',
  });
  const repository = ecr.Repository.fromRepositoryName(
    scope,
    'EventFunctionImageRepository',
    location.repositoryName,
  );
  // tagOrDigest を省くと latest を指すので、ソースのハッシュのタグを渡す
  return lambda.DockerImageCode.fromEcr(repository, { tagOrDigest: location.imageTag });
};

/**
 * apps/web (Next.js) の standalone 出力を Web Function 用に包む。
 *
 * buildEnv は next build に渡す環境変数 (NEXT_PUBLIC_* はビルド時に焼き込まれる)。
 * next build はビルドごとに build ID が変わるため、出力ではなくソースと buildEnv で
 * ハッシュを取る。そうしないと synth のたびに revision が作り直される
 */
export const webWebFunctionCode = (
  buildEnv: Record<string, string>,
  devWebSecret?: string,
): s3deploy.ISource => {
  const webDir = path.join(repoRoot, 'apps/web');
  const sourceHash = cdk.FileSystem.fingerprint(webDir, {
    exclude: [
      'node_modules',
      '.next',
      '.turbo',
      '.vercel',
      '.env*',
      'storybook-static',
      'next-env.d.ts',
      '*.tsbuildinfo',
    ],
  });
  const assetHash = createHash('sha256')
    .update(sourceHash)
    .update(fs.readFileSync(path.join(repoRoot, 'bun.lock')))
    .update(JSON.stringify(buildEnv))
    .update(packagingHash)
    .digest('hex');

  return s3deploy.Source.asset(webDir, {
    assetHashType: cdk.AssetHashType.CUSTOM,
    assetHash,
    bundling: {
      image: unusedBundlingImage,
      outputType: cdk.BundlingOutput.ARCHIVED,
      local: {
        tryBundle(outputDir) {
          // dev の事前生成も同じ API を読む。値を assetHash・引数・ログに含めない。
          const env: NodeJS.ProcessEnv = {
            ...process.env,
            ...buildEnv,
            NEXT_TELEMETRY_DISABLED: '1',
          };
          delete env.DEV_WEB_API_PASSWORD;
          if (devWebSecret && buildEnv.API_URL === 'https://shuntaka.me/api') {
            try {
              env.DEV_WEB_API_PASSWORD = execFileSync(
                'aws',
                [
                  'secretsmanager',
                  'get-secret-value',
                  '--secret-id',
                  devWebSecret,
                  '--query',
                  'SecretString',
                  '--output',
                  'text',
                  '--region',
                  'ap-northeast-1',
                ],
                { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
              ).trim();
            } catch {
              throw new Error('Failed to read dev web API credentials');
            }
          }
          execSync('bun run build', {
            cwd: webDir,
            stdio: 'inherit',
            env,
          });
          const packageDir = path.join(webDir, '.next/web-function');
          fs.rmSync(packageDir, { recursive: true, force: true });
          // Next.js は事前生成ページの描画時刻をファイルの mtime から取るため日時を残してコピーする。
          // standalone のシンボリックリンクは相対パスのまま残す (既定だとコピー元の絶対パスに書き換わる)
          const copy = (from: string, to: string, filter?: (source: string) => boolean) =>
            fs.cpSync(from, to, {
              recursive: true,
              preserveTimestamps: true,
              verbatimSymlinks: true,
              filter,
            });
          // outputFileTracingRoot をリポジトリのルートにしているので、server.js は apps/web/ 配下に出る。
          // images.unoptimized のため sharp は使わない。macOS でビルドすると Linux で動かない darwin 用の
          // バイナリ (@img/sharp-darwin-arm64 など) が standalone に入るだけなので外す。bun の node_modules は
          // .bun/ 配下 (sharp@x.y.z / @img+sharp-*) にあり outputFileTracingExcludes では外せなかった
          copy(
            path.join(webDir, '.next/standalone'),
            packageDir,
            (source) => !/\/node_modules\/(?:\.bun\/)?(?:sharp|@img)(?:[@+/]|$)/.test(source),
          );
          // standalone の server.js は public と .next/static を自分では持たないのでコピーする
          copy(path.join(webDir, '.next/static'), path.join(packageDir, 'apps/web/.next/static'));
          copy(path.join(webDir, 'public'), path.join(packageDir, 'apps/web/public'));
          copy(path.join(webDir, 'web-function/index.mjs'), path.join(packageDir, 'index.mjs'));
          zipDirectory(packageDir, outputDir);
          return true;
        },
      },
    },
  });
};
