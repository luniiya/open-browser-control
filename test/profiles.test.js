const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { WebSocket } = require('ws');
const { createInterface } = require('node:readline');

async function fixture(t, preload) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'obc-home-'));
  const server = require('node:net').createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  server.close();
  const env = { ...process.env, HOME: home, BRIDGE_PORT: String(port), INVOCATION_ID: '' };
  const args = ['bridge-server/server.js', '--port', port];
  if (preload) {
    const file = path.join(home, 'preload.cjs');
    fs.writeFileSync(file, preload);
    args.unshift('--require', file);
  }
  const child = spawn(process.execPath, args, { env });
  const sockets = [];
  t.after(() => {
    sockets.forEach(ws => ws.terminate());
    child.kill();
    fs.rmSync(home, { recursive: true, force: true });
  });
  await once(child.stderr, 'data');
  async function connect(first) {
    const ws = new WebSocket('ws://127.0.0.1:' + port);
    sockets.push(ws);
    const queue = [];
    ws.on('message', data => queue.push(JSON.parse(data)));
    await once(ws, 'open');
    ws.post = msg => ws.send(JSON.stringify(msg));
    ws.next = async () => {
      if (!queue.length) await once(ws, 'message', { signal: AbortSignal.timeout(2000) });
      return queue.shift();
    };
    ws.post(first);
    return ws;
  }
  const extension = (profile, instanceId = 'id') => connect({ type: 'event', event: 'connected', data: { profile, instanceId } });
  async function agent(session, profile) {
    const ws = await connect({ type: 'session_start', name: session, session, profile });
    ws.active = (await ws.next()).profile;
    return ws;
  }
  return { home, extension, agent, env, port };
}

const action = (action, params, id = '1') => ({ type: 'action', action, params, id });
const change = name => action('switch_profile', { name });

test('isolates session tags, replies, switches, duplicate installs and reconnections', async t => {
  const { agent, extension } = await fixture(t);
  const a = await extension();
  const b = await extension('work');
  const x = await agent('x');
  const y = await agent('y', 'work');
  assert.equal(x.active, 'default');
  assert.equal((await a.next()).session, 'x');
  assert.equal((await b.next()).session, 'y');
  const conflict = await extension('work', 'other');
  assert.equal((await conflict.next()).event, 'rejected');
  x.post({ ...action('list_tabs'), session: 'y' });
  assert.equal((await a.next()).session, 'x');
  b.post({ type: 'result', session: 'x', id: '1', success: true });
  x.post(action('switch_profile', { name: 'work' }, '2'));
  assert.match((await x.next()).error, /outstanding/);
  a.post({ type: 'result', session: 'x', id: '1', success: true });
  assert.equal((await x.next()).success, true);
  x.post(change('work'));
  assert.equal((await x.next()).data.active, 'work');
  assert.equal((await a.next()).type, 'session_end');
  x.post(action('click'));
  assert.equal((await b.next()).session, 'x');
  assert.equal((await b.next()).action, 'click');
  const replacement = await extension('work');
  assert.deepEqual([(await replacement.next()).session, (await replacement.next()).session], ['x', 'y']);
  y.post(action('get_dom'));
  assert.equal((await replacement.next()).session, 'y');
});

test('sole profile stays pinned through offline queue and failed switch', async t => {
  const { agent, extension } = await fixture(t);
  const b = await extension('work');
  const x = await agent('x');
  assert.equal(x.active, 'work');
  b.close();
  await once(b, 'close');
  x.post(change('../bad'));
  assert.equal((await x.next()).success, false);
  x.post(change('missing'));
  assert.equal((await x.next()).success, false);
  x.post(action('list_tabs'));
  const a = await extension();
  await agent('y');
  assert.equal((await a.next()).session, 'y');
  const again = await extension('work');
  assert.equal((await again.next()).session, 'x');
  assert.equal((await again.next()).action, 'list_tabs');
});

test('MCP lists, creates offline, refuses symlinks and waits for launch handshake', async t => {
  const { home, extension, env } = await fixture(t);
  const mcp = spawn(process.execPath, ['bridge-server/mcp-server.js'], { env });
  t.after(() => mcp.kill());
  const lines = createInterface({ input: mcp.stdout })[Symbol.asyncIterator]();
  const call = (name, args) => mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1,
    method: name ? 'tools/call' : 'tools/list', params: { name, arguments: args } }) + '\n');
  const result = async () => JSON.parse((await lines.next()).value).result;
  const read = async () => JSON.parse((await result()).content[0].text);
  call();
  assert.ok((await result()).tools.some(tool => tool.name === 'browser_switch_profile'));
  await new Promise(resolve => setTimeout(resolve, 150));
  call('browser_switch_profile', { name: 'demo', create: true });
  assert.equal((await read()).connected, false);
  const dir = path.join(home, '.config/helium-profiles');
  fs.symlinkSync(home, path.join(dir, 'escape'));
  call('browser_switch_profile', { name: 'escape', create: true });
  assert.ok((await result()).isError);
  call('browser_list_profiles');
  const list = await read();
  assert.equal(list.active, 'demo');
  assert.deepEqual(list.profiles.find(p => p.name === 'demo'), { name: 'demo', configured: true, connected: false });
  const bin = path.join(home, '.local/opt/helium');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'helium-wrapper'), '#!/bin/sh\nprintf "%s\\n" "$@" > "$HOME/args"\n', { mode: 0o700 });
  call('browser_switch_profile', { name: 'demo', launch: true });
  const file = path.join(home, 'args');
  for (let i = 0; i < 100 && !fs.existsSync(file); i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(fs.readFileSync(file, 'utf8').includes('--user-data-dir=' + dir + '/demo'));
  await extension('demo');
  assert.equal((await read()).connected, true);
});

