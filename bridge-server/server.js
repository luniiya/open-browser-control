#!/usr/bin/env node

// Loopback bridge with one extension per profile and one profile per agent.
const { WebSocketServer, WebSocket } = require('ws');
const crypto = require('crypto');

const args = process.argv.slice(2);
function getArg(name, defaultValue) {
  const idx = args.indexOf(`--${name}`);
  return idx !== -1 && args[idx + 1] ? args[idx + 1] : defaultValue;
}

const PORT = parseInt(getArg('port', '9334'), 10);

// ─── Message Validation ─────────────────────────────────────────────────────

const VALID_AGENT_ACTIONS = new Set([
  'list_profiles', 'switch_profile', 'screenshot', 'click', 'type', 'keypress', 'scroll', 'navigate', 'wait',
  'get_dom', 'get_page_info', 'execute_js', 'select_option', 'hover',
  'request_user', 'new_tab', 'new_tab_group', 'close_tab', 'switch_tab', 'list_tabs',
]);

const VALID_MESSAGE_TYPES = new Set([
  'action', 'ping', 'pong', 'get_tool_schema', 'tool_schema',
  'session_start', 'session_end', 'session_update',
  'result', 'event',
]);

function isValidMessage(msg) {
  if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return false;
  if (!VALID_MESSAGE_TYPES.has(msg.type)) return false;
  if (msg.type === 'action') {
    if (typeof msg.id !== 'string' || !msg.id) return false;
    if (!VALID_AGENT_ACTIONS.has(msg.action)) return false;
  }
  if (msg.type === 'session_start' && typeof msg.name !== 'string') return false;
  return true;
}

// ─── State ───────────────────────────────────────────────────────────────────

const helium = require('./helium-profile');
const extensions = new Map();
const agents = new Map();
const launches = new Map();
const closingProfiles = new Map();
const { setTimeout: delay } = require('node:timers/promises');

function send(ws, msg) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function reply(agent, msg, data, error) {
  send(agent.ws, { type: 'result', id: msg.id, session: agent.session, success: !error, data, error });
}

function relay(agent, msg) {
  send(extensions.get(agent.profile), { ...msg, session: agent.session });
}

function start(agent) {
  relay(agent, { type: 'session_start', name: agent.name });
}

function listProfiles(agent) {
  const disk = new Set(helium.configured());
  const names = new Set(['default', ...disk, ...extensions.keys(), ...closingProfiles.keys(), agent.profile]);
  return {
    active: agent.profile,
    profiles: [...names].sort().map(name => ({
      name, configured: disk.has(name), connected: extensions.has(name),
    })),
  };
}

// Never replay a sent action after a disconnect. It may have already run.
function disconnect(profile) {
  extensions.delete(profile);
  for (const agent of agents.values()) {
    if (agent.profile !== profile) continue;
    for (const [id, request] of agent.pending) {
      if (request.queued) continue;
      clearTimeout(request.timeout);
      agent.pending.delete(id);
      reply(agent, request.msg, null, 'Extension disconnected. Check the browser before retrying.');
    }
  }
}

// Stop routing immediately. The extension socket can disappear well before
// Helium releases SingletonLock, so neither signal alone permits a relaunch.
async function waitForShutdown(name, ws) {
  const deadline = Date.now() + 5000;
  try {
    while (Date.now() < deadline) {
      await delay(100);
      if (ws.readyState === WebSocket.CLOSED && !helium.running(name)) return true;
    }
    // A cancelled window close must re-register before it can receive work.
    ws.close(4001, 'Shutdown timed out');
    return false;
  } finally {
    closingProfiles.delete(name);
  }
}

function closeProfile(name) {
  const ws = extensions.get(name);
  extensions.delete(name);
  closingProfiles.set(name, waitForShutdown(name, ws));
  send(ws, { type: 'event', event: 'close_profile', data: { name } });
}

