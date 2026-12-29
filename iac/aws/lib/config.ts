import { z } from 'zod';

const STAGE_NAMES = ['dev', 'prd'] as const;
type StageName = (typeof STAGE_NAMES)[number];

const cdkEnvSchema = z.object({
  AWS_ACCOUNT_ID: z.string().nonempty(),
});

const lambdaEnvSchema = z.object({
  GH_APP_ID: z.string().nonempty(),
  GH_APP_SECRET_PEM_KEY_NAME: z.string().nonempty(),
  GH_WEBHOOK_SECRET_KEY_NAME: z.string().nonempty(),
  CLOUDINARY_CLOUD_NAME: z.string().nonempty(),
  CLOUDINARY_API_KEY: z.string().nonempty(),
  CLOUDINARY_API_SECRET_KEY_NAME: z.string().nonempty(),
});

const stageName: {
  [key in StageName]: { longName: StageName; shortName: string };
} = {
  dev: {
    longName: 'dev',
    shortName: 'd',
  },
  prd: {
    longName: 'prd',
    shortName: 'p',
  },
};

interface AppParameter {
  projectName: {
    long: string;
    short: string;
  };
  github: {
    owner: string;
    repo: string;
  };
  stageName: {
    long: StageName;
    short: string;
  };
  cdkEnv: {
    account: string;
  };
  fqdn: string;
  // Lambda Web Functions は実行環境ごとにメモリ 2 GB 固定で、実行環境がある間ずっと課金される
  // (東京で 1 台 1 時間 約 $0.031、常時 1 台で月 約 $22)。料金の見積もりは
  // docs/source/98_tasks/2026-10-15-lambda-web-functions-survey/index.md の「料金」を参照
  webFunction: {
    // endpoint ごとの実行環境の上限 (最小値は 2)。bot などの急増で台数が際限なく増えないようにする
    maxEnvironments: number;
  };
  observability: {
    // /health/db を叩く監視の間隔 (分)。未設定なら監視しない。実行環境は最後のリクエストから
    // 5〜7 分ほどで消えるため、それより短いと blog-api の実行環境が常に 1 台残る
    healthcheckProbeIntervalMinutes?: number;
  };
  dsql: {
    // AWS Backup で毎日取るバックアップを残す日数。未設定ならバックアップを取らない。
    // dev は prd の写しで作り直せるので取らない
    backupRetentionDays?: number;
  };
  articles: {
    // 記事リポジトリの中で blog-api が記事を読むディレクトリ (blog-api の ARTICLES_DIR)。
    // webhook はこのディレクトリ直下の .md だけを読み、サブディレクトリは見ない
    dir: string;
    // 記事の画像を置くディレクトリ (blog-api の IMAGES_DIR)。サブディレクトリも含めて S3 に同期し、
    // <imagesDir>/<path> を https://<fqdn>/images/<path> で配信する
    imagesDir: string;
  };
  // /admin の管理画面（ログイン、記事の状態、materials）。設計は
  // docs/source/98_tasks/2026-12-29-admin-article-sync/index.md
  admin: {
    // apps/auth、/api/auth/* と /api/admin/* と /materials/* の behavior、materials のバケットを作るか。
    // SSM に秘密の値（ssm.admin）を置いてから true にする。置く前に true にすると main のデプロイが失敗する
    enabled: boolean;
    // 記事リポジトリの中で materials を置くディレクトリ。サブディレクトリも含めて materials のバケットに同期し、
    // <materialsDir>/<path> を https://<fqdn>/materials/<path> で配信する（ログインが要る）
    materialsDir: string;
  };
  web: {
    // next build 時のサーバー側 fetch の向き先。既定は CloudFront 経由の https://<fqdn>/api。
    // apex を CloudFront へ切り替える初回デプロイだけは /api がまだ無いため、
    // WEB_BUILD_API_URL で旧 API (https://api.<fqdn>) を指す
    buildApiUrl: string;
    // ビルド時に焼き込む公開 ID。GitHub Environments の Environment variable から渡す
    googleTagManagerId?: string;
    clarityProjectId?: string;
  };
  ssm: {
    oidc: {
      providerArn: string;
    };
    globalDns: {
      hostedZoneId: string;
    };
    virginia: {
      // <fqdn> と *.<fqdn> の 1 枚。apex の CloudFront はこれを使う
      wildcardCertificateArn: string;
    };
    dsql: {
      clusterEndpoint: string;
      clusterArn: string;
    };
    site: {
      // 公開サイトの CloudFront の distribution ID。blog-api が記事の画像を差し替えたときに
      // キャッシュを消すために読む
      distributionId: string;
    };
    // /admin のログインで使う値。名前だけを決め、値は人が入れる（SecureString と String を混ぜている）
    admin: {
      betterAuthSecret: string;
      githubClientId: string;
      githubClientSecret: string;
      allowedGithubIds: string;
      cdnCookiePublicKey: string;
      cdnCookiePrivateKey: string;
    };
  };
  lambda: {
    blogApi: {
      githubAppId: string;
      githubAppSecretPemKeyName: string;
      githubWebhookSecretKeyName: string;
      cloudinaryCloudName: string;
      cloudinaryApiKey: string;
      cloudinaryApiSecretKeyName: string;
    };
  };
  // 未設定の Lambda 用環境変数名。空でない場合、bin/cdk.ts が main stack に
  // Annotations.addError を付けて main のデプロイだけをブロックする
  // (deploy-role 等の他スタックはローカルで .env なしでもデプロイできるようにする)。
  missingLambdaEnvVars: string[];
}

