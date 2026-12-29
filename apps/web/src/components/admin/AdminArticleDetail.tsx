'use client';

import { AdminOgpPreview } from '@/components/admin/AdminOgpPreview';
import { AdminStateBadge } from '@/components/admin/AdminStateBadge';
import { ArticleContent } from '@/components/ArticleContent';
import type {
  AdminArticleDetail as Detail,
  AdminArticleItem,
  DisplayState,
} from '@/lib/admin/articles';
import { formatDateTime } from '@/lib/admin/format';

export type DetailLoad =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'missing' }
  | { status: 'error'; httpStatus: number }
  | { status: 'ok'; detail: Detail };

export type PreviewMode = 'article' | 'ogp';

interface AdminArticleDetailProps {
  item: AdminArticleItem;
  state: DisplayState;
  load: DetailLoad;
  mode: PreviewMode;
  onMode: (mode: PreviewMode) => void;
}

function Notice({ item, state }: { item: AdminArticleItem; state: DisplayState }) {
  const sync = item.sync;
  const sha = sync ? sync.commitSha.slice(0, 7) : '';
  switch (state) {
    case 'importing':
      return <p className="admin-muted">push {sha} を取り込んでいます。</p>;
    case 'stalled':
      return (
        <p className="admin-error">
          push {sha} の取り込みが、受け付けてから 15
          分たっても終わっていません（止まったとみなす）。次の push で取り込み直されます。
        </p>
      );
    case 'failed':
      return (
        <p className="admin-error">
          push {sha} の取り込みに失敗しました。{sync?.error ? `\n${sync.error}` : ''}
        </p>
      );
    case 'removed':
      return (
        <p className="admin-error">
          push {sha}{' '}
          で、リポジトリから記事のファイルが無くなりました。取り込みは記事を消さないので、サイトには残っています。
        </p>
      );
    case 'reflecting':
      return (
        <p className="admin-muted">
          取り込みは終わり、記事ページが新しい版に入れ替わるのを待っています。
        </p>
      );
    default:
      return null;
  }
}

// articles の右（選んだ記事の状態とプレビュー）。本文は押したときに 1 件だけ読む
export function AdminArticleDetail({ item, state, load, mode, onMode }: AdminArticleDetailProps) {
  const published = item.status === 'published' && item.userName;
  return (
    <section className="admin-detail" aria-label="選んだ記事">
      <div className="admin-detail-head">
        <div className="admin-segmented" role="group" aria-label="プレビュー">
          {(
            [
              ['article', '記事'],
              ['ogp', 'OGP'],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className="admin-button"
              aria-pressed={mode === key}
              onClick={() => onMode(key)}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="admin-head-right">
          <AdminStateBadge state={state} />
          {item.sync && (
            <span className="admin-mono" title={item.sync.commitSha}>
              {item.sync.commitSha.slice(0, 7)} · {formatDateTime(item.sync.receivedAt)}
            </span>
          )}
          {published && (
            <a href={`/${item.userName}/articles/${item.slug}`} target="_blank" rel="noopener">
              記事ページ
            </a>
          )}
        </div>
      </div>
      <Notice item={item} state={state} />
      {load.status === 'loading' && <p className="admin-muted">読み込んでいます…</p>}
      {load.status === 'missing' && (
        <p className="admin-muted">
          まだ取り込んでいない新しい記事です。取り込みが終わると出ます。
        </p>
      )}
      {load.status === 'error' && (
        <p className="admin-muted">記事を読めませんでした（{load.httpStatus || '通信の失敗'}）。</p>
      )}
      {load.status === 'ok' &&
        (mode === 'ogp' ? (
          <AdminOgpPreview article={load.detail} />
        ) : (
          <>
            {(state === 'failed' || state === 'stalled') && (
              <p className="admin-muted">下はサイトに出ている前の版です。</p>
            )}
            <h1 className="admin-article-title">{load.detail.title}</h1>
            <div className="admin-article-time">
              <span>公開 {formatDateTime(load.detail.publishedAt) || 'なし'}</span>
              <span>更新 {formatDateTime(load.detail.updatedAt)}</span>
              <span>{load.detail.status}</span>
            </div>
            {load.detail.thumbnail?.trim() && (
              <img className="admin-thumbnail" src={load.detail.thumbnail.trim()} alt="" />
            )}
            <article className="article-content">
              <div className="article-content-wrapper">
                <ArticleContent html={load.detail.contentHtml} />
              </div>
            </article>
          </>
        ))}
    </section>
  );
}
