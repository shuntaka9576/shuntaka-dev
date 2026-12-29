'use client';

import { useEffect, useState } from 'react';
import { getAuthClient } from '@/lib/admin/authClient';
import { ADMIN_LOGIN_PATH, ADMIN_PATH } from '@/lib/admin/paths';

type Phase = 'checking' | 'idle' | 'busy';

// ログイン画面。パスキーが主で、GitHub は最初の登録とパスキーを失くしたときに使う。
// どちらも、許された利用者でなければログインできない（判定は apps/auth）
export function AdminLogin() {
  const [phase, setPhase] = useState<Phase>('checking');
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    // GitHub から戻ってきて失敗したときは、apps/auth が ?error= を付けてここへ戻す
    if (new URLSearchParams(window.location.search).has('error')) {
      setMessage('ログインできませんでした。');
    }
    // ログインのサーバー（apps/auth）が答えないときは、ボタンを押す前にそう出す
    const unreachable = () => setMessage('ログインのサーバーに繋がりません。');
    getAuthClient()
      .getSession()
      .then(
        ({ data, error }) => {
          if (data) {
            window.location.replace(ADMIN_PATH);
            return;
          }
          if (error && (!error.status || error.status >= 500)) unreachable();
          setPhase('idle');
        },
        () => {
          unreachable();
          setPhase('idle');
        },
      );
  }, []);

  const withPasskey = async () => {
    setPhase('busy');
    setMessage(null);
    const result = await getAuthClient().signIn.passkey();
    if (result.error) {
      setMessage('パスキーでログインできませんでした。');
      setPhase('idle');
      return;
    }
    window.location.replace(ADMIN_PATH);
  };

  const withGithub = async () => {
    setPhase('busy');
    setMessage(null);
    // 成功すると GitHub へ移る（Better Auth のクライアントが移す）
    const result = await getAuthClient().signIn.social({
      provider: 'github',
      callbackURL: ADMIN_PATH,
      errorCallbackURL: ADMIN_LOGIN_PATH,
    });
    if (result.error) {
      setMessage('GitHub でログインを始められませんでした。');
      setPhase('idle');
    }
  };

  return (
    <div className="admin">
      <div className="admin-login">
        <div className="admin-section">
          <h1>shuntaka.dev admin</h1>
          {message && (
            <div className="admin-notice" data-tone="danger" role="alert">
              {message}
            </div>
          )}
          <button
            type="button"
            className="admin-button"
            data-variant="primary"
            data-size="lg"
            onClick={() => void withPasskey()}
            disabled={phase !== 'idle'}
          >
            パスキーでログイン
          </button>
          <button
            type="button"
            className="admin-button"
            data-size="lg"
            onClick={() => void withGithub()}
            disabled={phase !== 'idle'}
          >
            GitHub でログイン
          </button>
          <p className="admin-muted">
            パスキーは、GitHub でログインしたあと account の画面で登録できます。
          </p>
        </div>
      </div>
    </div>
  );
}
