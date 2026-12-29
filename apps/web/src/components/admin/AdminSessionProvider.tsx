'use client';

import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { AdminFrame } from '@/components/admin/AdminFrame';
import { getAuthClient } from '@/lib/admin/authClient';
import { issueCdnCookies, refreshDelayMs } from '@/lib/admin/cdnCookies';
import { ADMIN_LOGIN_PATH } from '@/lib/admin/paths';

export interface AdminUser {
  id: string;
  name: string;
  email: string;
}

/** /api/admin/* と /materials/* を読むための署名付き Cookie の状態 */
export type CdnCookieState =
  | { status: 'pending' }
  | { status: 'ready'; expiresAt: Date }
  // 503 は署名の鍵が無い（手元で鍵を置いていない）。403 は許可リストに無い利用者。0 は通信の失敗
  | { status: 'unavailable'; httpStatus: number };

interface AdminSessionValue {
  user: AdminUser;
  sessionId: string;
  cdn: CdnCookieState;
  /** Cookie を取り直す。403 を受けたときに 1 回だけ呼んでやり直す */
  refreshCdnCookies: () => Promise<boolean>;
  /** ログインし直す（ログアウトしてログイン画面へ） */
  reauthenticate: () => Promise<void>;
}

const AdminSessionContext = createContext<AdminSessionValue | null>(null);

export function useAdminSession(): AdminSessionValue {
  const value = useContext(AdminSessionContext);
  if (!value) throw new Error('useAdminSession must be used inside AdminSessionProvider');
  return value;
}

const toLogin = () => window.location.replace(ADMIN_LOGIN_PATH);

// ログインを確かめ、署名付き Cookie を発行させてから中身を出す。
// セッションの期限が切れていれば（Cookie の発行が 401 なら）ログイン画面へ戻す
export function AdminSessionProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<{ user: AdminUser; sessionId: string } | null>(null);
  const [cdn, setCdn] = useState<CdnCookieState>({ status: 'pending' });
  const [failed, setFailed] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  const inflight = useRef<Promise<boolean> | null>(null);
  const refreshRef = useRef<() => Promise<boolean>>(async () => false);

  const refreshCdnCookies = useCallback(() => {
    inflight.current ??= (async () => {
      const result = await issueCdnCookies();
      if (result.ok) {
        setCdn({ status: 'ready', expiresAt: result.expiresAt });
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(
          () => void refreshRef.current(),
          refreshDelayMs(result.expiresAt),
        );
        return true;
      }
      if (result.status === 401) {
        toLogin();
        return false;
      }
      setCdn({ status: 'unavailable', httpStatus: result.status });
      return false;
    })().finally(() => {
      inflight.current = null;
    });
    return inflight.current;
  }, []);
  refreshRef.current = refreshCdnCookies;

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const { data } = await getAuthClient().getSession();
        if (cancelled) return;
        if (!data) {
          toLogin();
          return;
        }
        setSession({
          user: { id: data.user.id, name: data.user.name, email: data.user.email },
          sessionId: data.session.id,
        });
        await refreshCdnCookies();
      } catch {
        if (!cancelled) setFailed(true);
      }
    })();
    return () => {
      cancelled = true;
      window.clearTimeout(timer.current);
    };
  }, [refreshCdnCookies]);

  // 裏に回ったタブではタイマーが遅れるので、戻ってきたときに期限が近ければ取り直す
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== 'visible' || cdn.status !== 'ready') return;
      if (cdn.expiresAt.getTime() - Date.now() < 5 * 60_000) void refreshCdnCookies();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [cdn, refreshCdnCookies]);

  const signOut = useCallback(async () => {
    setSigningOut(true);
    try {
      // apps/auth はログアウトの応答で署名付き Cookie も消す
      await getAuthClient().signOut();
    } finally {
      toLogin();
    }
  }, []);

  const value = useMemo<AdminSessionValue | null>(
    () =>
      session && {
        ...session,
        cdn,
        refreshCdnCookies,
        reauthenticate: signOut,
      },
    [session, cdn, refreshCdnCookies, signOut],
  );

  return (
    <AdminFrame
      userName={session?.user.name ?? null}
      onSignOut={() => void signOut()}
      signingOut={signingOut}
    >
      {failed ? (
        <div className="admin-notice" data-tone="danger" role="alert">
          <span>ログインの状態を確かめられませんでした。</span>
          <button type="button" className="admin-button" onClick={() => window.location.reload()}>
            読み直す
          </button>
        </div>
      ) : value ? (
        <AdminSessionContext.Provider value={value}>
          {cdn.status === 'unavailable' && (
            <div className="admin-notice" data-tone="danger" role="alert">
              <span>
                {cdn.httpStatus === 503
                  ? '記事と materials を読む Cookie を発行できません（署名の鍵が設定されていません）。'
                  : cdn.httpStatus === 403
                    ? 'このアカウントは、記事と materials を読むことを許されていません。'
                    : '記事と materials を読む Cookie を発行できませんでした。'}
              </span>
              <button
                type="button"
                className="admin-button"
                onClick={() => void refreshCdnCookies()}
              >
                もう一度
              </button>
            </div>
          )}
          {children}
        </AdminSessionContext.Provider>
      ) : (
        <p className="admin-muted">確かめています…</p>
      )}
    </AdminFrame>
  );
}
