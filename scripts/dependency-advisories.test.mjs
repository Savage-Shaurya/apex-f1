import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

// Behaviour checks for the registry advisories cleared on 2026-12-03 (root package.json overrides and
// direct bumps; the registry gate is scripts/dependency-audit.mjs). Each check exercises the copy that
// the real consumer resolves, so a lockfile or override regression fails here even between the daily
// registry audits. CPU-bound checks run in a worker with a hard budget, so a regressed (quadratic)
// dependency fails fast instead of hanging CI.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Node-style lookup through node_modules folders, ignoring `exports` maps (pnpm isolated layout). */
function locate(fromDirectory, name) {
  for (let directory = fromDirectory; ; directory = path.dirname(directory)) {
    const candidate = path.join(directory, 'node_modules', name);
    if (existsSync(path.join(candidate, 'package.json'))) return realpathSync(candidate);
    if (path.dirname(directory) === directory) throw new Error(`${name} is not installed for ${fromDirectory}.`);
  }
}
const chain = (from, ...names) => names.reduce((directory, name) => locate(directory, name), path.join(root, from));

/** Run `source` (CommonJS, receives workerData) in a worker; terminate it once `budgetMs` has passed. */
async function inWorker(source, workerData, budgetMs) {
  const worker = new Worker(source, { eval: true, workerData });
  const started = performance.now();
  let timer;
  const outcome = await Promise.race([
    once(worker, 'message').then(([message]) => message),
    once(worker, 'error').then(([error]) => ({ error: String(error?.message ?? error) })),
    new Promise(resolve => { timer = setTimeout(() => resolve({ timedOut: true }), budgetMs); }),
  ]);
  clearTimeout(timer);
  await worker.terminate();
  return { ...outcome, elapsedMs: Math.round(performance.now() - started) };
}

test('RSS ingestion rejects a feed with a long attribute whitespace run in linear time (GHSA-7cfw-w2rf-f3jc)', async () => {
  // packages/api-client/src/rss/index.ts validates every fetched feed with XMLValidator. The quadratic
  // attribute scan let one hostile 100 KB feed hold the cron's CPU for seconds (minutes at the 2 MB cap).
  const hostile = `<?xml version="1.0"?><rss version="2.0"><channel><item a="1"${' '.repeat(100_000)}="x"/></channel></rss>`;
  const result = await inWorker(`
    const { parentPort, workerData } = require('node:worker_threads');
    const { XMLValidator } = require(workerData.parser);
    const started = performance.now();
    const verdict = XMLValidator.validate(workerData.hostile);
    parentPort.postMessage({ valid: verdict === true, ms: performance.now() - started });
  `, { parser: chain('packages/api-client', 'fast-xml-parser'), hostile }, 1_500);
  assert.equal(result.timedOut, undefined, `The validator was still scanning after ${result.elapsedMs} ms.`);
  assert.equal(result.error, undefined);
  assert.equal(result.valid, false, 'A stray "=" with no attribute name is not well-formed XML.');
  assert.ok(result.ms < 1_000, `Validation took ${result.ms} ms.`);

  // The same feed through the real ingestion path is refused as an invalid response, not parsed.
  const { getRssFeed } = await import('../packages/api-client/src/rss/index.ts');
  const source = { name: 'Hostile fixture', url: 'https://feed.invalid/rss', homepage: 'https://feed.invalid' };
  const fetchImpl = async () => new Response(hostile, { headers: { 'content-type': 'application/rss+xml' } });
  const started = performance.now();
  await assert.rejects(getRssFeed(source, { fetchImpl, strict: true, revalidate: 0 }), /invalid/i);
  assert.ok(performance.now() - started < 1_000);
});

