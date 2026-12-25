# MCP サーバーを Next.js の /mcp に統合する案

2026-12-25 にブログと MCP の配信構成を調査した。統合は未決定で、[検索流出対策](../../98_tasks/2026-12-20-search-console/index.md)とは独立して検討する。

**見送り（2026-12-25）**　[次期構成](../../98_tasks/2026-12-22-next-architecture/index.md)で MCP を閉じることにしたため、この統合は行わない。

## 背景

現在は [MCP サーバー](../../98_tasks/2026-10-30-blog-mcp-server/index.md)専用の CloudFront と Web Function がある。Next.js の Route Handler から既存の Hono アプリを呼び出せれば、ブログと MCP を合わせて Web Function を 3 つから 2 つに減らせる。

| 処理                              | 現在                            | 統合案                                                            |
| --------------------------------- | ------------------------------- | ----------------------------------------------------------------- |
| ページ・静的資源                  | Next.js                         | Next.js                                                           |
| 公開・認証付き MCP                | `mcp.shuntaka.dev` の Hono      | `shuntaka.dev/mcp` と `/auth/mcp` を Next.js で受けて Hono に渡す |
| `/api/*` と GitHub Webhook の受付 | Rust / Axum の blog-api         | 現状維持                                                          |
| Webhook の非同期処理              | 署名を再検証する Event Function | 現状維持                                                          |

## 判断のポイント

`apps/mcp-server/src/app.ts` の `createApp` と、`src/index.ts` の HTTP サーバー起動処理は分離されている。まず公開 MCP のみをローカルで試し、既存の 4 ツールが同じ結果を返すか確認する。公開用だけを移しても OAuth 用の Web Function は残る。

統合の可否を左右するのは認証と権限の分離。サイトは CloudFront OAC でオリジンを保護している。MCP は Bearer トークンをアプリに届けるため OAC を使わない。この違いは `iac/aws/lib/api/site-construct.ts` と `iac/aws/lib/mcp/mcp-stack.ts` で確認できる。

## 未検証の項目

- [ ] MCP の POST、OPTIONS、ストリーミングと `no-store` を維持し、ページのキャッシュと分ける。Hono のルート `/` がトップページと衝突しないことを確認する。
- [ ] OAC と OAuth を両立し、開発サイトの Basic 認証を維持する。公開 MCP から取得できる内容は従来の公開記事・検索・タグに限る。
- [ ] Next.js と MCP が実行ロールを共有した場合の DynamoDB・Secrets Manager・Cognito へのアクセス範囲、障害の影響、起動時間を比較する。
- [ ] OAuth のメタデータ、発行者、トークンの宛先、Cognito のコールバックを確認する。旧ホストの併用期間、既存クライアントの再登録、切り戻し手順を決めてから専用配信の廃止を判断する。
