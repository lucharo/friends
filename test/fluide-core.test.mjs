// Pi sessions through fluide core: its client socket's session list (asleep sessions and those on other machines
// included) and its agent socket's session send, against a fake core in a temporary folder. Never the real core.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { detectSelf, piInventory, piSessions, resolve, send } from '../lib/friends.mjs';
import { probes } from '../lib/claude-procs.mjs';
import { coreSocketPath } from '../lib/fluide-core.mjs';

// short, so the sockets' paths stay under macOS's 103-byte limit
const root = mkdtempSync('/tmp/frc-');
const XSM = join(root, 'xsm');
const CORE = join(root, 'core.sock');
const AGENT = join(root, 'agent.sock');
const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const LIVE = '01a30000-0000-7000-8000-00000000a001'; // live, and in the registry an older Pi writes
const SLEEPY = '01a30000-0000-7000-8000-00000000a002'; // asleep
const FAR_ID = '01a30000-0000-7000-8000-00000000a003';
const FAR = `${FAR_ID}@gpu-box-3`; // on another machine
const SHELVED = '01a30000-0000-7000-8000-00000000a004'; // archived
const LEGACY = '01a30000-0000-7000-8000-00000000a005'; // only in the registry: a Pi from before specification 5.0
const LIST = [
  { id: LIVE, name: 'lane a', cwd: '/w/a', idle: false, archived: false },
  { id: SLEEPY, name: 'sleeper', cwd: '/w/s', idle: true, archived: false, asleep: 1797022272879 },
  { id: FAR, name: 'far one', cwd: '/home/u/f', idle: true, archived: false, remote: true, host: 'gpu-box-3' },
  { id: SHELVED, name: 'shelved', cwd: '/w/x', idle: true, archived: true },
];
const KEYS = ['HOME', 'PI_XSM_DIR', 'FLUIDE_CORE_SOCKET', 'PI_FLUIDE_AGENT_SOCK', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'FRIENDS_REMOTE_HOST', 'CLAUDE_PID', 'CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID', 'PI_SESSION_ID'];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
const savedPs = probes.ps;

// The fake core: the client socket answers hello and sessions.list as specification/client-protocol.json says; the
// agent socket hands each command line to `agent`, which answers it (an object), or closes the connection (null).
const core = { hellos: [], list: LIST, refuse: null, listError: null };
let agent = () => null;
const asked = [];
const lines = (c, onLine) => {
  let buf = '';
  c.setEncoding('utf8');
  c.on('data', (d) => {
    buf += d;
    for (let nl; (nl = buf.indexOf('\n')) >= 0;) {
      const l = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (l.trim()) onLine(JSON.parse(l));
    }
  });
  c.on('error', () => {});
};
const servers = [
  createServer((c) => lines(c, (f) => {
    if (f.t === 'hello') {
      core.hellos.push(f);
      const r = core.refuse;
      core.refuse = null;
      if (r) return c.end(`${JSON.stringify({ t: 'refuse', error: 'speak my contract', contract: r })}\n`);
      return c.write(`${JSON.stringify({ t: 'welcome', contract: f.contract, core: { version: 'test' } })}\n`);
    }
    // core pushes events to every client; friends reads past them
    c.write(`${JSON.stringify({ t: 'evt', name: 'sessions.changed', data: [] })}\n`);
    c.write(`${JSON.stringify(core.listError ? { t: 'res', id: f.id, ok: false, error: core.listError } : { t: 'res', id: f.id, ok: true, result: core.list })}\n`);
  })),
  createServer((c) => lines(c, (m) => {
    asked.push(m);
    const answer = agent(m);
    if (answer) c.write(`${JSON.stringify({ id: m.id, ...answer })}\n`);
    else c.destroy();
  })),
];
const inbox = (id) => (existsSync(join(XSM, 'inbox', id)) ? readdirSync(join(XSM, 'inbox', id)) : []);
const written = (id) => inbox(id).map((f) => JSON.parse(readFileSync(join(XSM, 'inbox', id, f), 'utf8')));
// what core does with a mail item it keeps (core/session-send.mjs putMail)
const keepMail = (m) => {
  mkdirSync(join(XSM, 'inbox', m.sessionId), { recursive: true });
  writeFileSync(join(XSM, 'inbox', m.sessionId, `${m.item.at}-${m.item.id}.json`), JSON.stringify(m.item.mail));
};

