'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { AdminMaterialsTree } from '@/components/admin/AdminMaterialsTree';
import { AdminMaterialView } from '@/components/admin/AdminMaterialView';
import { useAdminSession } from '@/components/admin/AdminSessionProvider';
import { formatDateTime } from '@/lib/admin/format';
import {
  ancestorDirs,
  buildTree,
  fetchMaterialsIndex,
  findFile,
  type MaterialsIndex,
} from '@/lib/admin/materials';

type IndexLoad =
  | { status: 'loading' }
  | { status: 'ready'; index: MaterialsIndex }
  | { status: 'error'; httpStatus: number };

/** 開いたファイルを URL の # に残し、読み込み直しても同じファイルを開く */
function pathFromHash(): string | null {
  const hash = window.location.hash.slice(1);
  if (!hash) return null;
  try {
    return decodeURIComponent(hash);
  } catch {
    return null;
  }
}

// materials の画面。一覧（/materials/.index.json）を 1 回読んで木を作り、押したファイルだけを読む。
// 一覧は記事リポジトリへの push で書き換わる。ここから書き換えはしない
export function AdminMaterials() {
  const { cdn, refreshCdnCookies } = useAdminSession();
  const [load, setLoad] = useState<IndexLoad>({ status: 'loading' });
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [selected, setSelected] = useState<string | null>(null);

  useEffect(() => {
    if (cdn.status !== 'ready') return;
    let cancelled = false;
    void fetchMaterialsIndex(refreshCdnCookies).then((result) => {
      if (cancelled) return;
      if (!result.ok) {
        setLoad({ status: 'error', httpStatus: result.status });
        return;
      }
      setLoad({ status: 'ready', index: result.index });
      const path = pathFromHash();
      if (path && result.index.files.some((f) => f.path === path)) {
        setSelected(path);
        setExpanded(new Set(ancestorDirs(path)));
      }
    });
    return () => {
      cancelled = true;
    };
    // refreshCdnCookies は変わらない。Cookie を取り直しても cdn.status は ready のままなので読み直さない
  }, [cdn.status, refreshCdnCookies]);

  const tree = useMemo(() => (load.status === 'ready' ? buildTree(load.index.files) : []), [load]);
  const file = selected ? findFile(tree, selected) : null;

  const toggle = useCallback((path: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);

  const select = useCallback((path: string) => {
    setSelected(path);
    window.history.replaceState(null, '', `#${encodeURIComponent(path)}`);
  }, []);

  if (cdn.status === 'pending') return <p className="admin-muted">確かめています…</p>;
  if (cdn.status === 'unavailable') return null;
  if (load.status === 'loading') return <p className="admin-muted">読み込んでいます…</p>;
  if (load.status === 'error') {
    return (
      <div className="admin-notice" role="alert">
        {load.httpStatus === 404
          ? 'materials はまだ同期されていない。記事リポジトリに push すると、webhook が置く。'
          : `materials の一覧を読めなかった（${load.httpStatus || '通信の失敗'}）。`}
      </div>
    );
  }

  const { index } = load;
  return (
    <div className="admin-panes">
      <section className="admin-list" aria-label="materials">
        <div className="admin-list-head">
          <div className="admin-list-title">
            <strong>materials</strong>
            <span>{index.files.length} ファイル</span>
          </div>
          <p className="admin-muted admin-materials-sync">
            <span className="admin-mono">{index.commit.slice(0, 7)}</span> を{' '}
            {formatDateTime(index.generatedAt)} に同期
          </p>
          {index.failed.length > 0 && (
            <details className="admin-materials-failed">
              <summary>置けなかったファイル {index.failed.length} 件</summary>
              <ul>
                {index.failed.map((f) => (
                  <li key={f.path}>
                    <span className="admin-mono">{f.path}</span>
                    <span className="admin-muted">{f.reason}</span>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
        {tree.length === 0 ? (
          <p className="admin-muted admin-list-empty">ファイルが無い。</p>
        ) : (
          <AdminMaterialsTree
            nodes={tree}
            expanded={expanded}
            selected={selected}
            onToggle={toggle}
            onSelect={select}
          />
        )}
      </section>
      <section className="admin-detail" aria-label="選んだファイル">
        {file ? (
          <AdminMaterialView file={file} />
        ) : (
          <p className="admin-muted">左の木からファイルを選ぶと、ここに中身が出る。</p>
        )}
      </section>
    </div>
  );
}