test('close_others spares default and profiles reserved by another agent', async t => {
  const { agent, extension } = await fixture(t);
  const primary = await extension();
  const busy = await extension('busy');
  const idle = await extension('idle');
  await extension('target');
  await agent('other', 'busy');
  assert.equal((await busy.next()).session, 'other');
  const x = await agent('x');
  assert.equal((await primary.next()).session, 'x');
  x.post(action('switch_profile', { name: 'target', close_others: true }));
  assert.deepEqual((await x.next()).data.closing, ['idle']);
  assert.deepEqual(await idle.next(), { type: 'event', event: 'close_profile', data: { name: 'idle' } });
  assert.equal((await primary.next()).type, 'session_end');
});

test('disconnect reports an uncertain result without replaying the action', async t => {
  const { agent, extension } = await fixture(t);
  const first = await extension('only');
  const x = await agent('x');
  await first.next();
  x.post(action('click'));
  assert.equal((await first.next()).action, 'click');
  first.close();
  assert.match((await x.next()).error, /disconnected/);
  const second = await extension('only');
  assert.equal((await second.next()).type, 'session_start');
  x.post(action('list_tabs'));
  assert.equal((await second.next()).action, 'list_tabs');
});

test('rejects a Chromium extension claiming another named profile', async t => {
  const { port } = await fixture(t);
  const ws = new WebSocket('ws://127.0.0.1:' + port, { origin: 'chrome-extension://' + 'a'.repeat(32) });
  await once(ws, 'open');
  ws.send(JSON.stringify({ type: 'event', event: 'connected', data: { profile: 'demo' } }));
  const [code] = await once(ws, 'close', { signal: AbortSignal.timeout(2000) });
  assert.equal(code, 4002);
});

test('switch-back waits for both socket shutdown and lock release, then launches once', async t => {
  const { agent, extension, home } = await fixture(t, `
    const fs = require('node:fs');
    const helium = require(process.cwd() + '/bridge-server/helium-profile');
    helium.running = () => fs.existsSync(process.env.HOME + '/locked') ? 42 : undefined;
    helium.launch = name => {
      fs.appendFileSync(process.env.HOME + '/launches', name);
      return new (require('node:events').EventEmitter)();
    };
  `);
  const lock = path.join(home, 'locked');
  const launches = path.join(home, 'launches');
  fs.mkdirSync(path.join(home, '.config/helium-profiles/work'), { recursive: true });
  const old = await extension('work');
  await extension();
  const x = await agent('x', 'default');
  const y = await agent('y', 'default');
  x.post(action('switch_profile', { name: 'default', close_others: true }));
  assert.deepEqual((await x.next()).data.closing, ['work']);
  assert.equal((await old.next()).event, 'close_profile');

  async function switchBack(client) {
    client.post(action('switch_profile', { name: 'work', launch: true }, 'switch'));
    // A list request acts as a barrier while the switch is pending.
    client.post(action('list_profiles', {}, 'list'));
    const reply = await client.next();
    assert.equal(reply.id, 'list');
    assert.equal(reply.data.active, 'default');
    assert.equal(reply.data.profiles.find(p => p.name === 'work').connected, false);
  }
  y.post(change('work'));
  assert.match((await y.next()).error, /closing/);
  await switchBack(x);
  // Even if no lock is visible, the old socket alone blocks relaunch.
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(fs.existsSync(launches), false);
  fs.writeFileSync(lock, '');
  old.close();
  await once(old, 'close');
  await switchBack(y);
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(fs.existsSync(launches), false);
  fs.unlinkSync(lock);
  for (let i = 0; i < 100 && !fs.existsSync(launches); i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(fs.readFileSync(launches, 'utf8'), 'work');
  const fresh = await extension('work');
  for (const client of [x, y]) {
    const result = await client.next();
    assert.equal(result.id, 'switch');
    assert.equal(result.data.connected, true);
    assert.equal(result.data.active, 'work');
  }
  x.post(action('list_tabs'));
  assert.equal((await fresh.next()).type, 'session_start');
  assert.equal((await fresh.next()).action, 'list_tabs');
});