beforeAll(async () => {
  for (const k of KEYS) delete process.env[k];
  process.env.HOME = root;
  process.env.PI_XSM_DIR = XSM;
  process.env.FLUIDE_CORE_SOCKET = CORE;
  process.env.PI_FLUIDE_AGENT_SOCK = AGENT;
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
  process.env.CODEX_HOME = join(root, 'codex');
  process.env.FRIENDS_REMOTE_HOST = '';
  probes.ps = () => '';
  mkdirSync(join(XSM, 'sessions'), { recursive: true });
  for (const [id, name] of [[LIVE, 'lane a (registry)'], [LEGACY, 'legacy']]) {
    writeFileSync(join(XSM, 'sessions', `${id}.json`), JSON.stringify({ id, name, cwd: '/w/r', pid: process.pid, lastSeen: Date.now(), idle: true }));
  }
  await Promise.all([[servers[0], CORE], [servers[1], AGENT]].map(([s, p]) => new Promise((r) => s.listen(p, r))));
});
beforeEach(() => {
  core.hellos.length = 0;
  core.list = LIST;
  core.refuse = null;
  core.listError = null;
  asked.length = 0;
  agent = () => null;
  rmSync(join(XSM, 'inbox'), { recursive: true, force: true });
  rmSync(join(XSM, 'got'), { recursive: true, force: true });
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  probes.ps = savedPs;
  servers.forEach((s) => s.close());
  rmSync(root, { recursive: true, force: true });
});

describe("core's session list", () => {
  test('lists every session core lists, asleep and on other machines included, one row per id with the registry', async () => {
    const rows = await piSessions();
    expect(rows).toEqual([
      { harness: 'pi', name: 'lane a', id: LIVE, cwd: '/w/a', host: 'local', canReceive: true, status: 'working', source: 'core', pid: process.pid, names: ['lane a (registry)'] },
      { harness: 'pi', name: 'sleeper', id: SLEEPY, cwd: '/w/s', host: 'local', canReceive: true, status: 'asleep', source: 'core' },
      { harness: 'pi', name: 'far one', id: FAR, cwd: '/home/u/f', host: 'gpu-box-3', canReceive: true, status: 'idle', source: 'core' },
      { harness: 'pi', name: 'shelved', id: SHELVED, cwd: '/w/x', host: 'local', canReceive: false, status: 'idle', source: 'core' },
      { harness: 'pi', name: 'legacy', id: LEGACY, cwd: '/w/r', host: 'local', canReceive: true, status: 'idle', pid: process.pid },
    ]);
    expect(core.hellos).toEqual([{ t: 'hello', contract: 4, client: { name: 'friends', version: VERSION } }]);
  });
  test("a core that refuses friends' contract and names its own is asked again in that one", async () => {
    core.refuse = 5;
    expect((await piSessions()).map((r) => r.id)).toContain(SLEEPY);
    expect(core.hellos.map((h) => h.contract)).toEqual([4, 5]);
  });
  test("a list core cannot give still returns the registry's sessions, and says why", async () => {
    core.listError = 'busy';
    const { rows, error } = await piInventory();
    expect([rows.map((r) => r.id).sort(), error]).toEqual([[LIVE, LEGACY], "fluide core's session list: busy"]);
  });
  test('ls shows asleep sessions and sessions on other machines', async () => {
    const child = Bun.spawn([process.execPath, new URL('../bin/friends.mjs', import.meta.url).pathname, 'ls'], { env: process.env, stdout: 'pipe', stderr: 'pipe' });
    const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    expect(code).toBe(0);
    const line = (id) => out.split('\n').find((l) => l.includes(id))?.split(/\s{2,}/);
    expect([line(SLEEPY), line(FAR), line(SHELVED)]).toEqual([
      ['pi', 'sleeper', SLEEPY, '/w/s', 'yes, asleep'],
      ['pi@gpu', 'far one', FAR, '/home/u/f', 'yes'],
      ['pi', 'shelved', SHELVED, '/w/x', 'no'],
    ]);
    expect(out).toContain('asleep: a Pi session fluide put to sleep; a message wakes it.');
  });
});

