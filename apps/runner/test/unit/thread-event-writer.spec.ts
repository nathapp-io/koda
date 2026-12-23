import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFile, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { redactSecrets, type SessionEvent } from '@nathapp/nax-agent';

const writerModule = await import('../../src/thread/thread-event-writer').catch(() => null);
const testRoot = join(import.meta.dir, `.thread-event-writer-${crypto.randomUUID()}`);
const now = () => new Date('2026-01-02T03:04:05.000Z');
const logs = { wake: (_jobId: string, _leaseEpoch: number) => undefined };

beforeAll(async () => mkdir(testRoot, { recursive: true }));
afterAll(async () => rm(testRoot, { recursive: true, force: true }));

async function makeWriter(options: { path?: string; streamMaxBytes?: number; wakeGapMs?: number; onCap?: () => void } = {}) {
  const path = options.path ?? join(testRoot, crypto.randomUUID());
  if (!writerModule) {
    expect(writerModule).not.toBeNull();
    return null;
  }
  const writer = new writerModule.ThreadEventWriter({
    path,
    jobId: 'job-1',
    leaseEpoch: 1,
    logs,
    wakeGapMs: options.wakeGapMs ?? 10,
    now,
    sleep: async () => undefined,
    streamMaxBytes: options.streamMaxBytes,
    onCap: options.onCap ?? (() => undefined),
    onWarn: () => undefined,
  });
  return { path, writer };
}

const base = { sessionId: 'session-1', turnId: 'turn-1', at: '2026-01-02T03:04:05.000Z', metadata: {} };
const readLines = async (path: string): Promise<Record<string, unknown>[]> => {
  const content = await readFile(path, 'utf8');
  return content.trimEnd().split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
};
const textEvent = (text: string, round = 1): SessionEvent => ({ type: 'text_delta', ...base, round, text });