const commonParameters = {
  projectName: {
    long: 'shuntaka',
    short: 'st',
  },
  github: {
    owner: 'shuntaka9576',
    repo: 'shuntaka-dev',
  },
};

const getCdkEnvVars = () => {
  return cdkEnvSchema.parse({
    AWS_ACCOUNT_ID: process.env.CDK_DEFAULT_ACCOUNT,
  });
};

// Lambda (main stack) 用の環境変数を検証する。未設定でも throw せず placeholder で
// 埋めて synth を通す。CDK は `cdk deploy <stack>` でも全スタックを synth するため、
// ここで throw すると deploy-role 等の main と無関係なスタックまでローカルで
// デプロイできなくなる。placeholder のまま main をデプロイする事故は、bin/cdk.ts の
// Annotations.addError (missingLambdaEnvVars) が main stack 選択時に synth を
// 失敗させることで防ぐ。
const getLambdaEnvVars = (): {
  values: z.infer<typeof lambdaEnvSchema>;
  missing: string[];
} => {
  const parsed = lambdaEnvSchema.safeParse({
    GH_APP_ID: process.env.GH_APP_ID,
    GH_APP_SECRET_PEM_KEY_NAME: process.env.GH_APP_SECRET_PEM_KEY_NAME,
    GH_WEBHOOK_SECRET_KEY_NAME: process.env.GH_WEBHOOK_SECRET_KEY_NAME,
    CLOUDINARY_CLOUD_NAME: process.env.CLOUDINARY_CLOUD_NAME,
    CLOUDINARY_API_KEY: process.env.CLOUDINARY_API_KEY,
    CLOUDINARY_API_SECRET_KEY_NAME: process.env.CLOUDINARY_API_SECRET_KEY_NAME,
  });

  if (parsed.success) {
    return { values: parsed.data, missing: [] };
  }

  const missing = parsed.error.issues.map((issue) => issue.path.join('.'));
  const placeholder = 'unset-local-placeholder';
  return {
    values: {
      GH_APP_ID: process.env.GH_APP_ID ?? placeholder,
      GH_APP_SECRET_PEM_KEY_NAME: process.env.GH_APP_SECRET_PEM_KEY_NAME ?? placeholder,
      GH_WEBHOOK_SECRET_KEY_NAME: process.env.GH_WEBHOOK_SECRET_KEY_NAME ?? placeholder,
      CLOUDINARY_CLOUD_NAME: process.env.CLOUDINARY_CLOUD_NAME ?? placeholder,
      CLOUDINARY_API_KEY: process.env.CLOUDINARY_API_KEY ?? placeholder,
      CLOUDINARY_API_SECRET_KEY_NAME: process.env.CLOUDINARY_API_SECRET_KEY_NAME ?? placeholder,
    },
    missing,
  };
};