describe('resolving a Pi target from core', () => {
  test('a short id, a full id or <id>@<host> names a session on another machine', async () => {
    expect((await resolve('pi:0000a003')).id).toBe(FAR);
    expect((await resolve(`pi:${FAR_ID}`)).id).toBe(FAR);
    expect(await resolve(`pi:${FAR}`)).toMatchObject({ id: FAR, host: 'gpu-box-3' });
    await expect(resolve(`pi:${FAR_ID}@gpu-box-2`)).rejects.toThrow(/No live session/);
  });
  test('a reply route names a session on this machine only', async () => {
    await expect(send(`pi:${LIVE}`, 'x', { replyTo: 'pi:0000a003' })).rejects.toThrow('No live session matches pi:0000a003');
    await expect(send(`pi:${LIVE}`, 'x', { replyTo: 'pi:far one' })).rejects.toThrow('No live session matches pi:far one');
    expect(asked).toEqual([]);
    expect((await resolve('pi:far one')).id).toBe(FAR);
  });
  test("a session's start name (its tmux pi-<name>) and former names resolve it, as Pi's send_message reads them; its title first", async () => {
    const SLUG = '01a30000-0000-7000-8000-00000000a006';
    core.list = [...LIST, { id: SLUG, name: 'Throwaway: canary (#21)', cwd: '/w/c', idle: true, archived: false, tmux: 'pi-fr-canary-21', aliases: ['canary-old'] },
      { id: SHELVED.replace('a004', 'a007'), name: 'other', cwd: '/w/o', idle: true, archived: false, tmux: 'pi-sleeper' }];
    expect((await resolve('pi:fr-canary-21')).id).toBe(SLUG);
    expect((await resolve('pi:Canary-Old')).id).toBe(SLUG);
    expect((await resolve('pi:Throwaway: canary (#21)')).id).toBe(SLUG);
    // a title wins over another session's start name
    expect((await resolve('pi:sleeper')).id).toBe(SLEEPY);
    const row = (await piSessions()).find((r) => r.id === SLUG);
    expect(row.names).toEqual(['canary-old', 'fr-canary-21']);
    // the registry's own title for a session core names otherwise is one of its names
    expect((await piSessions()).find((r) => r.id === LIVE).names).toEqual(['lane a (registry)']);
    expect((await piSessions()).find((r) => r.id === SLEEPY).names).toBeUndefined();
  });
  test("an older Pi's registry entry resolves by its start name and former names too", async () => {
    const REG = '01a30000-0000-7000-8000-00000000a008';
    const file = join(XSM, 'sessions', `${REG}.json`);
    writeFileSync(file, JSON.stringify({ id: REG, name: 'registry only', cwd: '/w/g', pid: process.pid, lastSeen: Date.now(), idle: true, tmux: 'pi-reg-slug', aliases: ['reg-old'] }));
    try {
      expect((await resolve('pi:reg-slug')).id).toBe(REG);
      expect((await resolve('pi:reg-old')).id).toBe(REG);
      // core's row for a session wins, and keeps the names only its registry entry has
      writeFileSync(join(XSM, 'sessions', `${LIVE}.json`), JSON.stringify({ id: LIVE, name: 'lane a (registry)', cwd: '/w/r', pid: process.pid, lastSeen: Date.now(), idle: true, aliases: ['lane-old'] }));
      expect(await resolve('pi:lane-old')).toMatchObject({ id: LIVE, source: 'core' });
      // a registry title that is also its start name, under another title in core, still names it
      writeFileSync(join(XSM, 'sessions', `${LIVE}.json`), JSON.stringify({ id: LIVE, name: 'lane-w', cwd: '/w/r', pid: process.pid, lastSeen: Date.now(), idle: true, tmux: 'pi-lane-w' }));
      expect(await resolve('pi:lane-w')).toMatchObject({ id: LIVE, name: 'lane a', source: 'core' });
    } finally {
      rmSync(file);
      writeFileSync(join(XSM, 'sessions', `${LIVE}.json`), JSON.stringify({ id: LIVE, name: 'lane a (registry)', cwd: '/w/r', pid: process.pid, lastSeen: Date.now(), idle: true }));
    }
  });
  test('an asleep session resolves; an archived one does not', async () => {
    expect((await resolve('pi:sleeper')).id).toBe(SLEEPY);
    await expect(resolve('pi:shelved')).rejects.toThrow('pi:shelved is archived');
  });
});

