// Pi's registry in fluide's run folder, the wake poke, and Claude sessions that Pi hosts.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, unlinkSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { userInfo } from 'node:os';
import { detectSelf, fluideRunDir, foldPiHosted, piRegistryDirs, piSessions, pokePi, resolve, send } from '../lib/friends.mjs';
import { probes } from '../lib/claude-procs.mjs';

// short, so the wake socket's path stays under macOS's 103-byte limit
const root = mkdtempSync('/tmp/fr-');
const RUN = join(root, 'run');
const XSM = join(root, '.pi', 'xsm');
const BOTH = '01a20000-0000-7000-8000-00000000b0b0'; // in both folders
const OLD = '01a20000-0000-7000-8000-00000000a0a0'; // only in the legacy folder
const HOSTED = '22222222-3333-4444-8555-666666666666'; // a Claude session a Pi session runs
const KEYS = ['HOME', 'PI_XSM_DIR', 'FLUIDE_RUN_DIR', 'FLUIDE_DIR', 'PI_FLUIDE_DIR', 'PI_ATTACH_DIR', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'FRIENDS_REMOTE_HOST', 'CLAUDE_PID', 'CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID'];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
const savedPs = probes.ps;
const entry = (dir, id, name, pid = process.pid) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.json`), JSON.stringify({ id, name, cwd: '/tmp/p', pid, lastSeen: Date.now(), idle: true }));
};
const servers = [];
const listen = (path, onConn = () => {}) => new Promise((r) => {
  const s = createServer((c) => { onConn(); c.resume(); });
  servers.push(s);
  s.listen(path, r);
});

beforeAll(() => {
  for (const k of KEYS) delete process.env[k];
  process.env.HOME = root;
  process.env.FLUIDE_RUN_DIR = RUN;
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
  process.env.CODEX_HOME = join(root, 'codex');
  process.env.FRIENDS_REMOTE_HOST = '';
  probes.ps = () => '';
  mkdirSync(RUN, { mode: 0o700 });
  chmodSync(RUN, 0o700);
  entry(join(RUN, 'xsm', 'sessions'), BOTH, 'run-copy');
  entry(join(XSM, 'sessions'), BOTH, 'legacy-copy');
  entry(join(XSM, 'sessions'), OLD, 'legacy-only');
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  probes.ps = savedPs;
  servers.forEach((s) => s.close());
  rmSync(root, { recursive: true, force: true });
});

describe('the run folder (fluide-plugins#1923)', () => {
  test('mirrors fluide runDir: FLUIDE_RUN_DIR, PI_ATTACH_DIR, ~/.fluide/run on macOS, /tmp/fluide-<uid> elsewhere', () => {
    expect(fluideRunDir({ FLUIDE_RUN_DIR: '/r' }, 'darwin')).toBe('/r');
    expect(fluideRunDir({ PI_ATTACH_DIR: '/a' }, 'darwin')).toBe('/a');
    expect(fluideRunDir({ HOME: '/h' }, 'darwin')).toBe('/h/.fluide/run');
    expect(fluideRunDir({ HOME: '/h', FLUIDE_DIR: '/f' }, 'darwin')).toBe('/f/run');
    expect(fluideRunDir({ HOME: '/h', PI_FLUIDE_DIR: '/old' }, 'darwin')).toEndWith('/.pi/attach');
    const own = userInfo().homedir;
    expect(fluideRunDir({ HOME: own }, 'linux')).toBe(`/tmp/fluide-${process.getuid()}`);
    expect(fluideRunDir({ HOME: '/elsewhere' }, 'linux')).toBe(`/tmp/fluide-${process.getuid()}-${createHash('sha1').update('/elsewhere').digest('hex').slice(0, 8)}`);
  });
  test('reads the run folder first, then the legacy one; by id the run folder wins', async () => {
    expect(piRegistryDirs()).toEqual([join(RUN, 'xsm', 'sessions'), join(XSM, 'sessions')]);
    const rows = await piSessions();
    expect(rows.find((r) => r.id === BOTH).name).toBe('run-copy');
    expect(rows.find((r) => r.id === OLD).name).toBe('legacy-only');
    expect((await resolve('pi:run-copy')).id).toBe(BOTH);
  });
  test('a run folder open to others is not read', async () => {
    chmodSync(RUN, 0o755);
    try {
      expect(piRegistryDirs()).toEqual([join(XSM, 'sessions')]);
      expect((await piSessions()).find((r) => r.id === BOTH).name).toBe('legacy-copy');
    } finally { chmodSync(RUN, 0o700); }
  });
  test('PI_XSM_DIR keeps everything in that folder', () => {
    process.env.PI_XSM_DIR = XSM;
    try { expect(piRegistryDirs()).toEqual([join(XSM, 'sessions')]); } finally { delete process.env.PI_XSM_DIR; }
  });
});

describe('sending to Pi', () => {
  test('pokes the wake socket so the session reads its inbox now, else says it waits for the rescan', async () => {
    let pokes = 0;
    mkdirSync(join(XSM, 'wake'), { recursive: true });
    await listen(join(XSM, 'wake', `${BOTH}.sock`), () => { pokes++; });
    const warnings = [];
    const now = await send(`pi:${BOTH}`, 'ping', { onWarning: (w) => warnings.push(w) });
    expect(now).toMatchObject({ status: 'written', harness: 'pi', id: BOTH, pickup: 'now' });
    await Bun.sleep(50);
    expect(pokes).toBe(1);
    const later = await send(`pi:${OLD}`, 'ping', { onWarning: () => {} });
    expect(later.pickup).toBe('rescan');
    // an unidentified sender: the sender is told there is no route, and Pi is told the mail came through friends
    expect(now.replyRoute).toBe(false);
    expect(now.noReplyRoute).toContain('--reply-to');
    expect(warnings).toEqual([expect.stringContaining('No reply route')]);
    const dir = join(XSM, 'inbox', BOTH);
    const mail = JSON.parse(readFileSync(join(dir, readdirSync(dir)[0]), 'utf8'));
    expect(mail).toMatchObject({ harness: 'friends', from: { id: 'friends' } });
    expect(mail.text).toEndWith('No reply route: the sender is not a session friends can identify.');
  });
  test('a poke Pi answers by dropping the connection still counts as a poke', async () => {
    // Pi's wake server destroys each connection at once; a client in another process often sees that as ECONNRESET
    // before it sees the connection (seen on a live session), so the outcome depends on which comes first
    const fake = (code) => () => {
      const s = new EventEmitter();
      Object.assign(s, { setTimeout() {}, end() {}, destroy() {} });
      queueMicrotask(() => (code ? s.emit('error', Object.assign(new Error(code), { code })) : s.emit('connect')));
      return s;
    };
    const poke = (code) => pokePi(BOTH, { connect: fake(code) });
    expect([await poke(null), await poke('ECONNRESET'), await poke('EPIPE'), await poke('ENOENT'), await poke('ECONNREFUSED')]).toEqual([true, true, true, false, false]);
  });
  test('--no-reply raises no warning', async () => {
    const warnings = [];
    const out = await send(`pi:${OLD}`, 'quiet', { noReply: true, onWarning: (w) => warnings.push(w) });
    expect([out.noReplyRoute, warnings]).toEqual([undefined, []]);
  });
});

describe('a Claude session Pi hosts', () => {
  const HOST = '01a20000-0000-7000-8000-00000000c0c0';
  let pi;
  beforeAll(async () => {
    // the Claude process (this test's parent) runs under a Pi process (a sleeping child stands in for it)
    pi = spawn('sleep', ['60'], { stdio: 'ignore' });
    const sock = join(root, 'h.sock');
    await listen(sock);
    mkdirSync(join(root, 'claude', 'sessions'), { recursive: true });
    writeFileSync(join(root, 'claude', 'sessions', `${process.ppid}.json`), JSON.stringify({ pid: process.ppid, sessionId: HOSTED, name: 'inner', cwd: '/tmp/i', messagingSocketPath: sock }));
    entry(join(RUN, 'xsm', 'sessions'), HOST, 'pi-host', pi.pid);
    probes.ps = () => `${process.ppid} ${pi.pid} 0:01 ?? /usr/local/bin/claude\n${pi.pid} 1 0:02 ?? pi`;
  });
  afterAll(() => { probes.ps = () => ''; pi.kill(); });
  test('a claude: target for it resolves to the Pi session, naming the route it came by', async () => {
    expect(await resolve(`claude:${HOSTED}`)).toMatchObject({ harness: 'pi', id: HOST, via: `claude:${HOSTED}` });
  });
  test('sending to it writes the Pi inbox, not the inner socket', async () => {
    const out = await send(`claude:${HOSTED}`, 'hello', { replyTo: `pi:${OLD}` });
    expect(out).toMatchObject({ harness: 'pi', id: HOST, via: `claude:${HOSTED}`, replyRoute: true });
    expect(readdirSync(join(XSM, 'inbox', HOST))).toHaveLength(1);
  });
  test('run inside it, the sender is the Pi session', async () => {
    expect(await detectSelf()).toMatchObject({ harness: 'pi', id: HOST, mode: 'bypass' });
  });
  test('when its Pi session is archived, neither the target nor a reply route through it is accepted', async () => {
    writeFileSync(join(XSM, 'archived.json'), JSON.stringify({ [HOST]: true }));
    try {
      await expect(resolve(`claude:${HOSTED}`)).rejects.toThrow(`runs in Pi session pi:${HOST}, which is archived`);
      await expect(send(`pi:${OLD}`, 'x', { replyTo: `claude:${HOSTED}` })).rejects.toThrow(/archived/);
    } finally { unlinkSync(join(XSM, 'archived.json')); }
  });
  test('a hosted session whose own inbox is gone still reaches its Pi session', async () => {
    const rec = join(root, 'claude', 'sessions', `${process.ppid}.json`);
    const before = readFileSync(rec, 'utf8');
    writeFileSync(rec, JSON.stringify({ ...JSON.parse(before), messagingSocketPath: null }));
    try { expect(await resolve(`claude:${HOSTED}`)).toMatchObject({ harness: 'pi', id: HOST }); } finally { writeFileSync(rec, before); }
  });
  test('ls folds every hosted Claude session into its Pi row, and keeps one whose Pi is not listed', () => {
    const rows = [
      { harness: 'claude', id: 'a' }, { harness: 'claude', id: 'b' }, { harness: 'claude', id: 'c' }, { harness: 'claude', id: 'd' },
      { harness: 'pi', id: 'P' },
    ];
    const hosted = new Map([['a', { id: 'P' }], ['b', { id: 'P' }], ['c', { id: 'gone' }]]);
    expect(foldPiHosted(rows, hosted)).toEqual([{ harness: 'claude', id: 'c' }, { harness: 'claude', id: 'd' }, { harness: 'pi', id: 'P', inner: ['claude:a', 'claude:b'] }]);
  });
});
