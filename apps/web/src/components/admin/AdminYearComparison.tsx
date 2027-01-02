'use client';

import { type CSSProperties, useState } from 'react';
import {
  type CategoryRow,
  formatDiff,
  type Site,
  SITE_LABELS,
  SITES,
  type YearComparison,
} from '@/lib/admin/analytics';
import { formatDateTime } from '@/lib/admin/format';
import { AdminYearChart } from './AdminYearChart';

/** はじめに出すカテゴリの数。残りはボタンで出す */
const INITIAL_ROWS = 20;
/** まとめの行に並べるカテゴリの数 */
const SUMMARY_ITEMS = 5;

interface AdminYearComparisonProps {
  comparison: YearComparison;
  /** 選べる年（新しい順） */
  selectableYears: number[];
  onYear: (year: number) => void;
  /** カテゴリを数えるサイト。null は全部 */
  site: Site | null;
  onSite: (site: Site | null) => void;
  /** Zenn、DevelopersIO、Speaker Deck の記録を取り込んだ日時 */
  syncedAt: string;
}

const listText = (rows: CategoryRow[], text: (row: CategoryRow) => string) =>
  rows.length === 0 ? 'なし' : rows.slice(0, SUMMARY_ITEMS).map(text).join('、');
const diffText = (row: CategoryRow) => `${row.category}（${formatDiff(row.diff)}）`;

// 選んだ年を過去の各年と並べて比べる（サイトごとの本数と、カテゴリごとの本数）
export function AdminYearComparison({
  comparison,
  selectableYears,
  onYear,
  site,
  onSite,
  syncedAt,
}: AdminYearComparisonProps) {
  const [showAll, setShowAll] = useState(false);
  const { year, years, until, totals, rows } = comparison;
  const index = years.indexOf(year);
  // 狭い画面でも最近の年が見えるよう、表は新しい年から並べる
  const newestFirst = years.map((y, i) => ({ y, i })).reverse();
  const sums = years.map((_, i) => SITES.reduce((n, s) => n + (totals[s][i] ?? 0), 0));
  const columns = [
    { key: 'all', label: '合計', counts: sums },
    ...SITES.map((s) => ({ key: s, label: SITE_LABELS[s], counts: totals[s] })),
  ];
  // 濃さは全カテゴリで同じ縮尺にする
  const maxCount = Math.max(1, ...rows.flatMap((row) => row.counts));
  const visible = showAll ? rows : rows.slice(0, INITIAL_ROWS);
  const hasPrevious = index > 0;
  const byDiff = rows.toSorted((a, b) => b.diff - a.diff);

  return (
    <>
      <section className="admin-section" aria-labelledby="analytics-years">
        <div className="admin-section-head">
          <h2 id="analytics-years">年ごとの本数</h2>
          <label className="admin-sort">
            年
            <select
              className="admin-select"
              value={year}
              onChange={(e) => onYear(Number(e.target.value))}
            >
              {selectableYears.map((y) => (
                <option key={y} value={y}>
                  {y}
                </option>
              ))}
            </select>
          </label>
        </div>
        <AdminYearChart comparison={comparison} selectableYears={selectableYears} onYear={onYear} />
        <details className="admin-analytics-details">
          <summary>表で見る</summary>
          <div className="admin-analytics-scroll">
            <table className="admin-table admin-analytics-table">
              <thead>
                <tr>
                  <th scope="col">年</th>
                  {columns.map(({ key, label }) => (
                    <th key={key} scope="col" data-numeric>
                      {label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {newestFirst.map(({ y, i }) => (
                  <tr key={y} data-selected={y === year || undefined}>
                    <th scope="row">{y}</th>
                    {columns.map(({ key, counts }) => {
                      const count = counts[i] ?? 0;
                      return (
                        <td key={key} data-numeric data-zero={count === 0 || undefined}>
                          {count}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
        <p className="admin-muted admin-analytics-note">
          {until !== null && `${year}年は途中なので、どの年も ${until} までで数えています。`}
          shuntaka.dev は tech の記事だけです。Zenn、DevelopersIO、Speaker Deck は{' '}
          {formatDateTime(syncedAt)} に取り込んだものです。
        </p>
      </section>

      <section className="admin-section" aria-labelledby="analytics-categories">
        <div className="admin-section-head">
          <h2 id="analytics-categories">カテゴリ</h2>
          <div className="admin-segmented" role="group" aria-label="サイト">
            {[null, ...SITES].map((s) => (
              <button
                key={s ?? 'all'}
                type="button"
                className="admin-button"
                aria-pressed={site === s}
                onClick={() => onSite(s)}
              >
                {s === null ? 'すべて' : SITE_LABELS[s]}
              </button>
            ))}
          </div>
        </div>
        {hasPrevious && (
          <dl className="admin-analytics-summary">
            <div>
              <dt>前年より多い</dt>
              <dd>
                {listText(
                  byDiff.filter((r) => r.diff > 0),
                  diffText,
                )}
              </dd>
            </div>
            <div>
              <dt>前年より少ない</dt>
              <dd>{listText(byDiff.filter((r) => r.diff < 0).reverse(), diffText)}</dd>
            </div>
            <div>
              <dt>初めて書いた</dt>
              <dd>
                {listText(
                  rows.filter((r) => r.isNew),
                  (r) => `${r.category}（${r.count}）`,
                )}
              </dd>
            </div>
          </dl>
        )}
        {rows.length === 0 ? (
          <p className="admin-muted">該当する記事はありません。</p>
        ) : (
          <div className="admin-analytics-scroll">
            <table className="admin-table admin-analytics-table">
              <thead>
                <tr>
                  <th scope="col">カテゴリ</th>
                  {newestFirst.map(({ y }) => (
                    <th key={y} scope="col" data-numeric data-selected={y === year || undefined}>
                      {y}
                    </th>
                  ))}
                  {hasPrevious && (
                    <th scope="col" data-numeric>
                      前年との差
                    </th>
                  )}
                </tr>
              </thead>
              <tbody>
                {visible.map((row) => (
                  <tr key={row.category}>
                    <th scope="row">{row.category}</th>
                    {newestFirst.map(({ y, i }) => {
                      const count = row.counts[i] ?? 0;
                      return (
                        <td
                          key={y}
                          className="admin-analytics-heat"
                          data-numeric
                          data-zero={count === 0 || undefined}
                          data-selected={i === index || undefined}
                          style={{ '--ratio': count / maxCount } as CSSProperties}
                        >
                          {count}
                        </td>
                      );
                    })}
                    {hasPrevious && <td data-numeric>{formatDiff(row.diff)}</td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="admin-muted admin-analytics-note">
          1 本の記事に複数のカテゴリがあれば、それぞれに数えます。タグの無い記事は入りません。
          Speaker Deck にはタグが無いので、スライドの題名に出てくる語から決めています。
        </p>
        {rows.length > INITIAL_ROWS && (
          <button
            type="button"
            className="admin-button"
            aria-expanded={showAll}
            onClick={() => setShowAll((prev) => !prev)}
          >
            {showAll ? '上位だけ表示' : `すべて表示（${rows.length}）`}
          </button>
        )}
      </section>
    </>
  );
}