describe('sending to a Pi session through core', () => {
  test("hands core mail for this machine's session, with a stable item id and wake, and writes nothing itself", async () => {
    agent = (m) => ({ ok: true, kept: true, itemId: m.item.id, rung: true });
    const out = await send(`pi:${LIVE}`, 'hello', { replyTo: `pi:${LEGACY}` });
    expect(out).toMatchObject({ status: 'written', harness: 'pi', id: LIVE, route: 'core', pickup: 'now', replyRoute: true });
    expect(out.messageId).toMatch(/^friends-[0-9a-f]{16}$/);
    expect(asked).toHaveLength(1);
    const { id: _requestId, item, ...line } = asked[0];
    expect(line).toEqual({ action: 'send', sessionId: LIVE, type: 'session', caller: 'script' });
    expect(item).toEqual({
      kind: 'mail', id: out.messageId, at: item.at, wake: true,
      mail: { id: out.messageId, kind: 'message', from: { id: `pi:${LEGACY}`, name: 'legacy', cwd: '/w/r' }, harness: 'pi', text: item.mail.text, at: item.at },
    });
    expect(item.mail.text).toStartWith(`[Pi peer message from legacy (pi:${LEGACY}, cwd /w/r)`);
    expect(item.mail.text).toEndWith(`To reply, call send_message with to="pi:${LEGACY}". Send once; no acknowledgement is needed unless asked.`);
    expect(inbox(LIVE)).toEqual([]);
  });
  test('an asleep session is woken by core', async () => {
    agent = (m) => ({ ok: true, kept: true, itemId: m.item.id, starting: true });
    expect(await send(`pi:${SLEEPY}`, 'wake up', { noReply: true })).toMatchObject({ id: SLEEPY, route: 'core', pickup: 'waking' });
    expect(inbox(SLEEPY)).toEqual([]);
  });
  test('a core that kept the mail but lost its answer, while Pi takes it, does not get a second copy', async () => {
    // pi-x-session-messaging renames a mail it is taking to <name>.taking, so the file's own name is gone meanwhile
    agent = (m) => {
      keepMail(m);
      const name = join(XSM, 'inbox', m.sessionId, `${m.item.at}-${m.item.id}.json`);
      renameSync(name, `${name}.taking`);
      return null;
    };
    const out = await send(`pi:${LIVE}`, 'once', { noReply: true });
    expect(out).toMatchObject({ route: 'core', pickup: 'rescan' });
    expect([asked.length, inbox(LIVE)]).toEqual([1, [`${asked[0].item.at}-${out.messageId}.json.taking`]]);
  });
  test('mail Pi has already taken (its receipt) is not written again', async () => {
    agent = (m) => {
      mkdirSync(join(XSM, 'got', m.sessionId), { recursive: true });
      writeFileSync(join(XSM, 'got', m.sessionId, `${m.item.at}-${m.item.id}.json`), '');
      return null;
    };
    await send(`pi:${LIVE}`, 'once', { noReply: true });
    expect([asked.length, inbox(LIVE)]).toEqual([1, []]);
  });
  test('a core that has not written the mail when it fails to answer is asked again under the same id, never by-passed', async () => {
    agent = (m) => (asked.length === 1 ? null : { ok: true, kept: true, itemId: m.item.id, rung: true });
    const out = await send(`pi:${LIVE}`, 'twice asked', { noReply: true });
    expect(out).toMatchObject({ route: 'core', pickup: 'now' });
    expect([asked.map((m) => m.item.id), inbox(LIVE)]).toEqual([[out.messageId, out.messageId], []]);
  });
  test('a core that never answers fails the send and friends writes nothing, since core may still write it', async () => {
    await expect(send(`pi:${LIVE}`, 'lost', { noReply: true })).rejects.toThrow(/fluide core did not answer for pi:.*It may still have kept the message/);
    expect([asked.length, asked[0].item.id === asked[1].item.id, inbox(LIVE)]).toEqual([2, true, []]);
  });
  test('a core that refuses the mail leaves it to friends, which writes it once', async () => {
    agent = () => ({ ok: false, kept: false, error: 'no' });
    const out = await send(`pi:${LIVE}`, 'by hand', { noReply: true });
    expect(out).toMatchObject({ route: 'inbox' });
    expect(written(LIVE).map((m) => [m.id, m.kind])).toEqual([[out.messageId, 'message']]);
    // an asleep session core would not wake reads it when it next wakes, not on a rescan
    expect(await send(`pi:${SLEEPY}`, 'by hand', { noReply: true })).toMatchObject({ route: 'inbox', pickup: 'on-wake' });
  });
  test('a session on another machine gets a prompt through core, retried under the same item id after a lost answer', async () => {
    agent = (m) => (asked.length === 1 ? null : { ok: true, kept: true, itemId: m.item.id });
    const out = await send(`pi:${FAR}`, 'over there', { replyTo: `pi:${LEGACY}` });
    expect(out).toMatchObject({ id: FAR, host: 'gpu-box-3', route: 'core', replyRoute: false });
    expect(asked.map((m) => [m.sessionId, m.item.kind, m.item.id])).toEqual([[FAR, 'prompt', out.messageId], [FAR, 'prompt', out.messageId]]);
    expect(asked[1].item.text).toEndWith('There is no reply route from here back to the sender: do not try to message it; tell the user if it needs a response.');
  });
  test('a core that goes away after an unanswered call fails the send as maybe kept, and nothing is written by hand', async () => {
    agent = () => { process.env.PI_FLUIDE_AGENT_SOCK = join(root, 'none.sock'); return null; };
    try {
      await expect(send(`pi:${FAR}`, 'x', { noReply: true })).rejects.toThrow('it may still have kept it');
      process.env.PI_FLUIDE_AGENT_SOCK = AGENT;
      await expect(send(`pi:${LIVE}`, 'x', { noReply: true })).rejects.toThrow('It may still have kept the message');
      expect(inbox(LIVE)).toEqual([]);
    } finally { process.env.PI_FLUIDE_AGENT_SOCK = AGENT; }
  });
  test('with no core answering, a session on another machine cannot be reached', async () => {
    process.env.PI_FLUIDE_AGENT_SOCK = join(root, 'none.sock');
    try {
      await expect(send(`pi:${FAR}`, 'x', { noReply: true })).rejects.toThrow('reached only through fluide core, and no fluide core answers');
    } finally { process.env.PI_FLUIDE_AGENT_SOCK = AGENT; }
  });
});