function launchProfile(name, deadline) {
  if (launches.has(name)) return launches.get(name).promise;
  let resolve, reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  const timer = setTimeout(() => finish(new Error('Timed out waiting for extension in ' + name)), deadline - Date.now());
  function finish(error) {
    if (launches.get(name)?.promise !== promise) return;
    clearTimeout(timer);
    launches.delete(name);
    if (error) reject(error);
    else resolve();
  }
  launches.set(name, { promise, finish });
  try {
    if (!helium.running(name)) {
      const child = helium.launch(name, true);
      child.on('error', finish);
      child.on('exit', code => {
        if (code) finish(new Error('Helium launch failed for ' + name));
      });
    }
  } catch (error) { finish(error); }
  return promise;
}

async function switchProfile(agent, msg) {
  const { name, create = false, launch = false, close_others = false } = msg.params || {};
  if (!helium.valid(name) || [create, launch, close_others].some(v => typeof v !== 'boolean')) {
    throw new Error('Invalid profile name or options');
  }
  const deadline = Date.now() + 25000;
  const shutdown = closingProfiles.get(name);
  if (shutdown) {
    if (!launch) throw new Error('Profile closing. Use launch: true to reopen it.');
    if (!(await shutdown)) throw new Error('Timed out waiting for Helium to close ' + name);
    if (agents.get(agent.session) !== agent) return;
  }
  if (!extensions.has(name)) {
    helium.ensure(name, create);
    if (launch) await launchProfile(name, deadline);
    if (!extensions.has(name) && !create) throw new Error('Profile offline. Use launch: true.');
  }
  if (agents.get(agent.session) !== agent) return;
  if (agent.profile !== name) {
    if (agent.started) relay(agent, { type: 'session_end' });
    agent.started = false;
    agent.profile = name;
  }
  const closing = [];
  if (close_others && extensions.has(name)) {
    for (const other of extensions.keys()) {
      if (other === name || other === 'default') continue;
      if ([...agents.values()].some(a => a.profile === other || a.target === other)) continue;
      closeProfile(other);
      closing.push(other);
    }
  }
  reply(agent, msg, { active: name, connected: extensions.has(name), closing });
}

function handleAgent(agent, msg) {
  if (msg.type === 'session_update') {
    agent.name = msg.name || agent.name;
    if (!agent.started) return;
  }
  if (msg.type === 'action' && msg.action === 'list_profiles') {
    return reply(agent, msg, listProfiles(agent));
  }
  if (agent.switching) return reply(agent, msg, null, 'Profile switch in progress');
  if (msg.type === 'action' && msg.action === 'switch_profile') {
    if (agent.pending.size) return reply(agent, msg, null, 'Wait for outstanding requests before switching');
    agent.switching = true;
    agent.target = msg.params?.name;
    switchProfile(agent, msg).catch(err => reply(agent, msg, null, err.message))
      .finally(() => { agent.switching = false; delete agent.target; });
    return;
  }
  if (!['action', 'get_tool_schema', 'session_update', 'session_end', 'ping', 'pong'].includes(msg.type)) return;
  const online = extensions.get(agent.profile)?.readyState === WebSocket.OPEN;
  if (!agent.started) {
    agent.started = true;
    start(agent);
  }
  if (msg.id && ['action', 'get_tool_schema'].includes(msg.type)) {
    if (agent.pending.has(msg.id)) throw new Error('Duplicate request ID');
    const timeout = setTimeout(() => {
      agent.pending.delete(msg.id);
      reply(agent, msg, null, 'Browser request timed out in profile ' + agent.profile);
    }, !online ? 25000 : 30000);
    agent.pending.set(msg.id, { msg, queued: !online, timeout });
  }
  if (online) relay(agent, msg);
}

// ─── WebSocket Server ────────────────────────────────────────────────────────

const httpServer = require('node:http').createServer();
const wss = new WebSocketServer({
  server: httpServer,
  // Local agents omit Origin. Block web pages from controlling the browser.
  verifyClient: ({ origin }) => !origin || /^(chrome|moz)-extension:\/\//.test(origin),
});
httpServer.listen(PORT, '127.0.0.1', () => {
  log(`Bridge server listening on ws://127.0.0.1:${PORT}`);
});

