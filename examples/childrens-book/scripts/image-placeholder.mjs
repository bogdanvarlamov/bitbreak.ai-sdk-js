// Command handler: a placeholder illustration (an SVG card showing the prompt). Lets you run the
// whole book with no image model, and is what the tests use.
let raw = '';
process.stdin.on('data', (d) => (raw += d));
process.stdin.on('end', () => {
  const { task, inputs } = JSON.parse(raw);
  const prompt = Object.values(inputs)[0]?.text || 'no prompt';
  const esc = (s) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
  const words = prompt.split(/\s+/);
  const lines = [];
  for (const w of words) {
    if (!lines.length || (lines.at(-1) + ' ' + w).length > 48) lines.push(w);
    else lines[lines.length - 1] += ' ' + w;
  }
  const hue = (task.payload.page * 47) % 360;
  const text = lines
    .slice(0, 8)
    .map(
      (l, i) => `<text x="40" y="${120 + i * 34}" font-size="24" font-family="sans-serif" fill="#333">${esc(l)}</text>`,
    )
    .join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="500"><rect width="800" height="500" fill="hsl(${hue},60%,85%)"/><text x="40" y="70" font-size="30" font-family="sans-serif" fill="#555">Page ${task.payload.page} (placeholder)</text>${text}</svg>`;
  process.stdout.write(JSON.stringify({ output: svg, contentType: 'image/svg+xml' }));
});
