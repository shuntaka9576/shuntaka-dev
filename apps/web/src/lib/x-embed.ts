// X のポストを X 公式のウィジェット (widgets.js) で描画する。
// react-tweet が使っていた cdn.syndication.twimg.com が 2026-12 からどのポストにも
// 403 を返すようになったため、X が配る埋め込みに戻した。

export type XEmbedTheme = 'light' | 'dark';

interface XWidgets {
  widgets: {
    createTweet: (
      id: string,
      target: HTMLElement,
      options: { theme: XEmbedTheme; dnt: boolean; align: 'center' },
    ) => Promise<HTMLElement | undefined>;
  };
  ready?: (callback: (twttr: XWidgets) => void) => void;
}

type WindowWithX = Window & { twttr?: XWidgets };

const WIDGETS_SRC = 'https://platform.twitter.com/widgets.js';

let loading: Promise<XWidgets> | undefined;

// widgets.js は 1 ページで 1 回だけ読み込む。失敗したら次の呼び出しで読み直す
function loadXWidgets(): Promise<XWidgets> {
  loading ??= new Promise<XWidgets>((resolve, reject) => {
    const win = window as WindowWithX;
    if (win.twttr?.widgets) {
      resolve(win.twttr);
      return;
    }
    const script = document.createElement('script');
    script.src = WIDGETS_SRC;
    script.async = true;
    script.charset = 'utf-8';
    script.onload = () => {
      const twttr = win.twttr;
      if (twttr?.ready) twttr.ready(resolve);
      else if (twttr?.widgets) resolve(twttr);
      else reject(new Error('widgets.js did not define twttr.widgets'));
    };
    script.onerror = () => reject(new Error('failed to load widgets.js'));
    document.head.append(script);
  }).catch((error: unknown) => {
    loading = undefined;
    throw error;
  });
  return loading;
}

export function xPostUrl(id: string): string {
  return `https://x.com/i/status/${id}`;
}

/**
 * target の中にポストを描画する。ポストが消えている・非公開などで描画できなかったときは
 * undefined を返す。dnt で X 側のパーソナライズに使わせない。
 */
export async function renderXPost(
  id: string,
  target: HTMLElement,
  theme: XEmbedTheme,
): Promise<HTMLElement | undefined> {
  const twttr = await loadXWidgets();
  return twttr.widgets.createTweet(id, target, { theme, dnt: true, align: 'center' });
}