describe('ThreadEventWriter (US-007)', () => {
  test('US-006 AC-10: session_started records the selected mode', async () => {
    const setup = await makeWriter();
    if (!setup) return;
    setup.writer.started({ resumed: false, backend: { kind: 'native' }, skillShas: [], mode: 'full' });
    expect(await readLines(setup.path)).toMatchObject([{ type: 'session_started', mode: 'full' }]);
  });

  test('US-006 AC-10: session_started defaults a missing mode to read', async () => {
    const setup = await makeWriter();
    if (!setup) return;
    setup.writer.started({ resumed: false, backend: { kind: 'native' }, skillShas: [] });
    expect(await readLines(setup.path)).toMatchObject([{ type: 'session_started', mode: 'read' }]);
  });
  test('US-007 AC-1: redacts a secret split across deltas when the round is finalized', async () => {
    const setup = await makeWriter();
    if (!setup) return;
    const full = `key: sk-ant-api03-${'a'.repeat(80)}`;
    const split = Math.floor(full.length / 2);
    setup.writer.event(textEvent(full.slice(0, split)));
    setup.writer.event(textEvent(full.slice(split)));
    setup.writer.event({ type: 'turn_end', ...base, round: 1, output: '' });
    const lines = await readLines(setup.path);
    expect(lines.filter((line) => line.type === 'text_delta').map((line) => line.text).join('')).toBe(redactSecrets(full));
  });

  test('US-007 AC-2: emits a held long delta as a bounded whitespace-terminated prefix before the next event', async () => {
    const setup = await makeWriter();
    if (!setup) return;
    const text = Array.from({ length: 100 }, (_, index) => String(index).padEnd(9, 'x')).join(' ').slice(0, 1000);
    setup.writer.event(textEvent(text));
    setup.writer.event({ type: 'thinking_delta', ...base, round: 1, text: 'next' });
    const lines = await readLines(setup.path);
    const joined = lines.filter((line) => line.type === 'text_delta').map((line) => line.text).join('');
    expect(joined.length <= 744 && text.startsWith(joined) && joined.endsWith(' ')).toBe(true);
  });

  test('US-007 AC-3: flushes pending text before a later tool call line', async () => {
    const setup = await makeWriter();
    if (!setup) return;
    setup.writer.event(textEvent('x'.repeat(100)));
    setup.writer.event({ type: 'tool_call', ...base, round: 1, toolCallId: 'call-1', name: 'lookup', input: {} });
    const lines = await readLines(setup.path);
    expect(lines.findIndex((line) => line.type === 'text_delta' && line.text === 'x'.repeat(100)) < lines.findIndex((line) => line.type === 'tool_call')).toBe(true);
  });

  test('nax-agent 0.92.0: drops tool_input_delta progress events without flushing held text', async () => {
    const setup = await makeWriter();
    if (!setup) return;
    setup.writer.event(textEvent('held'));
    for (let i = 0; i < 50; i++) {
      setup.writer.event({ type: 'tool_input_delta', ...base, round: 1, callId: 'call-1', name: 'write', chars: 64 });
    }
    expect(setup.writer.bytes()).toBe(0);
    setup.writer.event({ type: 'tool_call', ...base, round: 1, toolCallId: 'call-1', name: 'write', input: {} });
    const lines = await readLines(setup.path);
    expect(lines.some((line) => line.type === 'tool_input_delta')).toBe(false);
    expect(lines.map((line) => line.type)).toEqual(['text_delta', 'tool_call']);
  });

  test('US-007 AC-4: discards the pending text for a reset round', async () => {
    const setup = await makeWriter();
    if (!setup) return;
    setup.writer.event(textEvent('z'.repeat(100)));
    setup.writer.event({ type: 'stream_reset', ...base, round: 1 });
    const lines = await readLines(setup.path);
    expect(lines.some((line) => line.text === 'z'.repeat(100))).toBe(false);
  });

  test('US-007 AC-5: redacts turn output as a whole', async () => {
    const setup = await makeWriter();
    if (!setup) return;
    const output = `secret sk-ant-api03-${'b'.repeat(80)}`;
    setup.writer.event({ type: 'turn_end', ...base, round: 1, output });
    expect((await readLines(setup.path)).find((line) => line.type === 'turn_end')?.output).toBe(redactSecrets(output));
  });

  test('US-007 AC-6: redacts the turn error message as a whole', async () => {
    const setup = await makeWriter();
    if (!setup) return;
    const message = `failed sk-ant-api03-${'c'.repeat(80)}`;
    setup.writer.event({ type: 'turn_end', ...base, round: 1, output: '', error: { message } });
    expect(((await readLines(setup.path)).find((line) => line.type === 'turn_end')?.error as { message: string }).message).toBe(redactSecrets(message));
  });

  test('US-007 AC-7: redacts a thinking delta', async () => {
    const setup = await makeWriter();
    if (!setup) return;
    const text = `thinking sk-ant-api03-${'d'.repeat(80)}`;
    setup.writer.event({ type: 'thinking_delta', ...base, round: 1, text });
    expect((await readLines(setup.path)).find((line) => line.type === 'thinking_delta')?.text).toBe(redactSecrets(text));
  });

  test('US-007 AC-8: keeps every multibyte JSONL line within the UTF-8 line limit', async () => {
    const setup = await makeWriter();
    if (!setup) return;
    const text = `${'é'.repeat(4)} `.repeat(40_000);
    setup.writer.event(textEvent(text));
    setup.writer.event({ type: 'turn_end', ...base, round: 1, output: '' });
    const content = await readFile(setup.path);
    expect(content.toString('utf8').split('\n').filter(Boolean).every((line) => Buffer.byteLength(`${line}\n`, 'utf8') <= 65_536)).toBe(true);
  });

  test('US-007 AC-9: preserves all characters across split text lines', async () => {
    const setup = await makeWriter();
    if (!setup) return;
    const text = `${'wordword '.repeat(24_999)}wordword`;
    setup.writer.event(textEvent(text));
    setup.writer.event({ type: 'turn_end', ...base, round: 1, output: '' });
    expect((await readLines(setup.path)).filter((line) => line.type === 'text_delta').map((line) => line.text).join('')).toBe(text);
  });

  test('US-007 AC-10: replaces an oversized turn output with the truncated marker', async () => {
    const setup = await makeWriter();
    if (!setup) return;
    setup.writer.event({ type: 'turn_end', ...base, round: 1, output: 'o'.repeat(100_000) });
    const endLines = (await readLines(setup.path)).filter((line) => line.type === 'turn_end');
    expect(endLines).toHaveLength(1);
    expect(endLines[0]).toMatchObject({ output: '', outputTruncated: true });
  });

  test('US-007 AC-11: writes the session-start runner line with its timestamp and backend', async () => {
    const setup = await makeWriter();
    if (!setup) return;
    setup.writer.started({ resumed: false, backend: { kind: 'native', model: 'm/x' }, skillShas: ['<sha>'] });
    expect((await readLines(setup.path))[0]).toEqual({ type: 'session_started', mode: 'read', at: now().toISOString(), resumed: false, backend: { kind: 'native', model: 'm/x' }, skillShas: ['<sha>'] });
  });

  test('US-007 AC-12: writes the consumed input runner line', async () => {
    const setup = await makeWriter();
    if (!setup) return;
    setup.writer.inputConsumed('msg1');
    expect((await readLines(setup.path))[0]).toEqual({ type: 'input_consumed', at: now().toISOString(), messageId: 'msg1' });
  });

  test('branch fix B3: writes the stopped turn runner line for the message it ended', async () => {
    const setup = await makeWriter();
    if (!setup) return;
    setup.writer.turnStopped('msg1');
    expect((await readLines(setup.path))[0]).toEqual({ type: 'turn_stopped', at: now().toISOString(), messageId: 'msg1' });
  });

  test('US-007 AC-13: coalesces wakes and issues one trailing wake after the gap', async () => {
    let time = 0;
    const wakes: number[] = [];
    const path = join(testRoot, crypto.randomUUID());
    if (!writerModule) {
      expect(writerModule).not.toBeNull();
      return;
    }
    const writer = new writerModule.ThreadEventWriter({ path, jobId: 'job-1', leaseEpoch: 1, logs: { wake: () => wakes.push(time) }, wakeGapMs: 10, now: () => new Date(time), sleep: async (ms: number) => { time += ms; }, onCap: () => undefined, onWarn: () => undefined });
    for (let i = 0; i < 10; i++) writer.event({ type: 'thinking_delta', ...base, round: 1, text: 'x' });
    time = 11;
    await Bun.sleep(0);
    expect(wakes).toHaveLength(2);
  });

  test('US-007 AC-14: caps session lines once when existing bytes have crossed the reserve threshold', async () => {
    const path = join(testRoot, crypto.randomUUID());
    await writeFile(path, 'x'.repeat(4200), { mode: 0o600 });
    let caps = 0;
    const setup = await makeWriter({ path, streamMaxBytes: 8192, onCap: () => { caps++; } });
    if (!setup) return;
    setup.writer.event({ type: 'thinking_delta', ...base, round: 1, text: 'a'.repeat(100) });
    setup.writer.event({ type: 'thinking_delta', ...base, round: 1, text: 'b'.repeat(100) });
    expect({ bytes: (await readFile(setup.path)).byteLength, caps }).toEqual({ bytes: 4200, caps: 1 });
  });

  test('review-1125 US-007 AC-6: a sealed writer refuses every late write a retained reference can make', async () => {
    const setup = await makeWriter();
    if (!setup) return;
    setup.writer.event(textEvent('transcript before the end'));
    setup.writer.closed('idle');
    const sealedLines = await readLines(setup.path);
    const sealedBytes = (await readFile(setup.path)).byteLength;
    expect(sealedLines.at(-1)).toMatchObject({ type: 'session_closed', reason: 'idle' });
    // A retained reference: late events, a late flush, a late callback and a second end all write nothing.
    setup.writer.event(textEvent('late text'));
    setup.writer.event({ type: 'turn_end', ...base, round: 1, output: 'late output' });
    setup.writer.flush();
    setup.writer.docWritten('docs/late.md', 10);
    setup.writer.started({ resumed: true, backend: { kind: 'native' }, skillShas: [] });
    setup.writer.inputConsumed('message-late');
    setup.writer.discarded('f'.repeat(40));
    setup.writer.closed('closed');
    setup.writer.failed('session_error');
    // A publication that could not be written is reported as one, never as a written line.
    expect(setup.writer.published({ sha: 'a'.repeat(40), paths: [], ignored: [], specPresent: false })).toBe('publish_failed');
    expect((await readFile(setup.path)).byteLength).toBe(sealedBytes);
    expect(await readLines(setup.path)).toEqual(sealedLines);
  });

  test('US-007 AC-15: always writes a runner close line after the session cap', async () => {
    const path = join(testRoot, crypto.randomUUID());
    await writeFile(path, 'x'.repeat(4200), { mode: 0o600 });
    const setup = await makeWriter({ path, streamMaxBytes: 8192 });
    if (!setup) return;
    setup.writer.closed('stream_cap');
    const appended = (await readFile(setup.path, 'utf8')).slice(4200).trim();
    expect(JSON.parse(appended)).toMatchObject({ type: 'session_closed', reason: 'stream_cap' });
  });
});

