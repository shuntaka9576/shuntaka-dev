// 初回切り替え時、認証導入前のオリジンには資格情報を送らない。
// API の公開記事・moments だけをビルドとサーバー描画から読む。
export async function fetchDevApi(
  url: string,
  options: RequestInit | undefined,
  password: string | undefined,
  send: (url: string, options: RequestInit) => Promise<Response> = fetch,
) {
  const target = new URL(url);
  if (target.origin !== 'https://shuntaka.me' || !target.pathname.startsWith('/api/users/')) {
    throw new Error('Unexpected dev API destination');
  }
  const request = { ...options, redirect: 'error', cache: 'no-store' } as const;
  const response = await send(url, request);
  if (
    response.status !== 401 ||
    response.headers.get('www-authenticate') !== 'Basic realm="shuntaka-dev"' ||
    !password ||
    !/^[A-Za-z0-9]{40}$/.test(password)
  )
    return response;
  const token = btoa('web:' + password);
  return send(url, { ...request, headers: { Authorization: `Basic ${token}` } });
}
