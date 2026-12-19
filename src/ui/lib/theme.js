/**
 * Theme engine: Obsidian Dark (default) + Porcelain Light.
 * Persists choice in localStorage under "flowkit.theme" and keeps the
 * CodeMirror editor in sync without rebuilding the editor.
 */

const STORAGE_KEY = "flowkit.theme";
const listeners = new Set();

export function getTheme() {
  try {
    return localStorage.getItem(STORAGE_KEY) === "light" ? "light" : "dark";
  } catch {
    return "dark";
  }
}

function applyDocument(theme) {
  if (typeof document === "undefined" || !document.documentElement) return;
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme === "light" ? "light" : "dark";
}

function syncEditor(theme) {
  try {
    window.FlowkitEditor?.setTheme?.(theme);
  } catch (err) {
    console.warn("[theme] editor theme sync failed", err);
  }
}

function setTheme(theme, options = {}) {
  const next = theme === "light" ? "light" : "dark";
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    /* storage unavailable */
  }
  applyDocument(next);
  syncEditor(next);
  if (!options.silent) {
    for (const fn of [...listeners]) {
      try {
        fn(next);
      } catch (err) {
        console.error(err);
      }
    }
  }
  return next;
}

export function toggleTheme() {
  return setTheme(getTheme() === "dark" ? "light" : "dark");
}

export function initTheme() {
  const theme = getTheme();
  applyDocument(theme);
  syncEditor(theme);
  return theme;
}

export function onThemeChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
