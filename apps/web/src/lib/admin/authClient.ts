import { passkeyClient } from '@better-auth/passkey/client';
import { createAuthClient } from 'better-auth/client';

// apps/auth (Better Auth) のクライアント。CloudFront が /api/auth/* を apps/auth に振り分ける
// (next dev では next.config.ts の rewrites)。ブラウザでだけ作る: サーバーで描くときはオリジンが決まらない
const create = () => createAuthClient({ basePath: '/api/auth', plugins: [passkeyClient()] });

let client: ReturnType<typeof create> | undefined;

export function getAuthClient() {
  if (typeof window === 'undefined') throw new Error('authClient is browser-only');
  client ??= create();
  return client;
}

export type AuthClient = ReturnType<typeof getAuthClient>;

/** Better Auth のエラーコード。freshAge を過ぎたセッションでパスキーの追加やセッションの一覧を呼ぶと返る */
export const SESSION_NOT_FRESH = 'SESSION_NOT_FRESH';