wss.on('connection', (ws, req) => {
  let profile, agent;
  ws.on('message', data => {
    if (ws.readyState !== WebSocket.OPEN) return;
    let msg;
    try { msg = JSON.parse(data); } catch { return; }
    if (!isValidMessage(msg)) return;

    if (!profile && !agent) {
      if (msg.type === 'event' && msg.event === 'connected') {
        const name = msg.data?.profile ?? 'default';
        if (!helium.valid(name)) return ws.close(4002, 'Invalid profile');
        const origin = req.headers.origin;
        if (origin && name !== 'default' && origin !== helium.extensionOrigin(name)) {
          return ws.close(4002, 'Profile does not match extension path');
        }
        if (closingProfiles.has(name)) return ws.close(4001, 'Profile closing');
        const old = extensions.get(name);
        ws.instanceId = msg.data?.instanceId;
        if (old && (!ws.instanceId || ws.instanceId !== old.instanceId)) {
          send(ws, { type: 'event', event: 'rejected', data: { reason: 'Profile already connected: ' + name } });
          return ws.close(4002, 'Profile occupied');
        }
        profile = name;
        if (old) disconnect(name);
        extensions.set(name, ws);
        old?.close(4001, 'Reconnected');
        log('Extension connected: ' + name);
        for (const a of agents.values()) {
          if (a.profile !== name || !a.started) continue;
          start(a);
          for (const request of a.pending.values()) {
            if (!request.queued) continue;
            request.queued = false;
            relay(a, request.msg);
          }
        }
        launches.get(name)?.finish();
        return;
      }

      if (req.headers.origin) return ws.close(4002, 'Expected extension handshake');
      const explicit = msg.type === 'session_start';
      const session = explicit && msg.session || crypto.randomUUID().slice(0, 8);
      const selected = msg.profile ?? (extensions.size === 1 ? extensions.keys().next().value : 'default');
      if (typeof session !== 'string' || agents.has(session) || !helium.valid(selected)) {
        return ws.close(4002, 'Invalid or duplicate session');
      }
      agent = { ws, session, profile: selected, name: msg.name || 'Agent', pending: new Map(), started: !msg.lazy };
      agents.set(session, agent);
      if (agent.started) start(agent);
      if (explicit) {
        send(ws, { type: 'session_started', session, name: agent.name, profile: selected });
        return;
      }
    }

    if (profile) {
      const a = agents.get(msg.session);
      if (extensions.get(profile) !== ws || a?.profile !== profile || !a.started) return;
      if (msg.type === 'result' || msg.type === 'tool_schema') {
        const request = a.pending.get(msg.id);
        if (!request || request.queued) return;
        clearTimeout(request.timeout);
        a.pending.delete(msg.id);
      } else if (msg.type !== 'event' && msg.type !== 'pong') return;
      send(a.ws, msg);
    } else {
      try { handleAgent(agent, msg); }
      catch (err) { reply(agent, msg, null, err.message); }
    }
  });

  ws.on('close', () => {
    if (profile && extensions.get(profile) === ws) disconnect(profile);
    if (agent) {
      agents.delete(agent.session);
      for (const request of agent.pending.values()) clearTimeout(request.timeout);
      if (agent.started) relay(agent, { type: 'session_end' });
    }
  });
  ws.on('error', () => {});
});

function log(msg) {
  process.stderr.write(`[obc-bridge] ${msg}\n`);
}

// ─── Cleanup ─────────────────────────────────────────────────────────────────

httpServer.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    log(`Port ${PORT} already in use. Another bridge is running.`);
    log('MCP servers should connect to the existing bridge as clients.');
    process.exit(0);
  }
  log(`Server error: ${err.message}`);
});

process.on('SIGINT', () => { wss.close(); process.exit(0); });
process.on('SIGTERM', () => { wss.close(); process.exit(0); });

module.exports = { PORT };
