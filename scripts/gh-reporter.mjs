// node:test reporter that turns each failed test into a GitHub Actions error annotation, so the
// failure is visible on the run's summary page without opening the log. Used only on CI, next
// to the normal spec reporter.
export default async function* githubAnnotations(source) {
  for await (const event of source) {
    if (event.type !== 'test:fail') continue;
    const { name, details, file, line } = event.data;
    // Suites fail when a test inside them fails; annotate the test only.
    if (details?.type === 'suite') continue;
    const err = details?.error?.cause ?? details?.error;
    const message = String(err?.stack || err?.message || err || 'failed')
      .slice(0, 3000)
      .replace(/%/g, '%25')
      .replace(/\r/g, '%0D')
      .replace(/\n/g, '%0A');
    const where = file
      ? `file=${file.replace(process.cwd() + (process.platform === 'win32' ? '\\' : '/'), '').replace(/\\/g, '/')},line=${line ?? 1},`
      : '';
    yield `::error ${where}title=${String(name)
      .replace(/[,:\r\n]/g, ' ')
      .slice(0, 200)}::${message}\n`;
  }
}
