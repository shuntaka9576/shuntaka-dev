// 手元の開発用。apps/auth/.env.local を読んでから server.ts を動かす（bun は .env.local を自動で読む）。
// ルートの `bun run dev`（turbo）からも起動されるので、/admin を手元で使わない人の環境（.env.local が無い）
// では起動せずに終わる。失敗で終わると turbo がほかの dev サーバーまで止めてしまう
if (process.env.SITE_URL) {
  await import('./server.js');
} else {
  process.stdout.write(
    'apps/auth: SITE_URL is not set (apps/auth/.env.local); not starting the auth server\n',
  );
}
