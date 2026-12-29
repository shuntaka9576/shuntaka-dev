'use client';

import { formatBytes, materialKind, materialUrl } from '@/lib/admin/materials';

interface AdminMaterialViewProps {
  file: { path: string; size: number; html?: string };
}

// 資料の HTML や md の HTML は、管理画面のページに差し込まず iframe で開く。応答の CSP の sandbox で別の
// オリジンになり、管理画面の Cookie や API には触れない。iframe の sandbox も同じ許可にして二重に閉じ込める
const DOCUMENT_SANDBOX = 'allow-scripts allow-popups allow-popups-to-escape-sandbox';

// 選んだファイルの中身。種類ごとに出し方を変え、どれも「新しいタブで開く」を出す
export function AdminMaterialView({ file }: AdminMaterialViewProps) {
  const kind = materialKind(file.path);
  const url = materialUrl(file.path);
  const htmlUrl = file.html ? materialUrl(file.html) : null;
  const name = file.path.split('/').pop() ?? file.path;

  return (
    <>
      <div className="admin-detail-head">
        <span className="admin-crumbs admin-mono">/materials/{file.path}</span>
        <span className="admin-head-right admin-links">
          <span className="admin-mono admin-muted">{formatBytes(file.size)}</span>
          <a href={htmlUrl ?? url} target="_blank" rel="noopener">
            新しいタブで開く
          </a>
          {htmlUrl && (
            <a href={url} target="_blank" rel="noopener">
              元の md
            </a>
          )}
        </span>
      </div>
      <Content kind={kind} url={url} htmlUrl={htmlUrl} name={name} />
    </>
  );
}

function Content({
  kind,
  url,
  htmlUrl,
  name,
}: {
  kind: ReturnType<typeof materialKind>;
  url: string;
  htmlUrl: string | null;
  name: string;
}) {
  switch (kind) {
    case 'markdown':
    case 'html':
      return (
        <iframe
          key={htmlUrl ?? url}
          className="admin-file-frame"
          src={htmlUrl ?? url}
          sandbox={DOCUMENT_SANDBOX}
          title={name}
        />
      );
    case 'text':
      return <iframe key={url} className="admin-file-frame" src={url} sandbox="" title={name} />;
    case 'pdf':
      // Chrome は sandbox の付いた PDF を開かないので、PDF だけは sandbox を付けない
      // （/materials/*.pdf の応答にも付けていない）。PDF はページのスクリプトを持てない
      return (
        <>
          <iframe key={url} className="admin-file-frame admin-file-pdf" src={url} title={name} />
          <p className="admin-muted admin-file-note">
            iPhone の Safari などで中が出ないときは「新しいタブで開く」から開く。
          </p>
        </>
      );
    case 'image':
      // SVG も img で出すので、中のスクリプトは動かない
      return <img key={url} className="admin-file-image" src={url} alt={name} />;
    case 'video':
      return <video key={url} className="admin-file-image" src={url} controls preload="metadata" />;
    case 'audio':
      return <audio key={url} src={url} controls preload="metadata" />;
    default:
      return (
        <p className="admin-muted">
          この種類のファイルは画面に出さない。
          <a href={url} download={name}>
            ダウンロード
          </a>
        </p>
      );
  }
}
