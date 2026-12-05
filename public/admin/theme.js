// Applies the saved or system theme before first paint (prevents a flash of the wrong theme).
(function () {
  try {
    var stored = localStorage.getItem('theme');
    if (stored === 'dark' || (!stored && window.matchMedia('(prefers-color-scheme: dark)').matches)) {
      document.documentElement.classList.add('dark');
    }
  } catch (e) {
    /* storage unavailable */
  }
})();