describe('a sender in a Pi that writes no registry entry', () => {
  // this process runs in a shell (its parent) under a Pi process; the Pi's PI_SESSION_ID reached the shell
  const PI_PID = 424242;
  beforeEach(() => { probes.ps = () => `${process.ppid} ${PI_PID} 0:01 ?? /bin/zsh\n${PI_PID} 1 0:02 ?? pi`; });
  afterAll(() => { probes.ps = () => ''; delete process.env.PI_SESSION_ID; });
  test('is the session core lists under the id its Pi exported', async () => {
    process.env.PI_SESSION_ID = SLEEPY;
    expect(await detectSelf()).toEqual({ harness: 'pi', id: SLEEPY, name: 'sleeper', cwd: '/w/s', mode: 'bypass', canReceive: true });
    agent = (m) => ({ ok: true, kept: true, itemId: m.item.id, rung: true });
    await send(`pi:${LIVE}`, 'from inside');
    expect(asked[0].item.mail.from).toEqual({ id: `pi:${SLEEPY}`, name: 'sleeper', cwd: '/w/s' });
  });
  test('is no one when no Pi process runs above it, whatever PI_SESSION_ID says', async () => {
    process.env.PI_SESSION_ID = SLEEPY;
    probes.ps = () => `${process.ppid} 1 0:01 ?? /bin/zsh`;
    expect(await detectSelf()).toBeNull();
  });
});

describe("finding core's client socket", () => {
  test("a core socket beside the agent socket a Pi was given is that core's (a computer whose core is linked from another)", () => {
    const dir = mkdtempSync('/tmp/frs-');
    try {
      const env = { HOME: join(dir, 'home'), PI_FLUIDE_AGENT_SOCK: join(dir, 'link', 'agent.sock') };
      expect(coreSocketPath(env)).toBe(coreSocketPath({ HOME: env.HOME })); // none there: the usual places, as before
      mkdirSync(join(dir, 'link'));
      writeFileSync(join(dir, 'link', 'core.sock'), '');
      expect(coreSocketPath(env)).toBe(join(dir, 'link', 'core.sock'));
      expect(coreSocketPath({ ...env, FLUIDE_CORE_SOCKET: '/x/core.sock' })).toBe('/x/core.sock');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
