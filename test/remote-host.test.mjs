import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The remote Claude lookup runs only when an ssh host is named: by FRIENDS_REMOTE_HOST, else by the first line of
// ~/.config/friends/remote-host. A stub ssh records every call, so the test sees whether the CLI tried to reach a
// host, never touching a real one.
const root = mkdtempSync(join(tmpdir(), 'friends-remote-'));
const cli = new URL('../bin/friends.mjs', import.meta.url).pathname;
const calls = join(root, 'ssh-calls');

beforeAll(() => {
  for (const dir of ['bin', 'claude/sessions', 'pi', 'codex']) mkdirSync(join(root, dir), { recursive: true });
  for (const name of ['ps', 'lsof']) writeFileSync(join(root, 'bin', name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  // answers like a host with no live Claude sessions
  writeFileSync(join(root, 'bin', 'ssh'), `#!/bin/sh\necho "$*" >> '${calls}'\ncat > /dev/null\necho '[]'\n`, { mode: 0o755 });
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const config = join(root, '.config', 'friends');
const hostFile = join(config, 'remote-host');
// writes ~/.config/friends/remote-host, or (null) leaves none; a folder in its place makes it unreadable
function remoteHostFile(text) {
  rmSync(config, { recursive: true, force: true });
  if (text === null) return;
  if (text === 'a folder') return mkdirSync(hostFile, { recursive: true });
  mkdirSync(config, { recursive: true });
  writeFileSync(hostFile, text);
}

async function run(args, extraEnv) {
  rmSync(calls, { force: true });
  const env = {
    HOME: root, PATH: `${join(root, 'bin')}:/usr/bin:/bin`,
    CLAUDE_CONFIG_DIR: join(root, 'claude'), CODEX_HOME: join(root, 'codex'), PI_XSM_DIR: join(root, 'pi'),
    // the preload's sockets that lead nowhere, so the child never lists the real fluide core's sessions
    FLUIDE_CORE_SOCKET: process.env.FLUIDE_CORE_SOCKET, PI_FLUIDE_AGENT_SOCK: process.env.PI_FLUIDE_AGENT_SOCK, ...extraEnv,
  };
  const child = Bun.spawn([process.execPath, cli, ...args], { env, stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout, stderr, code, sshCalls: existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [] };
}
async function resolveNobody(extraEnv) {
  const { stderr, code, sshCalls } = await run(['resolve', 'claude:nobody'], extraEnv);
  return { stderr, code, sshCalls };
}
const NOT_ASKED = { stderr: 'No live session matches claude:nobody. Run `friends ls` to see who is running.\n', code: 1, sshCalls: [] };
const askedHost = (host) => ({
  stderr: `No live session matches claude:nobody. Checked this Mac and ${host}. Run \`friends ls\` to see who is running.\n`,
  code: 1,
  sshCalls: [`-o BatchMode=yes -o ConnectTimeout=30 -o LogLevel=ERROR ${host} node --input-type=module -`],
});

describe('remote Claude lookup', () => {
  test('is off when FRIENDS_REMOTE_HOST is unset and there is no remote-host file: no ssh call', async () => {
    remoteHostFile(null);
    expect(await resolveNobody({})).toEqual(NOT_ASKED);
  });
  test('asks the named host when FRIENDS_REMOTE_HOST is set', async () => {
    remoteHostFile(null);
    expect(await resolveNobody({ FRIENDS_REMOTE_HOST: 'gpu-box' })).toEqual(askedHost('gpu-box'));
  });
  test('asks the first host line of ~/.config/friends/remote-host when the variable is unset', async () => {
    remoteHostFile('# the other computer\n\n  file-box  \nsecond-box\n');
    expect(await resolveNobody({})).toEqual(askedHost('file-box'));
  });
  test('FRIENDS_REMOTE_HOST wins over the file', async () => {
    remoteHostFile('file-box\n');
    expect(await resolveNobody({ FRIENDS_REMOTE_HOST: 'gpu-box' })).toEqual(askedHost('gpu-box'));
  });
  test('FRIENDS_REMOTE_HOST set empty turns the file off', async () => {
    remoteHostFile('file-box\n');
    expect(await resolveNobody({ FRIENDS_REMOTE_HOST: '' })).toEqual(NOT_ASKED);
  });
  test('a file of only comments and blank lines names no host', async () => {
    remoteHostFile('# file-box\n\n');
    expect(await resolveNobody({})).toEqual(NOT_ASKED);
  });
  test('an unreadable file says so once and names no host', async () => {
    remoteHostFile('a folder');
    expect(await resolveNobody({})).toEqual({
      ...NOT_ASKED,
      stderr: `Warning: cannot read ~/.config/friends/remote-host (EISDIR), so no other computer is set\n${NOT_ASKED.stderr}`,
    });
  });
});

describe('friends ls names the other computer and where it came from', () => {
  test('from the file', async () => {
    remoteHostFile('file-box\n');
    const { stdout, code } = await run(['ls'], {});
    expect([code, stdout.trim().split('\n').at(-1)]).toEqual([0, 'Other computer: file-box, from ~/.config/friends/remote-host; `friends ls --remote` lists its sessions.']);
  });
  test('from the variable, in the JSON of ls --remote too', async () => {
    remoteHostFile('file-box\n');
    const { stdout } = await run(['ls', '--json', '--remote'], { FRIENDS_REMOTE_HOST: 'gpu-box' });
    expect(JSON.parse(stdout).remote).toEqual({ host: 'gpu-box', from: 'FRIENDS_REMOTE_HOST' });
  });
  test('and says nothing when there is none', async () => {
    remoteHostFile(null);
    const { stdout, code } = await run(['ls'], {});
    expect([code, stdout]).toEqual([0, 'No live sessions.\n']);
  });
});
