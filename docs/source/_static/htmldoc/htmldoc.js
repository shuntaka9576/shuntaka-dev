// HTML で直接書いた文書の共通スクリプト（docs/source/_ext/html_pages.py）。htmldoc.css と組で使う。
// <head> で defer を付けずに読み込む（埋め込みかどうかを描画の前に決めるため）。
//
// - Sphinx のページに埋め込まれたら html に is-embedded を付ける
// - nav.toc があれば、main の h2[id] から目次を作る
// - 埋め込み時は、ページ内リンクで親のページをスクロールし、ほかのリンクは親のタブで開く
// - pre.mermaid を Mermaid で描く（Sphinx の sphinxcontrib-mermaid と同じ版）
(() => {
  const MERMAID = 'https://cdn.jsdelivr.net/npm/mermaid@11.12.1/dist/mermaid.esm.min.mjs';
  const frame = window.frameElement;
  const host = frame ? window.parent : null;
  if (host) document.documentElement.classList.add('is-embedded');

  const buildToc = () => {
    const toc = document.querySelector('nav.toc');
    if (!toc) return;
    // 左に固定できないとき（埋め込み、狭い画面）は、文書の頭の説明のあとに置く
    const head = document.querySelector('main .doc-head');
    if (head && (host || !window.matchMedia('(min-width: 1320px)').matches)) head.after(toc);
    const list = document.createElement('ol');
    const links = [];
    for (const heading of document.querySelectorAll('main h2[id]')) {
      const item = document.createElement('li');
      const link = document.createElement('a');
      link.href = `#${heading.id}`;
      link.textContent = heading.dataset.toc ?? heading.textContent;
      item.append(link);
      list.append(item);
      links.push([heading, link]);
    }
    toc.append(list);
    if (host || !('IntersectionObserver' in window)) return;
    // 単独で開いたとき、読んでいる節を目次で太字にする
    const observer = new IntersectionObserver(
      () => {
        let current = links[0];
        for (const pair of links) {
          if (pair[0].getBoundingClientRect().top < 120) current = pair;
        }
        for (const [, link] of links) link.classList.toggle('is-current', link === current?.[1]);
      },
      { rootMargin: '0px 0px -60% 0px' },
    );
    for (const [heading] of links) observer.observe(heading);
  };

  const handleLinks = () => {
    if (!host) return;
    document.addEventListener('click', (event) => {
      const link = event.target.closest?.('a[href]');
      if (!link) return;
      const href = link.getAttribute('href');
      if (!href.startsWith('#')) {
        if (!link.target) link.target = '_top';
        return;
      }
      const target = document.getElementById(decodeURIComponent(href.slice(1)));
      if (!target) return;
      event.preventDefault();
      const top =
        frame.getBoundingClientRect().top + host.scrollY + target.getBoundingClientRect().top - 16;
      host.scrollTo({ top, behavior: 'smooth' });
      host.history.replaceState(null, '', href);
    });
  };

  const renderMermaid = () => {
    const nodes = document.querySelectorAll('pre.mermaid');
    if (!nodes.length) return;
    import(MERMAID)
      .then(({ default: mermaid }) => {
        mermaid.initialize({ startOnLoad: false, theme: 'neutral', securityLevel: 'strict' });
        return mermaid.run({ nodes });
      })
      .catch((error) => console.error('htmldoc: Mermaid を描けなかった', error));
  };

  document.addEventListener('DOMContentLoaded', () => {
    buildToc();
    handleLinks();
    renderMermaid();
  });
})();
