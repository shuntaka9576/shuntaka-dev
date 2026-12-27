'use client';

import { useEffect, useRef, useState } from 'react';
import { useColorTheme } from '@/components/ThemeProvider';
import { renderXPost, xPostUrl } from '@/lib/x-embed';

interface XEmbedProps {
  id: string;
}

export function XEmbed({ id }: XEmbedProps) {
  const targetRef = useRef<HTMLDivElement>(null);
  const { colorMode } = useColorTheme();
  // 一度描画できたら、配色を切り替えて描き直す間も前の描画を出したままにする
  const [rendered, setRendered] = useState(false);

  useEffect(() => {
    const target = targetRef.current;
    if (!target) return;

    // 新しい描画は別の箱に作り、できあがってから前の描画と入れ替える
    const slot = document.createElement('div');
    target.append(slot);
    let cancelled = false;
    let done = false;

    renderXPost(id, slot, colorMode).then(
      (post) => {
        if (cancelled) return;
        done = true;
        if (post) {
          target.replaceChildren(slot);
          setRendered(true);
        } else {
          target.replaceChildren();
          setRendered(false);
        }
      },
      () => {
        if (cancelled) return;
        done = true;
        target.replaceChildren();
        setRendered(false);
      },
    );

    return () => {
      cancelled = true;
      if (!done) slot.remove();
    };
  }, [id, colorMode]);

  return (
    <div className="tweet-container">
      {!rendered && (
        <a className="tweet-fallback" href={xPostUrl(id)} target="_blank" rel="noopener noreferrer">
          View this post on X
        </a>
      )}
      <div ref={targetRef} />
    </div>
  );
}
