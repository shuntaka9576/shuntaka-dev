import { type DisplayState, STATE_LABELS } from '@/lib/admin/articles';

// 記事の状態のバッジ。進行中（取り込み中、反映中）は回る印を付ける
export function AdminStateBadge({ state }: { state: DisplayState }) {
  const moving = state === 'importing' || state === 'reflecting';
  return (
    <span className="admin-badge" data-state={state}>
      {moving && (
        <svg className="admin-spin" viewBox="0 0 16 16" aria-hidden="true">
          <circle
            cx="8"
            cy="8"
            r="6"
            fill="none"
            stroke="currentColor"
            strokeOpacity="0.25"
            strokeWidth="2"
          />
          <path
            d="M8 2a6 6 0 0 1 6 6"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
          />
        </svg>
      )}
      {STATE_LABELS[state]}
    </span>
  );
}
