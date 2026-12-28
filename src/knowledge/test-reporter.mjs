/**
 * A `node --test` reporter that writes one JSON object per finished test (`boundry.test-event/1`), with the identity the
 * runner itself gives: file, line, name, nesting, and the outcome. Used as `--test-reporter=<this file>`.
 *
 * Only leaf outcomes are reported (`test:pass`, `test:fail`); a suite's own result is the sum of its tests. A test the
 * runner marks skip or todo is reported as `skipped` or `todo`, never as passed.
 */
export default async function* boundryReporter(source) {
  for await (const event of source) {
    if (event.type !== 'test:pass' && event.type !== 'test:fail') continue;
    const d = event.data;
    if (d.details?.type === 'suite') continue;
    const status = d.skip !== undefined && d.skip !== false ? 'skipped' : d.todo !== undefined && d.todo !== false ? 'todo' : event.type === 'test:pass' ? 'passed' : 'failed';
    yield `${JSON.stringify({ schema: 'boundry.test-event/1', file: d.file ?? null, line: d.line ?? null, name: d.name, nesting: d.nesting ?? 0, status, durationMs: d.details?.duration_ms ?? null })}\n`;
  }
}