const stageConfig: {
  [key in StageName]: Omit<
    AppParameter,
    'cdkEnv' | 'ssm' | 'lambda' | 'web' | 'missingLambdaEnvVars'
  >;
} = {
  dev: {
    ...commonParameters,
    stageName: {
      long: stageName.dev.longName,
      short: stageName.dev.shortName,
    },
    fqdn: 'shuntaka.me',
    webFunction: {
      maxEnvironments: 2,
    },
    // dev はアクセスがほぼ無いため、監視で実行環境を起こさない
    observability: {},
    dsql: {},
    // dev の記事リポジトリ (articles-v2) は直下に articles/ と images/ がある
    articles: {
      dir: 'articles',
      imagesDir: 'images',
    },
    admin: {
      enabled: true,
      materialsDir: 'materials',
    },
  },
  prd: {
    ...commonParameters,
    stageName: {
      long: stageName.prd.longName,
      short: stageName.prd.shortName,
    },
    fqdn: 'shuntaka.dev',
    webFunction: {
      maxEnvironments: 3,
    },
    observability: {
      healthcheckProbeIntervalMinutes: 30,
    },
    dsql: {
      backupRetentionDays: 35,
    },
    // article リポジトリは媒体ごとにディレクトリを分けている (shuntaka-dev/、zenn/、devio/)
    articles: {
      dir: 'shuntaka-dev/articles',
      imagesDir: 'shuntaka-dev/images',
    },
    // dev で確かめてから true にする
    admin: {
      enabled: false,
      materialsDir: 'shuntaka-dev/materials',
    },
  },
};

export const getConfig = (stageName: string): AppParameter => {
  if (!isEnv(stageName)) {
    throw new Error(`Not found environment key: ${stageName}`);
  }

  const cdkEnvVars = getCdkEnvVars();
  const lambdaEnvVars = getLambdaEnvVars();
  const config = stageConfig[stageName];

  return {
    ...config,
    cdkEnv: {
      account: cdkEnvVars.AWS_ACCOUNT_ID,
    },
    ssm: {
      oidc: {
        providerArn: `/${config.projectName.long}/github-oidc-provider-arn`,
      },
      globalDns: {
        hostedZoneId: `/${config.stageName.long}/${config.projectName.long}/global-dns/hosted-zone-id`,
      },
      // us-east-1 (CloudFront 用証明書) の SSM に書き出す。読み取りは cross-region
      virginia: {
        wildcardCertificateArn: `/${config.stageName.long}/${config.projectName.long}/virginia/wildcard-certificate-arn`,
      },
      dsql: {
        clusterEndpoint: `/${config.stageName.long}/${config.projectName.long}/dsql/cluster-endpoint`,
        clusterArn: `/${config.stageName.long}/${config.projectName.long}/dsql/cluster-arn`,
      },
      site: {
        distributionId: `/${config.stageName.long}/${config.projectName.long}/site/distribution-id`,
      },
      admin: {
        betterAuthSecret: `/${config.stageName.long}/${config.projectName.long}/admin/better-auth-secret`,
        githubClientId: `/${config.stageName.long}/${config.projectName.long}/admin/github-client-id`,
        githubClientSecret: `/${config.stageName.long}/${config.projectName.long}/admin/github-client-secret`,
        allowedGithubIds: `/${config.stageName.long}/${config.projectName.long}/admin/allowed-github-ids`,
        cdnCookiePublicKey: `/${config.stageName.long}/${config.projectName.long}/admin/cdn-cookie-public-key`,
        cdnCookiePrivateKey: `/${config.stageName.long}/${config.projectName.long}/admin/cdn-cookie-private-key`,
      },
    },
    // GitHub Actions の vars.* は未設定だと空文字で渡ってくるため、空文字は未設定として扱う
    web: {
      buildApiUrl: process.env.WEB_BUILD_API_URL || `https://${config.fqdn}/api`,
      googleTagManagerId: process.env.NEXT_PUBLIC_GOOGLE_TAG_MANAGER_ID || undefined,
      clarityProjectId: process.env.NEXT_PUBLIC_CLARITY_PROJECT_ID || undefined,
    },
    lambda: {
      blogApi: {
        githubAppId: lambdaEnvVars.values.GH_APP_ID,
        githubAppSecretPemKeyName: lambdaEnvVars.values.GH_APP_SECRET_PEM_KEY_NAME,
        githubWebhookSecretKeyName: lambdaEnvVars.values.GH_WEBHOOK_SECRET_KEY_NAME,
        cloudinaryCloudName: lambdaEnvVars.values.CLOUDINARY_CLOUD_NAME,
        cloudinaryApiKey: lambdaEnvVars.values.CLOUDINARY_API_KEY,
        cloudinaryApiSecretKeyName: lambdaEnvVars.values.CLOUDINARY_API_SECRET_KEY_NAME,
      },
    },
    missingLambdaEnvVars: lambdaEnvVars.missing,
  };
};

const isEnv = (value: string): value is StageName => {
  return (STAGE_NAMES as readonly string[]).includes(value);
};
