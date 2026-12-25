// {html-page} で埋め込んだ HTML ページ（_ext/html_pages.py）の iframe を、中身の高さに合わせて伸ばす。
// 同じオリジンの HTML だけを埋め込むので、iframe の中の document を直接読める。
(() => {
  const scrollToHash = (frame) => {
    const id = decodeURIComponent(window.location.hash.slice(1));
    const target = id && frame.contentDocument?.getElementById(id);
    if (!target) return;
    const top =
      frame.getBoundingClientRect().top + window.scrollY + target.getBoundingClientRect().top - 16;
    window.scrollTo({ top });
  };

  const attach = (frame) => {
    const doc = frame.contentDocument;
    if (!doc?.documentElement || doc.URL === 'about:blank' || frame.dataset.attached === doc.URL) {
      return;
    }
    frame.dataset.attached = doc.URL;
    const fit = () => {
      frame.style.height = `${doc.documentElement.scrollHeight}px`;
    };
    fit();
    new ResizeObserver(fit).observe(doc.documentElement);
    scrollToHash(frame);
  };

  for (const frame of document.querySelectorAll('iframe.html-page-frame[data-autoheight]')) {
    frame.addEventListener('load', () => attach(frame));
    if (frame.contentDocument?.readyState === 'complete') attach(frame);
  }
})();
