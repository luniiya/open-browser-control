#!/usr/bin/env node
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const home = os.homedir();
const root = path.join(home, '.config/helium-profiles');
const helium = path.join(home, '.local/opt/helium');
const extension = path.resolve(__dirname, '../extension');

function valid(name) {
  return typeof name === 'string' && /^[a-z0-9][a-z0-9_-]{0,62}$/.test(name);
}

function directory(name) {
  if (!valid(name)) throw new Error('Invalid profile name. Use lowercase letters, digits, underscores or hyphens.');
  return name === 'default' ? path.join(home, '.config/net.imput.helium') : path.join(root, name);
}

// Chromium derives an unpacked extension ID from the absolute path on Linux.
function extensionOrigin(name) {
  const bundle = path.join(directory(name), '.obc-extension');
  const hash = require('node:crypto').createHash('sha256').update(bundle).digest('hex');
  const id = hash.slice(0, 32).replace(/./g, digit => String.fromCharCode(97 + parseInt(digit, 16)));
  return 'chrome-extension://' + id;
}

function exists(dir) {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error('Expected a real directory at ' + dir);
  return !!stat;
}

function configured() {
  const names = exists(directory('default')) ? ['default'] : [];
  if (exists(root)) {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (entry.isDirectory() && valid(entry.name) && entry.name !== 'default') names.push(entry.name);
    }
  }
  return names;
}

function ensure(name, create) {
  const dir = directory(name);
  if (name !== 'default' && !exists(root) && create) fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!exists(dir)) {
    if (!create) throw new Error('Unknown profile. Use create: true to create it.');
    fs.mkdirSync(dir, { mode: 0o700 });
  }
  return dir;
}

// Avoid opening a second window while a running extension reconnects.
function running(name) {
  const dir = directory(name);
  try {
    const pid = Number(fs.readlinkSync(path.join(dir, 'SingletonLock')).split('-').pop());
    if (!Number.isSafeInteger(pid) || pid <= 1) return;
    if (fs.readlinkSync('/proc/' + pid + '/exe') !== path.join(helium, 'helium')) return;
    // Helium may replace NUL separators with spaces in its process title.
    const args = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split(/[\0 ]+/);
    if (name === 'default' || args.includes('--user-data-dir=' + dir)) return pid;
  } catch { /* Missing or stale lock */ }
}

function launch(name, managed = false) {
  const dir = ensure(name, false);
  const wrapper = path.join(helium, 'helium-wrapper');
  fs.accessSync(wrapper, fs.constants.X_OK);
  let bundle = extension;
  if (name !== 'default') {
    // A stable unpacked path gives each profile its own extension ID.
    bundle = path.join(dir, '.obc-extension');
    if (!running(name)) {
      const staging = fs.mkdtempSync(path.join(dir, '.obc-build-'));
      try {
        fs.cpSync(extension, staging, { recursive: true });
        const file = path.join(staging, 'manifest.json');
        const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
        manifest.name = 'Open Browser Control [' + name + ']';
        fs.writeFileSync(file, JSON.stringify(manifest));
        if (exists(bundle)) fs.rmSync(bundle, { recursive: true });
        fs.renameSync(staging, bundle);
      } finally {
        fs.rmSync(staging, { recursive: true, force: true });
      }
    }
  }
  const args = [wrapper, '--load-extension=' + bundle, '--user-data-dir=' + dir];
  if (name !== 'default') args.push('--no-first-run', '--disable-background-mode');
  // Keep the browser outside the bridge's systemd cgroup across restarts.
  if (managed && process.env.INVOCATION_ID) args.unshift('systemd-run', '--user', '--collect', '--quiet', '--');
  const child = spawn(args.shift(), args, { detached: true, stdio: 'ignore' });
  if (child.spawnfile !== 'systemd-run') child.unref();
  return child;
}

module.exports = { extensionOrigin, valid, configured, ensure, running, launch };

if (require.main === module) {
  try {
    if (process.argv.length !== 3) throw new Error('Usage: helium-profile <name>');
    const name = process.argv[2];
    ensure(name, true);
    launch(name, true).on('error', err => { console.error(err.message); process.exitCode = 1; });
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
