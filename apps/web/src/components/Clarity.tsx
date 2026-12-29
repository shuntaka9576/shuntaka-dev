'use client';

import ClarityScript from '@microsoft/clarity';
import { useEffect } from 'react';
import { isAdminPath } from '@/lib/admin/paths';
import { CLARITY_PROJECT_ID, isClarityEnabled } from '@/lib/clarity';

export function Clarity() {
  useEffect(() => {
    if (!isClarityEnabled()) return;
    // /admin (管理画面) は画面を記録させない。ルートの layout が最初に描かれたときの URL で決める
    // (サイトのページから /admin へ移るリンクは置かない。/admin からサイトへは全体を読み直すリンクで移る)
    if (isAdminPath(window.location.pathname)) return;
    ClarityScript.init(CLARITY_PROJECT_ID);
  }, []);

  return null;
}
