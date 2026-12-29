// apps/auth の設定を環境変数から読む。秘密の値（BETTER_AUTH_SECRET、GitHub の client secret、
// CloudFront の署名鍵）は SSM SecureString に置き、CDK がデプロイのときに環境変数に入れる。
// 値はログに出さない。

export type DatabaseConfig =
  | { kind: 'dsql'; endpoint: string; user: string; region: string }
  | { kind: 'postgres'; url: string };

export type CdnCookieConfig = {
  /** CloudFront の公開鍵の ID（CloudFront-Key-Pair-Id） */
  keyPairId: string;
  /** 署名に使う秘密鍵（PKCS#8 か PKCS#1 の PEM） */
  privateKey: string;
  /** Cookie と署名の有効期間（秒） */
  ttlSeconds: number;
};

export type AuthConfig = {
  /** サイトのオリジン（https://shuntaka.dev）。Better Auth の baseURL と trustedOrigins、passkey の origin に使う */
  siteUrl: string;
  secret: string;
  github: { clientId: string; clientSecret: string };
  /** サインアップとログインを許す GitHub のユーザー ID（数値の文字列） */
  allowedGithubIds: string[];
  database: DatabaseConfig;
  /** 無ければ /api/auth/cdn-cookies は 503 を返す */
  cdn: CdnCookieConfig | undefined;
};

type Env = Record<string, string | undefined>;

function required(env: Env, name: string): string {
  const value = env[name]?.trim();
  if (!value) {
    throw new Error(`${name} is not set`);
  }
  return value;
}

/** SSM に PEM を 1 行で入れたとき（\n のまま）も読めるようにする */
export function normalizePem(value: string): string {
  return value.includes('\\n') && !value.includes('\n') ? value.replaceAll('\\n', '\n') : value;
}

export function parseSiteUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== 'https:' && url.hostname !== 'localhost') {
    throw new Error('SITE_URL must be https (http is allowed only for localhost)');
  }
  return url.origin;
}

export function loadConfig(env: Env = process.env): AuthConfig {
  const siteUrl = parseSiteUrl(required(env, 'SITE_URL'));
  const secret = required(env, 'BETTER_AUTH_SECRET');
  if (secret.length < 32) {
    throw new Error('BETTER_AUTH_SECRET must be at least 32 characters');
  }
  const allowedGithubIds = (env.ALLOWED_GITHUB_IDS ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter((id) => /^\d+$/.test(id));

  const dsqlEndpoint = env.DSQL_CLUSTER_ENDPOINT?.trim();
  const database: DatabaseConfig = dsqlEndpoint
    ? {
        kind: 'dsql',
        endpoint: dsqlEndpoint,
        user: env.DSQL_DB_USER?.trim() || 'auth_app',
        region: env.AWS_REGION?.trim() || 'ap-northeast-1',
      }
    : { kind: 'postgres', url: required(env, 'DATABASE_URL') };

  const keyPairId = env.CDN_COOKIE_KEY_PAIR_ID?.trim();
  const privateKey = env.CDN_COOKIE_PRIVATE_KEY?.trim();
  const cdn =
    keyPairId && privateKey
      ? {
          keyPairId,
          privateKey: normalizePem(privateKey),
          ttlSeconds: Number(env.CDN_COOKIE_TTL_SECONDS) || 3600,
        }
      : undefined;

  return {
    siteUrl,
    secret,
    github: {
      clientId: required(env, 'GITHUB_CLIENT_ID'),
      clientSecret: required(env, 'GITHUB_CLIENT_SECRET'),
    },
    allowedGithubIds,
    database,
    cdn,
  };
}
