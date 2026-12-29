/**
 * /admin（管理画面）を有効にしたビルドか。CDK が admin を有効にしたステージだけ next build に 1 を渡す。
 * 手元では .env.local に NEXT_PUBLIC_ADMIN_ENABLED=1 を書く
 */
export const ADMIN_ENABLED = process.env.NEXT_PUBLIC_ADMIN_ENABLED === '1';

export const ADMIN_PATH = '/admin';
export const ADMIN_LOGIN_PATH = '/admin/login';

/** /admin と /admin/ 配下。/administrator のような別のパスは含めない */
const ADMIN_PATH_PATTERN = /^\/admin(?:\/|$)/;

export function isAdminPath(pathname: string): boolean {
  return ADMIN_PATH_PATTERN.test(pathname);
}

/**
 * GTM の読み込み (インライン script) の先頭に置く判定。/admin では解析のタグを読まない。
 * isAdminPath と同じ正規表現を、ブラウザで素の JavaScript として評価する
 */
export const ADMIN_PATH_GUARD_JS = `if(/${ADMIN_PATH_PATTERN.source}/.test(location.pathname))return;`;