describe('ThreadEventWriter mock tool lines', () => {
  const marker = '\n[mock content omitted from the stream]';
  const unidentified = '\n[output omitted from the stream: the tool could not be identified]';
  const html = `<!doctype html>${'x'.repeat(500 * 1024)}`;
  const call = (callId: string, name: string, input: unknown) => ({ type: 'tool_call', ...base, callId, name, input });
  const result = (callId: string, preview: string, isError = false) => ({ type: 'tool_result', ...base, callId, isError, preview });
  const page = 'mock m1 v2: chars 0-5000 of 20000\n<<koda-data-ab>>\n<html>secret page</html>';

  function warnedWriter() {
    const path = join(testRoot, crypto.randomUUID());
    const warnings: string[] = [];
    if (!writerModule) throw new Error('thread event writer module is missing');
    const writer = new writerModule.ThreadEventWriter({ path, jobId: 'job-1', leaseEpoch: 1, logs, now, sleep: async () => undefined, onWarn: (message) => warnings.push(message) });
    return { path, writer, warnings };
  }

  test('writes a small tool_call line for a 500 KiB koda_publish_mock and never the html', async () => {
    const { path, writer } = warnedWriter();
    writer.event(call('c1', 'koda_publish_mock', { title: 'Inbox row', html }));
    const content = await readFile(path, 'utf8');
    expect(content).not.toContain('<!doctype');
    expect(Buffer.byteLength(content, 'utf8')).toBeLessThan(1024);
    expect(await readLines(path)).toEqual([call('c1', 'koda_publish_mock', { title: 'Inbox row', htmlBytes: Buffer.byteLength(html, 'utf8') })]);
  });

  test('does not drop the tool_call line of a publish larger than the line limit', async () => {
    const { path, writer, warnings } = warnedWriter();
    writer.event(call('c1', 'mcp__nax__koda_publish_mock', { title: 'Inbox row', html }));
    expect(warnings).toEqual([]);
    expect(await readLines(path)).toMatchObject([{ type: 'tool_call', callId: 'c1', name: 'mcp__nax__koda_publish_mock' }]);
  });

  test('drops the preview of a publish input the backend had already truncated', async () => {
    const { path, writer } = warnedWriter();
    writer.event(call('c1', 'koda_publish_mock', { truncated: true, preview: '{"title":"t","html":"<!doctype html>' }));
    expect(await readLines(path)).toEqual([call('c1', 'koda_publish_mock', { htmlBytes: null })]);
  });

  test('writes a koda_get_mock result without the page', async () => {
    const { path, writer } = warnedWriter();
    writer.event(call('c1', 'koda_get_mock', { mockId: 'm1' }));
    writer.event({ ...result('c1', page), resultBytes: 900 });
    writer.event(call('c2', 'mcp__nax__koda_get_mock', { mockId: 'm1' }));
    writer.event(result('c2', page, true));
    const lines = (await readLines(path)).filter((line) => line.type === 'tool_result');
    const preview = `mock m1 v2: chars 0-5000 of 20000${marker}`;
    expect(lines).toEqual([{ ...result('c1', preview), resultBytes: 900 }, result('c2', preview, true)]);
  });

  test.each([
    ['codex', (tool: string, args: unknown) => ({ server: 'nax', tool, arguments: args })],
    ['cursor', (tool: string, args: unknown) => ({ providerIdentifier: 'nax', toolName: tool, args })],
  ])('keeps mock content out of %s lines whose name says nothing', async (_kind, shape) => {
    const { path, writer } = warnedWriter();
    writer.event(call('c1', 'Tool: koda', shape('koda_publish_mock', { title: 't', html: '<!doctype html>secret page' })));
    writer.event(call('c2', 'Tool: koda', shape('koda_get_mock', { mockId: 'm1' })));
    writer.event(result('c2', page));
    expect(await readFile(path, 'utf8')).not.toContain('secret page');
    expect((await readLines(path)).at(-1)?.preview).toBe(`mock m1 v2: chars 0-5000 of 20000${marker}`);
  });

  test('writes neither the html nor the result of a truncated call it cannot identify', async () => {
    const { path, writer } = warnedWriter();
    const preview = JSON.stringify({ arguments: { html: `<!doctype html>${'secret '.repeat(3000)}` }, server: 'nax' }).slice(0, 8192);
    const input = { truncated: true, preview };
    writer.event(call('c1', 'Tool: koda', input));
    writer.event(result('c1', page));
    const content = await readFile(path, 'utf8');
    expect(content).not.toContain('secret');
    expect(content).not.toContain('<!doctype');
    const [first, second] = await readLines(path);
    expect(first?.input).toEqual({ omitted: true, inputBytes: Buffer.byteLength(JSON.stringify(input)) });
    expect(second?.preview).toBe(`mock m1 v2: chars 0-5000 of 20000${unidentified}`);
  });

  test.each(['other', 'tool', 'koda', 'execute', 'mcp.nax.koda_publish_mock'])('passes no html of a truncated args-first call named %s', async (name) => {
    const { path, writer } = warnedWriter();
    const preview = JSON.stringify({ arguments: { html: `<!doctype html>${'secret '.repeat(3000)}` } }).slice(0, 8192);
    writer.event(call('c1', name, { truncated: true, preview }));
    const content = await readFile(path, 'utf8');
    expect(content).not.toContain('secret');
    expect(content).not.toContain('<!doctype');
  });

  test.each(['koda_get_ticket', 'write_doc'])('leaves a truncated %s call and its result as they came', async (name) => {
    const { path, writer } = warnedWriter();
    const events = [call('c1', name, { truncated: true, preview: '{"path":"a.md","text":"words' }), result('c1', 'title\nbody')];
    for (const event of events) writer.event(event);
    expect(await readFile(path, 'utf8')).toBe(events.map((event) => `${JSON.stringify(event)}\n`).join(''));
  });

  test('marks each result of a shared call id by the call it answers', async () => {
    const { path, writer } = warnedWriter();
    writer.event(call('c1', 'koda_get_mock', { mockId: 'm1' }));
    writer.event(call('c1', 'execute', { truncated: true, preview: '{}' }));
    writer.event(result('c1', page));
    writer.event(result('c1', page));
    const previews = (await readLines(path)).filter((line) => line.type === 'tool_result').map((line) => line.preview);
    expect(previews).toEqual([
      `mock m1 v2: chars 0-5000 of 20000${marker}`, `mock m1 v2: chars 0-5000 of 20000${unidentified}`,
    ]);
  });

  test('still recognises a koda_get_mock result after many other calls in the turn', async () => {
    const { path, writer } = warnedWriter();
    for (let i = 0; i < 250; i++) writer.event(call(`other-${i}`, 'koda_get_ticket', {}));
    writer.event(call('c1', 'koda_get_mock', { mockId: 'm1' }));
    writer.event(result('c1', page));
    expect((await readLines(path)).at(-1)?.preview).toBe(`mock m1 v2: chars 0-5000 of 20000${marker}`);
  });

  test('redacts every mock read result when more calls are outstanding than it remembers', async () => {
    const { path, writer } = warnedWriter();
    for (let i = 0; i < 201; i++) writer.event(call(`m-${i}`, 'koda_get_mock', { mockId: 'm1' }));
    for (let i = 0; i < 201; i++) writer.event(result(`m-${i}`, page));
    const results = (await readLines(path)).filter((line) => line.type === 'tool_result');
    expect(results).toHaveLength(201);
    expect(results.every((line) => line.preview === `mock m1 v2: chars 0-5000 of 20000${marker}`)).toBe(true);
    writer.event({ type: 'turn_end', ...base, round: 1, output: '' });
    writer.event(call('t1', 'koda_get_ticket', {}));
    writer.event(result('t1', page));
    expect((await readLines(path)).at(-1)?.preview).toBe(page);
  });

  test('counts only outstanding mock read calls toward the bound', async () => {
    const { path, writer } = warnedWriter();
    for (let i = 0; i < 250; i++) {
      writer.event(call(`m-${i}`, 'koda_get_mock', { mockId: 'm1' }));
      writer.event(result(`m-${i}`, page));
    }
    writer.event(call('t1', 'koda_get_ticket', {}));
    writer.event(result('t1', page));
    expect((await readLines(path)).at(-1)?.preview).toBe(page);
  });

  test('redacts both results of a call id that two mock reads share', async () => {
    const { path, writer } = warnedWriter();
    writer.event(call('c1', 'koda_get_mock', { mockId: 'm1' }));
    writer.event(call('c1', 'koda_get_mock', { mockId: 'm2' }));
    writer.event(result('c1', page));
    writer.event(result('c1', page));
    expect(await readFile(path, 'utf8')).not.toContain('secret page');
  });

  test('writes a koda_edit_mock call without any edit text', async () => {
    const { path, writer } = warnedWriter();
    writer.event(call('c1', 'koda_edit_mock', { mockId: 'm1', edits: [{ oldText: 'OLD-MARKUP', newText: 'NEW-MARKUP' }] }));
    writer.event(call('c2', 'koda_edit_mock', '{"edits":[{"oldText":"OLD-MARKUP","newText":"NEW-MARKUP"}]}'));
    const content = await readFile(path, 'utf8');
    expect(content).not.toContain('OLD-MARKUP');
    expect(content).not.toContain('NEW-MARKUP');
    expect((await readLines(path))[0]?.input).toEqual({ mockId: 'm1', edits: 1, editBytes: 20 });
  });

  test('leaves a koda_get_ticket call and result exactly as before', async () => {
    const { path, writer } = warnedWriter();
    const events = [call('c1', 'koda_get_ticket', { ref: 'KODA-1', html: '<p>' }), result('c1', 'title\nbody')];
    for (const event of events) writer.event(event);
    expect(await readFile(path, 'utf8')).toBe(events.map((event) => `${JSON.stringify(event)}\n`).join(''));
  });

  test('forgets call names at turn end', async () => {
    const { path, writer } = warnedWriter();
    writer.event(call('c1', 'koda_get_mock', { mockId: 'm1' }));
    writer.event({ type: 'turn_end', ...base, round: 1, output: '' });
    writer.event(result('c1', page));
    expect((await readLines(path)).at(-1)?.preview).toBe(page);
  });
});
