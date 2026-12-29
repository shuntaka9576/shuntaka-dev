import path from 'node:path';
import { loadEnvConfig } from '@next/env';
import type { NextConfig } from 'next';

// next.config 評価時点では .env.local が未ロードのため明示的に読み込む
loadEnvConfig(process.cwd());

// モノレポのルート。standalone の出力位置 (.next/standalone/apps/web/server.js) を固定する
const repoRoot = path.join(__dirname, '../..');

const nextConfig: NextConfig = {
  // Lambda Web Functions で動かすため、server.js と必要な node_modules だけを .next/standalone に出す。
  // 包み方は iac/aws/lib/web-function-package.ts を参照
  output: 'standalone',
  outputFileTracingRoot: repoRoot,
  turbopack: { root: repoRoot },
  cacheComponents: true,
  partialPrefetching: true,
  cacheLife: {
    blog: {
      stale: 30,
      revalidate: 30,
      expire: 86400,
    },
    sitemap: {
      stale: 60,
      revalidate: 60,
      expire: 86400,
    },
  },
  // dev サーバーは localhost 以外のオリジンからの開発用リソース (JS チャンク、HMR、フォント) を
  // 止め、そのページは hydration されない。127.0.0.1 は常に許可し、ほかのオリジン
  // (Tailscale Funnel 等) は .env.local の ALLOWED_DEV_ORIGINS (カンマ区切り) で足す。
  // 本番ビルドには影響しない
  allowedDevOrigins: ['127.0.0.1', ...(process.env.ALLOWED_DEV_ORIGINS?.split(',') ?? [])],
  images: {
    // 画像の最適化 (sharp) は関数内で CPU を使い、同じ実行環境のほかのリクエストを待たせるため行わない。
    // 記事サムネイルは Cloudinary の署名付き URL (変換パラメータを足すと署名が壊れる) で、
    // 配信側でサイズが決まっている
    unoptimized: true,
  },
  experimental: {
    optimizePackageImports: ['tocbot'],
  },
  // 本番は CloudFront が /api/* を blog-api へ振り分ける。next dev では同じ経路をここで再現し、
  // ブラウザから blog-api を同一オリジンで呼べるようにする (blog-api は CORS ヘッダーを返さない)
  async rewrites() {
    if (process.env.NODE_ENV !== 'development') {
      return [];
    }
    return [
      // /api/auth/* はログイン (apps/auth)。/api を外さずに渡す。/api/* より先に書く
      {
        source: '/api/auth/:path*',
        destination: `${process.env.AUTH_URL || `http://localhost:${process.env.AUTH_PORT || '43006'}`}/api/auth/:path*`,
      },
      {
        source: '/api/:path*',
        destination: `${process.env.API_URL || 'http://localhost:43003'}/:path*`,
      },
      // /materials/* は本番では CloudFront が S3 から返す。手元で画面を確かめるときだけ、
      // MATERIALS_URL に置いた静的なサーバー（S3 のバケットと同じ並び）へ渡す
      ...(process.env.MATERIALS_URL
        ? [{ source: '/materials/:path*', destination: `${process.env.MATERIALS_URL}/:path*` }]
        : []),
    ];
  },
  async redirects() {
    return [
      {
        source: '/who',
        destination: '/about',
        permanent: true,
      },
      {
        source: '/shuntaka/articles/vim-conf-2024',
        destination: '/shuntaka/articles/20241124-vim-conf-2024',
        permanent: true,
      },
      {
        source: '/shuntaka/articles/vim-conf-2025',
        destination: '/shuntaka/articles/20251102-vim-conf-2025',
        permanent: true,
      },
      {
        source: '/page/1',
        destination: '/',
        permanent: true,
      },
      {
        source: '/type/note/page/1',
        destination: '/type/note',
        permanent: true,
      },
    ];
  },
  async headers() {
    return [
      // /admin（管理画面）は検索に載せない（robots.txt と meta でも断る）
      {
        source: '/admin/:path*',
        headers: [{ key: 'X-Robots-Tag', value: 'noindex, nofollow' }],
      },
      {
        source: '/admin',
        headers: [{ key: 'X-Robots-Tag', value: 'noindex, nofollow' }],
      },
      {
        source: '/(.*)',
        headers: [
          {
            key: 'X-Content-Type-Options',
            value: 'nosniff',
          },
          {
            key: 'X-Frame-Options',
            value: 'DENY',
          },
          {
            key: 'X-XSS-Protection',
            value: '1; mode=block',
          },
          {
            key: 'Referrer-Policy',
            value: 'strict-origin-when-cross-origin',
          },
        ],
      },
    ];
  },
};

export default nextConfig;
