// Shared with the CLI preview. Sandboxed srcdoc frames have an opaque origin.
// Only accept measurements from the exact frame that will be resized.
export function enhanceHtmlEmbeds(container: HTMLElement) {
  const frames = Array.from(
    container.querySelectorAll<HTMLIFrameElement>('iframe.html-embed[srcdoc][sandbox]'),
  );
  if (!frames.length) return;

  function resize({ origin, source, data }: MessageEvent) {
    if (origin !== 'null' || !source || data?.type !== 'html-embed:height') return;
    if (!Number.isFinite(data.height) || data.height < 0) return;
    const frame = frames.find((item) => item.contentWindow === source);
    if (frame) frame.style.height = Math.min(500, Math.max(1, Math.ceil(data.height))) + 'px';
  }

  // A sandboxed srcdoc may report the OS preference even after a manual switch.
  const dark = window.matchMedia('(prefers-color-scheme: dark)');
  function sync(frame: HTMLIFrameElement) {
    const mode = document.documentElement.dataset.theme;
    const theme = mode === 'dark' || mode === 'light' ? mode : dark.matches ? 'dark' : 'light';
    frame.contentWindow?.postMessage({ type: 'html-embed:sync', theme }, '*');
  }
  const syncAll = () => frames.forEach(sync);
  const onLoad = (event: Event) => sync(event.currentTarget as HTMLIFrameElement);
  const observer = new MutationObserver(syncAll);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  dark.addEventListener('change', syncAll);
  window.addEventListener('message', resize);
  for (const frame of frames) frame.addEventListener('load', onLoad);
  // SSR may finish loading a frame before hydration installs the listeners.
  syncAll();
  return () => {
    observer.disconnect();
    dark.removeEventListener('change', syncAll);
    window.removeEventListener('message', resize);
    for (const frame of frames) frame.removeEventListener('load', onLoad);
  };
}
