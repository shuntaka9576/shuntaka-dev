'use client';

import { AdminStateBadge } from '@/components/admin/AdminStateBadge';
import {
  type AdminArticleItem,
  type DisplayState,
  FILTER_LABELS,
  type FilterKey,
  SORT_LABELS,
  type SortKey,
} from '@/lib/admin/articles';
import { formatDateTime } from '@/lib/admin/format';

export interface AdminArticleRow {
  item: AdminArticleItem;
  state: DisplayState;
}

interface AdminArticleListProps {
  rows: AdminArticleRow[];
  total: number;
  selected: string | null;
  onSelect: (slug: string) => void;
  sort: SortKey;
  onSort: (sort: SortKey) => void;
  filter: FilterKey;
  onFilter: (filter: FilterKey) => void;
  /** 進行中の取り込みなど、一覧の上に出す行 */
  activity: string[];
}

function metaOf(item: AdminArticleItem, sort: SortKey): string {
  if (!item.updatedAt && !item.createdAt) return `取り込み前 · ${item.slug}`;
  const [label, value] =
    sort === 'created' ? ['作成', item.createdAt] : ['更新', item.updatedAt ?? item.createdAt];
  return `${label} ${formatDateTime(value)} · ${item.slug}`;
}

// articles の左の一覧（絞り込み、並べ替え、記事ごとの状態）
export function AdminArticleList({
  rows,
  total,
  selected,
  onSelect,
  sort,
  onSort,
  filter,
  onFilter,
  activity,
}: AdminArticleListProps) {
  return (
    <section className="admin-list" aria-label="記事">
      <div className="admin-list-head">
        <div className="admin-list-title">
          <strong>記事</strong>
          <span>{rows.length === total ? `${total} 本` : `${rows.length} / ${total} 本`}</span>
        </div>
        <div className="admin-controls">
          <div className="admin-segmented" role="group" aria-label="絞り込み">
            {(Object.keys(FILTER_LABELS) as FilterKey[]).map((key) => (
              <button
                key={key}
                type="button"
                className="admin-button"
                aria-pressed={filter === key}
                onClick={() => onFilter(key)}
              >
                {FILTER_LABELS[key]}
              </button>
            ))}
          </div>
          <label className="admin-sort">
            並び
            <select
              className="admin-select"
              value={sort}
              onChange={(e) => onSort(e.target.value as SortKey)}
            >
              {(Object.keys(SORT_LABELS) as SortKey[]).map((key) => (
                <option key={key} value={key}>
                  {SORT_LABELS[key]}
                </option>
              ))}
            </select>
          </label>
        </div>
        {activity.length > 0 && (
          <ul className="admin-activity" aria-live="polite">
            {activity.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        )}
      </div>
      {rows.length === 0 ? (
        <p className="admin-muted admin-list-head">該当する記事はありません。</p>
      ) : (
        <ul className="admin-items">
          {rows.map(({ item, state }) => (
            <li key={item.slug} className="admin-item">
              <button
                type="button"
                aria-current={selected === item.slug ? 'true' : undefined}
                onClick={() => onSelect(item.slug)}
              >
                <span className="admin-item-text">
                  <span className="admin-item-title">{item.title ?? item.slug}</span>
                  <span className="admin-item-meta">{metaOf(item, sort)}</span>
                </span>
                <AdminStateBadge state={state} />
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
