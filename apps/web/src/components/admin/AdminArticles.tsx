'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AdminArticleDetail,
  type DetailLoad,
  type PreviewMode,
} from '@/components/admin/AdminArticleDetail';
import { AdminArticleList, type AdminArticleRow } from '@/components/admin/AdminArticleList';
import { useAdminSession } from '@/components/admin/AdminSessionProvider';
import { adminFetch, isArticlePageCurrent } from '@/lib/admin/api';
import {
  activitySummary,
  type AdminArticleDetail as Detail,
  type AdminArticleItem,
  displayState,
  type FilterKey,
  matchesFilter,
  needsReflectionCheck,
  pollIntervalMs,
  type SortKey,
  sortItems,
} from '@/lib/admin/articles';

/** 同じ記事の記事ページを確かめ直すまでの間隔 */
const RECHECK_MS = 5_000;

// articles の画面。一覧を読み直し続け、選んだ記事だけ本文を読む。更新は webhook の取り込みだけで、ここから書き換えはしない
export function AdminArticles() {
  const { cdn, refreshCdnCookies } = useAdminSession();
  const [items, setItems] = useState<AdminArticleItem[] | null>(null);
  const [listError, setListError] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  // 記事ページで今の版を確かめられた記事（slug → そのときの updated_at）
  const [confirmed, setConfirmed] = useState<ReadonlyMap<string, string>>(new Map());
  const [selected, setSelected] = useState<string | null>(null);
  const [sort, setSort] = useState<SortKey>('updated');
  const [filter, setFilter] = useState<FilterKey>('all');
  const [mode, setMode] = useState<PreviewMode>('article');
  const [load, setLoad] = useState<DetailLoad>({ status: 'idle' });
  const details = useRef(new Map<string, Detail>());
  const lastChecked = useRef(new Map<string, number>());
  const checking = useRef(new Set<string>());
  const confirmedRef = useRef(confirmed);
  confirmedRef.current = confirmed;

  // updated_at がまた変わった記事は、確かめ直すまで反映中に戻る
  const reflectedOf = useCallback(
    (list: AdminArticleItem[]) =>
      new Set(
        list.filter((i) => confirmedRef.current.get(i.slug) === i.updatedAt).map((i) => i.slug),
      ),
    [],
  );
  const reflected = useMemo(
    () =>
      new Set(
        (items ?? []).filter((i) => confirmed.get(i.slug) === i.updatedAt).map((i) => i.slug),
      ),
    [items, confirmed],
  );

  const states = useMemo(() => {
    const map = new Map<string, ReturnType<typeof displayState>>();
    for (const item of items ?? []) map.set(item.slug, displayState(item, now, reflected));
    return map;
  }, [items, now, reflected]);

  // 記事ページに今の版が出たかを確かめる（反映中の記事だけ、5 秒おき、同時に 3 本まで）
  const checkReflection = useCallback((list: AdminArticleItem[], at: number) => {
    for (const item of list) {
      if (checking.current.size >= 3) break;
      if (!needsReflectionCheck(item, at) || !item.userName || !item.updatedAt) continue;
      if (checking.current.has(item.slug)) continue;
      // この updated_at で一度確かめられたら、もう取りに行かない
      if (confirmedRef.current.get(item.slug) === item.updatedAt) continue;
      if (at - (lastChecked.current.get(item.slug) ?? 0) < RECHECK_MS) continue;
      checking.current.add(item.slug);
      lastChecked.current.set(item.slug, at);
      const { slug, userName, updatedAt } = item;
      void isArticlePageCurrent(userName, slug, updatedAt).then((current) => {
        checking.current.delete(slug);
        if (current) setConfirmed((prev) => new Map(prev).set(slug, updatedAt));
      });
    }
  }, []);

  const loadList = useCallback(async () => {
    const result = await adminFetch<{ articles: AdminArticleItem[] }>(
      '/articles',
      refreshCdnCookies,
    );
    const at = Date.now();
    setNow(at);
    if (!result.ok) {
      setListError(result.status);
      return null;
    }
    setListError(null);
    setItems(result.data.articles);
    checkReflection(result.data.articles, at);
    return result.data.articles;
  }, [refreshCdnCookies, checkReflection]);

  // 一覧の読み直し。進行中のものがあれば 3 秒、無ければ 15 秒。タブが裏にある間は止める
  const statesRef = useRef(states);
  statesRef.current = states;
  useEffect(() => {
    if (cdn.status !== 'ready') return;
    let timer: number | undefined;
    let stopped = false;
    let inFlight = false;
    const tick = async () => {
      window.clearTimeout(timer);
      if (inFlight || document.visibilityState !== 'visible') return;
      inFlight = true;
      let list: AdminArticleItem[] | null = null;
      try {
        list = await loadList();
      } finally {
        inFlight = false;
      }
      // 読んだばかりの一覧で間隔を決める（statesRef は次の描画まで前の一覧のまま）
      const at = Date.now();
      const current = list
        ? list.map((item) => displayState(item, at, reflectedOf(list ?? [])))
        : statesRef.current.values();
      if (!stopped) timer = window.setTimeout(() => void tick(), pollIntervalMs(current));
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') void tick();
    };
    void tick();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [cdn.status, loadList]);

  const selectedItem = items?.find((i) => i.slug === selected) ?? null;

  // 選んだ記事の本文を読む。前に読んだ版と updated_at が同じなら読み直さない
  useEffect(() => {
    if (!selectedItem) {
      setLoad({ status: 'idle' });
      return;
    }
    const cached = details.current.get(selectedItem.slug);
    if (cached && cached.updatedAt === selectedItem.updatedAt) {
      setLoad({ status: 'ok', detail: cached });
      return;
    }
    if (!selectedItem.title) {
      setLoad({ status: 'missing' });
      return;
    }
    let cancelled = false;
    if (!cached) setLoad({ status: 'loading' });
    void adminFetch<Detail>(
      `/articles/${encodeURIComponent(selectedItem.slug)}`,
      refreshCdnCookies,
    ).then((result) => {
      if (cancelled) return;
      if (result.ok) {
        details.current.set(result.data.slug, result.data);
        setLoad({ status: 'ok', detail: result.data });
      } else {
        setLoad(
          result.status === 404
            ? { status: 'missing' }
            : { status: 'error', httpStatus: result.status },
        );
      }
    });
    return () => {
      cancelled = true;
    };
  }, [selectedItem?.slug, selectedItem?.updatedAt, selectedItem?.title, refreshCdnCookies]);

  const rows: AdminArticleRow[] = useMemo(
    () =>
      sortItems(items ?? [], sort)
        .map((item) => ({ item, state: states.get(item.slug) ?? 'reflected' }))
        .filter((row) => matchesFilter(row.state, filter)),
    [items, sort, states, filter],
  );
  const activity = useMemo(() => activitySummary(items ?? [], states), [items, states]);

  if (cdn.status === 'pending') return <p className="admin-muted">確かめています…</p>;
  if (cdn.status === 'unavailable') return null;
  if (items === null) {
    return listError === null ? (
      <p className="admin-muted">読み込んでいます…</p>
    ) : (
      <div className="admin-notice" data-tone="danger" role="alert">
        記事の一覧を読めませんでした（{listError || '通信の失敗'}）。
      </div>
    );
  }

  return (
    <>
      {listError !== null && (
        <div className="admin-notice" data-tone="danger" role="alert">
          一覧を読み直せませんでした（{listError || '通信の失敗'}）。前に読んだ一覧を出しています。
        </div>
      )}
      <div className="admin-panes">
        <AdminArticleList
          rows={rows}
          total={items.length}
          selected={selected}
          onSelect={setSelected}
          sort={sort}
          onSort={setSort}
          filter={filter}
          onFilter={setFilter}
          activity={activity}
        />
        {selectedItem ? (
          <AdminArticleDetail
            item={selectedItem}
            state={states.get(selectedItem.slug) ?? 'reflected'}
            load={load}
            mode={mode}
            onMode={setMode}
          />
        ) : (
          <section className="admin-detail" aria-label="選んだ記事">
            <p className="admin-muted">記事を選ぶと、ここに本文と OGP を出します。</p>
          </section>
        )}
      </div>
    </>
  );
}
