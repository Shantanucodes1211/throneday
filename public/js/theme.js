// Runs before the page paints, so a saved theme never flashes.
try { const t = localStorage.getItem('theme'); if (t === 'dark' || t === 'light') document.documentElement.dataset.theme = t; } catch { /* storage blocked: follow the system */ }