test('XML stop-node parsing fails fast on unterminated tags instead of rescanning the input (GHSA-474x-hrwr-fgx4)', async () => {
  const result = await inWorker(`
    const { parentPort, workerData } = require('node:worker_threads');
    const { XMLParser } = require(workerData.parser);
    const started = performance.now();
    let threw = false;
    try { new XMLParser({ stopNodes: ['stop'] }).parse('<stop>' + '<a '.repeat(40000)); } catch { threw = true; }
    parentPort.postMessage({ threw, ms: performance.now() - started });
  `, { parser: chain('packages/api-client', 'fast-xml-parser') }, 1_500);
  assert.equal(result.timedOut, undefined, `The parser was still scanning after ${result.elapsedMs} ms.`);
  assert.equal(result.error, undefined);
  assert.equal(result.threw, true, 'An unterminated tag is a parse error.');
  assert.ok(result.ms < 1_000, `Parsing took ${result.ms} ms.`);
});

test('the local-preview WebSocket server terminates a peer that floods pings without reading (GHSA-37g9-w4hg-h9qr)', async () => {
  // wrangler -> miniflare -> ws serves `wrangler dev` / `opennextjs-cloudflare preview`.
  const { WebSocket, WebSocketServer } = (await import(chain('apps/web', 'wrangler', 'miniflare', 'ws') + '/index.js')).default;
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const serverSocketClosed = new Promise(resolve => server.once('connection', socket => {
    socket.on('error', () => {});
    socket.once('close', () => resolve('terminated'));
  }));
  const client = new WebSocket(`ws://127.0.0.1:${server.address().port}`);
  client.on('error', () => {});
  await once(client, 'open');
  client.pause(); // stop reading, so every automatic pong stays queued on the server
  const payload = Buffer.alloc(125);
  let flooding = true;
  const flood = () => {
    if (!flooding || client.readyState !== WebSocket.OPEN) return;
    for (let i = 0; i < 256; i++) client.ping(payload);
    setImmediate(flood);
  };
  flood();
  let timer;
  const outcome = await Promise.race([serverSocketClosed, new Promise(resolve => { timer = setTimeout(() => resolve('still buffering pongs'), 8_000); })]);
  flooding = false;
  clearTimeout(timer);
  client.terminate();
  await new Promise(resolve => server.close(resolve));
  assert.equal(outcome, 'terminated');
});

test('minimatch.escape() only matches the literal text and long wildcard patterns compile in linear time (GHSA-c859-jr93-m5j4, GHSA-cf2h-pxjq-68xw)', async () => {
  // eslint (and glob) resolve this copy.
  const result = await inWorker(`
    const { parentPort, workerData } = require('node:worker_threads');
    const { minimatch, Minimatch } = require(workerData.minimatch);
    const escaped = text => minimatch.escape(text);
    const contract = {
      negationLiteral: minimatch('!secret.txt', escaped('!secret.txt')),
      negationOther: minimatch('passwd', escaped('!secret.txt')),
      commentLiteral: minimatch('#notes.md', escaped('#notes.md')),
      braceLiteral: minimatch('x\\\\*.js', escaped('x\\\\*') + '.{js,ts}'),
      braceWildcard: minimatch('x\\\\other.js', escaped('x\\\\*') + '.{js,ts}') || minimatch('xother.js', escaped('x\\\\*') + '.{js,ts}'),
    };
    const started = performance.now();
    new Minimatch(Array(16000).fill('*').join('/'));
    parentPort.postMessage({ contract, ms: performance.now() - started });
  `, { minimatch: chain('apps/web', 'eslint', 'minimatch') }, 2_500);
  assert.equal(result.timedOut, undefined, `Compiling the pattern was still running after ${result.elapsedMs} ms.`);
  assert.equal(result.error, undefined);
  assert.deepEqual(result.contract, { negationLiteral: true, negationOther: false, commentLiteral: true, braceLiteral: true, braceWildcard: false });
  assert.ok(result.ms < 1_000, `Compiling took ${result.ms} ms.`);
});

