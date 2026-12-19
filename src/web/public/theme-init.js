// Runs before the app bundle so a light theme never flashes dark on load. Reads the same snapshot
// as src/web/match/theme/bootstrap.ts, which then applies the full palette.
try {
  const theme = JSON.parse(localStorage.getItem('xseek-match-theme-snapshot'));
  if (theme.preset === 'light') document.documentElement.dataset.scheme = 'light';
} catch {}
