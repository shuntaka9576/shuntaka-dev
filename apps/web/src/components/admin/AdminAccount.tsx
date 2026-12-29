'use client';

import { useCallback, useEffect, useState } from 'react';
import { useAdminSession } from '@/components/admin/AdminSessionProvider';
import { getAuthClient, SESSION_NOT_FRESH } from '@/lib/admin/authClient';
import { formatDateTime } from '@/lib/admin/format';

interface PasskeyRow {
  id: string;
  name?: string | null;
  createdAt: Date | string;
  deviceType?: string;
  backedUp?: boolean;
}

interface SessionRow {
  id: string;
  token: string;
  createdAt: Date | string;
  expiresAt: Date | string;
  userAgent?: string | null;
  ipAddress?: string | null;
}

interface AccountRow {
  id: string;
  providerId: string;
  createdAt: Date | string;
}

type Loadable<T> =
  | { state: 'loading' }
  | { state: 'ok'; rows: T[] }
  | { state: 'error'; code?: string };

const NOT_FRESH_MESSAGE =
  'この操作は、ログインして間もないセッションでだけできます。ログインし直してください。';

/** Better Auth のクライアントの error から code を取り出す（code の無い形もある） */
function codeOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  return typeof error.code === 'string' ? error.code : undefined;
}

function errorText(code: string | undefined, fallback: string) {
  return code === SESSION_NOT_FRESH ? NOT_FRESH_MESSAGE : fallback;
}

