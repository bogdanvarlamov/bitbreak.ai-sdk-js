// Command handler: build the finished book as one HTML file with the images embedded.
// stdin: { task: { payload: { title, pages: [{ page, text }] } }, inputs: { "<id>-image-<n>": { contentType, base64 | text } } }
let raw = '';
process.stdin.on('data', (d) => (raw += d));
process.stdin.on('end', () => {
  const { task, inputs } = JSON.parse(raw);
  const { title, pages } = task.payload;
  const esc = (s) =>
    String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  const imageFor = (page) => {
    const key = Object.keys(inputs).find((k) => k.endsWith(`-image-${page}`));
    const img = key && inputs[key];
    if (!img) throw new Error(`no image for page ${page}`);
    const data = img.base64 ?? Buffer.from(img.text, 'utf8').toString('base64');
    return `data:${img.contentType};base64,${data}`;
  };
  const body = pages
    .map(
      (p) =>
        `<section class="page"><img alt="Illustration for page ${p.page}" src="${imageFor(p.page)}"><p>${esc(p.text)}</p><span class="n">${p.page}</span></section>`,
    )
    .join('\n');
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>
  body { font-family: Georgia, serif; background: #f6f1e7; margin: 0; }
  h1 { text-align: center; padding: 2rem 1rem 0; }
  .page { max-width: 42rem; margin: 2rem auto; background: #fff; padding: 1.5rem; border-radius: 12px; box-shadow: 0 2px 8px #0002; page-break-after: always; position: relative; }
  .page img { width: 100%; border-radius: 8px; }
  .page p { font-size: 1.5rem; line-height: 1.5; }
  .n { position: absolute; bottom: .75rem; right: 1rem; color: #999; }
</style></head>
<body><h1>${esc(title)}</h1>
${body}
</body></html>`;
  process.stdout.write(JSON.stringify({ output: html, contentType: 'text/html', meta: { pages: pages.length } }));
});
