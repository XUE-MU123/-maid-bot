type Theme = 'light' | 'dark';
const key = 'maid-theme';

export function readTheme(): Theme {
  try {
    const theme = localStorage.getItem(key);
    if (theme === 'light' || theme === 'dark') return theme;
  } catch { /* Use the operating system preference when storage is disabled. */ }
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function applyTheme(theme: Theme) {
  document.documentElement.dataset.theme = theme;
  document.querySelector('meta[name="color-scheme"]')?.setAttribute('content', theme);
}

export function saveTheme(theme: Theme) {
  applyTheme(theme);
  try { localStorage.setItem(key, theme); } catch { /* Apply for the current page. */ }
}