test('glob bounds brace expansion in ignore patterns as it does in patterns (GHSA-qxr8-q827-836c)', async () => {
  // @opennextjs/cloudflare walks the build output with this copy.
  const directory = mkdtempSync(path.join(tmpdir(), 'apex-glob-'));
  try {
    writeFileSync(path.join(directory, 'f.txt'), 'x');
    const payload = Array.from({ length: 14 }, (_, index) => `**/../x${index}/y${index}`).join('/');
    const result = await inWorker(`
      const { parentPort, workerData } = require('node:worker_threads');
      const { globSync } = require(workerData.glob);
      const started = performance.now();
      let error = null;
      try { globSync('*.txt', { cwd: workerData.directory, ignore: workerData.payload }); } catch (caught) { error = caught.name; }
      parentPort.postMessage({ error, ms: performance.now() - started });
    `, { glob: chain('apps/web', '@opennextjs/cloudflare', 'glob'), directory, payload }, 5_000);
    assert.equal(result.timedOut, undefined, `The ignore pattern was still expanding after ${result.elapsedMs} ms.`);
    assert.equal(result.error, 'RangeError', 'An ignore pattern over the 10,000-row brace limit is refused.');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('terser keeps input source-map sources out of its output map unless asked (GHSA-6jpm-p5cq-9q44)', async () => {
  // @opennextjs/aws minifies Worker output with this copy.
  const terser = chain('apps/web', '@opennextjs/cloudflare', '@opennextjs/aws', '@node-minify/terser', 'terser');
  const { minify } = (await import(path.join(terser, 'dist/bundle.min.js'))).default;
  const content = { version: 3, sources: ['secret.ts'], sourcesContent: ['const token = "original-private-source";'], names: [], mappings: 'AAAA' };
  const output = await minify('const token = 1; console.log(token);', { sourceMap: { content, includeSources: false } });
  const map = JSON.parse(output.map);
  assert.deepEqual(map.sources, ['secret.ts']);
  assert.ok(!JSON.stringify(map.sourcesContent ?? []).includes('original-private-source'), 'Input sources leaked into the output map.');
  const opted = JSON.parse((await minify('const token = 1; console.log(token);', { sourceMap: { content, includeSources: true } })).map);
  assert.ok(JSON.stringify(opted.sourcesContent).includes('original-private-source'), 'includeSources: true still embeds them.');
});

/** cmd.exe quote/caret pass: returns the text it hands on and the command separators it saw unquoted. */
function cmdPass(line) {
  let quoted = false, text = '', separators = 0;
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (char === '"') { quoted = !quoted; text += char; continue; }
    if (!quoted && char === '^') { text += line[++index] ?? ''; continue; }
    if (!quoted && '&|<>'.includes(char)) separators++;
    text += char;
  }
  return { text, separators };
}

test('cross-spawn keeps batch-file arguments quoted through both cmd.exe parses on Windows (GHSA-ghv9-86vm-4v8m)', async () => {
  // @react-three/drei -> cross-env -> cross-spawn is in the production tree; eslint uses it too.
  // Simulates win32 inside a worker, so the module computes its Windows escaping on this machine.
  const result = await inWorker(`
    const { parentPort, workerData } = require('node:worker_threads');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const parse = require(workerData.crossSpawn)._parse;
    const injected = parse('C:\\\\tools\\\\npm.cmd', ['" & calc & "']);
    let lineBreak = 'accepted';
    try { parse('C:\\\\tools\\\\npm.cmd', ['ok\\ncalc']); } catch (error) { lineBreak = error.name; }
    parentPort.postMessage({ args: injected.args, lineBreak });
  `, { crossSpawn: chain('apps/web', '@react-three/drei', 'cross-env', 'cross-spawn') }, 5_000);
  assert.equal(result.error, undefined);
  const shellCommand = result.args.at(-1).slice(1, -1); // cmd /s /c "<command line>"
  const first = cmdPass(shellCommand);
  assert.equal(first.separators, 0, 'cmd.exe must see no unquoted separator in the command line.');
  // The batch file forwards its arguments (%*), so cmd.exe parses them again after removing ^ escapes.
  const commandEnd = first.text.startsWith('"') ? first.text.indexOf('"', 1) + 1 : first.text.indexOf(' ');
  const forwarded = first.text.slice(commandEnd);
  assert.equal(cmdPass(forwarded).separators, 0, 'A forwarded argument must not break out of its quotes.');
  assert.equal(result.lineBreak, 'TypeError', 'Line breaks cannot be escaped for cmd.exe and are refused.');
});
