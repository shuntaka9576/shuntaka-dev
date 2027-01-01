'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';
import { initialOf } from '@/lib/admin/format';

const TABS = [
  { href: '/admin', label: 'articles' },
  { href: '/admin/materials', label: 'materials' },
  { href: '/admin/analytics', label: 'analytics' },
  { href: '/admin/account', label: 'account' },
] as const;

interface AdminFrameProps {
  /** ログイン中の利用者。確かめている間は null */
  userName: string | null;
  onSignOut?: () => void;
  signingOut?: boolean;
  children: ReactNode;
}

// 管理画面の外枠（ヘッダー、タブ、本文）。サイトへのリンクは全体を読み直す <a> にする
// (クライアント側の遷移で /admin とサイトのページを行き来させない。Clarity.tsx を参照)
export function AdminFrame({ userName, onSignOut, signingOut, children }: AdminFrameProps) {
  const pathname = usePathname();
  const current = (href: string) =>
    href === '/admin' ? pathname === '/admin' : pathname?.startsWith(href);

  return (
    <div className="admin">
      <header className="admin-header">
        <div className="admin-wrap">
          <a className="admin-brand" href="/">
            <strong>shuntaka.dev</strong>
            <span>admin</span>
          </a>
          {userName !== null && (
            <div className="admin-session">
              <span className="admin-avatar" aria-hidden="true">
                {initialOf(userName)}
              </span>
              <span className="admin-session-label">{userName}</span>
              {onSignOut && (
                <button
                  type="button"
                  className="admin-button"
                  onClick={onSignOut}
                  disabled={signingOut}
                >
                  ログアウト
                </button>
              )}
            </div>
          )}
        </div>
      </header>
      <nav className="admin-tabs" aria-label="管理画面">
        <div className="admin-wrap">
          {TABS.map((tab) => (
            <Link
              key={tab.href}
              href={tab.href}
              prefetch={false}
              aria-current={current(tab.href) ? 'page' : undefined}
            >
              {tab.label}
            </Link>
          ))}
        </div>
      </nav>
      <main className="admin-main">
        <div className="admin-wrap">{children}</div>
      </main>
    </div>
  );
}
