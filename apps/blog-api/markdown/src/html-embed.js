// Only this fixed, CSP-hashed script runs inside the opaque-origin iframe.
(() => {
  const root = document.documentElement;
  let theme = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';

  function syncTheme() {
    root.dataset.theme = theme;
    root.style.colorScheme = theme;
    for (const style of document.querySelectorAll('style[data-theme]')) {
      if (style.sheet) style.sheet.disabled = style.dataset.theme !== theme;
    }
  }

  // The root's box can shrink below the current iframe height, unlike scrollHeight.
  function measure() {
    const height = Math.ceil(root.getBoundingClientRect().height);
    parent.postMessage({ type: 'html-embed:height', height }, '*');
  }

  syncTheme();
  addEventListener('DOMContentLoaded', () => {
    syncTheme();
    new ResizeObserver(measure).observe(root);
  });
  addEventListener('message', ({ source, data }) => {
    if (source !== parent || data?.type !== 'html-embed:sync') return;
    if (data.theme !== 'dark' && data.theme !== 'light') return;
    theme = data.theme;
    syncTheme();
    measure();
  });
})();
