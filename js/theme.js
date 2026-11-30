/* RITUAL theme: light, dark or follow the system. Loaded in <head> so the right theme paints first (no flash). */
(function () {
  const KEY = 'ritual.theme';
  const html = document.documentElement;
  const mq = matchMedia('(prefers-color-scheme: dark)');
  const pref = () => localStorage.getItem(KEY) || 'system';
  const resolve = (m) => (m === 'system' ? (mq.matches ? 'dark' : 'light') : m);
  const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

  function paint() {
    const mode = pref();
    html.dataset.theme = resolve(mode);
    document.querySelectorAll('[data-theme-set]').forEach((b) => b.setAttribute('aria-pressed', b.dataset.themeSet === mode));
    document.querySelectorAll('[data-theme-toggle]').forEach((b) => b.setAttribute('aria-label', html.dataset.theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'));
  }

  // The new theme grows out of the button that was pressed, as a circle.
  function set(mode, x = innerWidth / 2, y = 0) {
    const go = () => { mode === 'system' ? localStorage.removeItem(KEY) : localStorage.setItem(KEY, mode); paint(); };
    if (!document.startViewTransition || reduced()) return go();
    html.classList.add('theme-vt');
    const t = document.startViewTransition(go);
    t.ready.then(() => {
      const r = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
      html.animate({ clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${r}px at ${x}px ${y}px)`] },
        { duration: 650, easing: 'cubic-bezier(0.65, 0, 0.35, 1)', pseudoElement: '::view-transition-new(root)' });
    });
    t.finished.finally(() => html.classList.remove('theme-vt'));
  }

  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-theme-toggle],[data-theme-set]');
    if (!b) return;
    const r = b.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
    set(b.dataset.themeSet || (html.dataset.theme === 'dark' ? 'light' : 'dark'), x, y);
  });
  mq.addEventListener('change', () => pref() === 'system' && paint());
  paint();
  document.addEventListener('DOMContentLoaded', paint);
  window.RitualTheme = { paint };
})();
