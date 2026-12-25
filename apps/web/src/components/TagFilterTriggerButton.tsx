'use client';

import { useTagFilter } from '@/components/TagFilterProvider';

/** Lucide "tag" 相当 */
function TagIcon() {
  return (
    <svg
      width="24"
      height="24"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42z" />
      <circle cx="7.5" cy="7.5" r="0.5" fill="currentColor" />
    </svg>
  );
}

/**
 * コンテンツカラムの右下に固定表示する TagFilterModal のトリガー。
 * コンテンツ幅と同じ max-width + padding のラッパーで右端を揃える。
 */
export function TagFilterTriggerButton() {
  const { openTagModal, filtering, tagModalOpen } = useTagFilter();

  if (tagModalOpen) return null;

  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-6 z-40">
      <div className="mx-auto max-w-[calc(var(--layout-list-max)+4rem)] px-8 max-sm:px-4">
        <div className="flex justify-end">
          <button
            type="button"
            onClick={openTagModal}
            aria-label="タグで絞り込む"
            className={`pointer-events-auto relative inline-flex h-14 w-14 items-center justify-center rounded-[var(--radius-full)] border border-[var(--color-border)] bg-[var(--color-surface-raised)] shadow-[var(--shadow-2)] ${
              filtering ? 'text-[var(--color-text)]' : 'text-[var(--color-text-muted)]'
            }`}
          >
            <TagIcon />
            {filtering && (
              <span
                aria-hidden="true"
                className="absolute top-1.5 right-1.5 h-2 w-2 rounded-[var(--radius-full)] bg-[var(--color-text)]"
              />
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
