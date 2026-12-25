'use client';

import { ActiveTagBar } from '@/components/ActiveTagBar';
import { useTagFilter } from '@/components/TagFilterProvider';

/**
 * トップ (記事一覧) 上部に「今何で絞り込んでいるか」を表示するアイランド。
 * 選択タグ chip を並べ、× で個別解除 / クリアで一括解除できる。
 * 選択タグが 0 件のときは何も描画しない (`ActiveTagBar` が null を返す)。
 */
export function ActiveFilterBar() {
  const { selected, mode, totalCount, toggleTag, clear } = useTagFilter();

  return (
    <ActiveTagBar
      selected={selected}
      mode={mode}
      hitCount={totalCount}
      onRemoveTag={toggleTag}
      onClear={clear}
    />
  );
}
