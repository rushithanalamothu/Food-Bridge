// A full page load resolves the session, memberships and workspace data in sequence. Rendering
// each step shows several partial screens in quick succession (navigation without the
// dashboard, zero counters, empty lists), which reads as flicker. Keep the app shell hidden
// until the first screen's API requests have settled, then reveal it once. In-app navigation
// is unaffected, and a ceiling keeps a slow API from holding the page blank.
const QUIET_MS = 120;
const MAX_HOLD_MS = 1500;
const BOOTING_CLASS = 'fb-booting';

export function holdFirstPaint() {
  const root = document.documentElement;
  const nativeFetch = window.fetch;
  let pending = 0;
  let done = false;
  let quiet: ReturnType<typeof setTimeout> | undefined;
  const reveal = () => {
    if (done) return;
    done = true;
    clearTimeout(quiet);
    clearTimeout(ceiling);
    if (window.fetch === trackedFetch) window.fetch = nativeFetch;
    root.classList.remove(BOOTING_CLASS);
  };
  const settle = () => {
    clearTimeout(quiet);
    if (pending === 0) quiet = setTimeout(reveal, QUIET_MS);
  };
  const trackedFetch: typeof window.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    // The live event stream stays open indefinitely; it is not part of the first screen.
    if (done || url.includes('/api/v1/events')) return nativeFetch.call(window, input, init);
    pending++;
    clearTimeout(quiet);
    return nativeFetch.call(window, input, init).finally(() => {
      pending--;
      settle();
    });
  };
  root.classList.add(BOOTING_CLASS);
  window.fetch = trackedFetch;
  const ceiling = setTimeout(reveal, MAX_HOLD_MS);
  // Requests start in effects right after the first render; this covers a screen with none.
  settle();
}
