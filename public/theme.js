(() => {
  "use strict";

  const KEY = "aggregom-theme";
  const root = document.documentElement;
  const media = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;

  const readStored = () => {
    try {
      return localStorage.getItem(KEY);
    } catch {
      return null;
    }
  };

  const resolveTheme = () => {
    const stored = readStored();
    if (stored === "light" || stored === "dark") return stored;
    return media && media.matches ? "dark" : "light";
  };

  function updateButtons(theme) {
    const next = theme === "dark" ? "светлую" : "тёмную";
    document.querySelectorAll("#theme-toggle").forEach((btn) => {
      const label = `Переключить на ${next} тему`;
      btn.setAttribute("aria-label", label);
      btn.setAttribute("title", label);
      btn.setAttribute("aria-pressed", theme === "dark" ? "true" : "false");
    });
  }

  function applyTheme(theme, persist) {
    root.dataset.theme = theme;
    root.style.colorScheme = theme;
    if (persist) {
      try {
        localStorage.setItem(KEY, theme);
      } catch {}
    }
    updateButtons(theme);
  }

  applyTheme(resolveTheme(), false);

  document.addEventListener("DOMContentLoaded", () => {
    updateButtons(root.dataset.theme || resolveTheme());
  });

  document.addEventListener("click", (e) => {
    const btn = e.target.closest ? e.target.closest("#theme-toggle") : null;
    if (!btn) return;
    applyTheme(root.dataset.theme === "dark" ? "light" : "dark", true);
  });

  if (media && media.addEventListener) {
    media.addEventListener("change", (e) => {
      if (!readStored()) applyTheme(e.matches ? "dark" : "light", false);
    });
  }
})();