// account の画面。パスキー、ログイン中のセッション、連携しているアカウントを見て、足したり消したりする
export function AdminAccount() {
  const { user, sessionId, reauthenticate } = useAdminSession();
  const [passkeys, setPasskeys] = useState<Loadable<PasskeyRow>>({ state: 'loading' });
  const [sessions, setSessions] = useState<Loadable<SessionRow>>({ state: 'loading' });
  const [accounts, setAccounts] = useState<Loadable<AccountRow>>({ state: 'loading' });
  const [passkeyName, setPasskeyName] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; notFresh: boolean } | null>(null);

  const load = useCallback(async () => {
    const client = getAuthClient();
    const [p, s, a] = await Promise.all([
      client.passkey.listUserPasskeys(),
      client.listSessions(),
      client.listAccounts(),
    ]);
    setPasskeys(
      p.error ? { state: 'error', code: codeOf(p.error) } : { state: 'ok', rows: p.data ?? [] },
    );
    setSessions(
      s.error ? { state: 'error', code: codeOf(s.error) } : { state: 'ok', rows: s.data ?? [] },
    );
    setAccounts(
      a.error ? { state: 'error', code: codeOf(a.error) } : { state: 'ok', rows: a.data ?? [] },
    );
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const run = async (action: () => Promise<{ error: unknown }>, fallback: string) => {
    setBusy(true);
    setMessage(null);
    try {
      const { error } = await action();
      if (error) {
        const code = codeOf(error);
        setMessage({ text: errorText(code, fallback), notFresh: code === SESSION_NOT_FRESH });
      }
      await load();
    } catch {
      setMessage({ text: fallback, notFresh: false });
    } finally {
      setBusy(false);
    }
  };

  const addPasskey = () =>
    run(async () => {
      const result = await getAuthClient().passkey.addPasskey({
        name: passkeyName.trim() || undefined,
      });
      if (!result.error) setPasskeyName('');
      return result;
    }, 'パスキーを登録できませんでした。');

  const deletePasskey = (row: PasskeyRow) => {
    if (!window.confirm(`パスキー「${row.name || '名前なし'}」を消しますか。`)) return;
    void run(
      () => getAuthClient().passkey.deletePasskey({ id: row.id }),
      'パスキーを消せませんでした。',
    );
  };

  const revokeSession = (row: SessionRow) =>
    run(
      () => getAuthClient().revokeSession({ token: row.token }),
      'セッションを終了できませんでした。',
    );

  const revokeOthers = () => {
    if (!window.confirm('このセッションのほかを、すべて終了しますか。')) return;
    void run(() => getAuthClient().revokeOtherSessions(), 'セッションを終了できませんでした。');
  };

  return (
    <>
      {message && (
        <div className="admin-notice" data-tone="danger" role="alert">
          <span>{message.text}</span>
          {message.notFresh && (
            <button type="button" className="admin-button" onClick={() => void reauthenticate()}>
              ログインし直す
            </button>
          )}
        </div>
      )}

      <section className="admin-section">
        <h2>アカウント</h2>
        <table className="admin-table">
          <tbody>
            <tr>
              <th scope="row">名前</th>
              <td>{user.name}</td>
            </tr>
            <tr>
              <th scope="row">メール</th>
              <td>{user.email}</td>
            </tr>
            <tr>
              <th scope="row">連携</th>
              <td>
                {accounts.state === 'ok'
                  ? accounts.rows
                      .map((a) => `${a.providerId}（${formatDateTime(a.createdAt)} から）`)
                      .join('、') || 'なし'
                  : accounts.state === 'error'
                    ? '読めませんでした'
                    : '…'}
              </td>
            </tr>
          </tbody>
        </table>
      </section>

      <section className="admin-section">
        <div className="admin-section-head">
          <h2>パスキー</h2>
          <form
            className="admin-form"
            onSubmit={(e) => {
              e.preventDefault();
              void addPasskey();
            }}
          >
            <input
              className="admin-input"
              type="text"
              placeholder="名前（例: MacBook）"
              aria-label="パスキーの名前"
              maxLength={64}
              value={passkeyName}
              onChange={(e) => setPasskeyName(e.target.value)}
            />
            <button type="submit" className="admin-button" disabled={busy}>
              パスキーを登録
            </button>
          </form>
        </div>
        <Rows
          data={passkeys}
          empty="パスキーはまだありません。"
          errorFallback="パスキーを読めませんでした。"
          head={['名前', '登録', '種類', '']}
          render={(row) => (
            <tr key={row.id}>
              <td>{row.name || '名前なし'}</td>
              <td className="admin-mono">{formatDateTime(row.createdAt)}</td>
              <td>
                {row.deviceType === 'multiDevice' ? '同期' : '端末のみ'}
                {row.backedUp ? '・バックアップ済み' : ''}
              </td>
              <td className="admin-actions">
                <button
                  type="button"
                  className="admin-button"
                  onClick={() => deletePasskey(row)}
                  disabled={busy}
                >
                  消す
                </button>
              </td>
            </tr>
          )}
        />
      </section>

      <section className="admin-section">
        <div className="admin-section-head">
          <h2>セッション</h2>
          <button type="button" className="admin-button" onClick={revokeOthers} disabled={busy}>
            ほかのセッションをすべて終了
          </button>
        </div>
        <Rows
          data={sessions}
          empty="セッションはありません。"
          errorFallback="セッションを読めませんでした。"
          head={['ログイン', '期限', 'ブラウザ', '']}
          render={(row) => (
            <tr key={row.id}>
              <td className="admin-mono">
                {formatDateTime(row.createdAt)}
                {row.id === sessionId && <span className="admin-tag">このセッション</span>}
              </td>
              <td className="admin-mono">{formatDateTime(row.expiresAt)}</td>
              <td>
                {row.userAgent || '不明'}
                {row.ipAddress && <div className="admin-muted admin-mono">{row.ipAddress}</div>}
              </td>
              <td className="admin-actions">
                {row.id !== sessionId && (
                  <button
                    type="button"
                    className="admin-button"
                    onClick={() => void revokeSession(row)}
                    disabled={busy}
                  >
                    終了
                  </button>
                )}
              </td>
            </tr>
          )}
        />
      </section>
    </>
  );
}

function Rows<T>({
  data,
  empty,
  errorFallback,
  head,
  render,
}: {
  data: Loadable<T>;
  empty: string;
  errorFallback: string;
  head: string[];
  render: (row: T) => React.ReactNode;
}) {
  if (data.state === 'loading') return <p className="admin-muted">読み込んでいます…</p>;
  if (data.state === 'error')
    return <p className="admin-muted">{errorText(data.code, errorFallback)}</p>;
  if (data.rows.length === 0) return <p className="admin-muted">{empty}</p>;
  return (
    <table className="admin-table">
      <thead>
        <tr>
          {head.map((h, i) => (
            <th key={h || i} scope="col">
              {h}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>{data.rows.map(render)}</tbody>
    </table>
  );
}
