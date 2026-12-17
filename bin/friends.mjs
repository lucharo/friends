#!/usr/bin/env bun
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { answerOverSsh, claudeSessions, codexSessions, detectSelf, foldPiHosted, home, piInventory, remoteClaudeSessions, remoteHost, remoteCodexSessions, resolve, send } from '../lib/friends.mjs';

const USAGE = `friends: message Claude Code, Codex and Pi sessions on this machine

  friends ls [--json] [--remote]     live sessions (--remote adds Claude and Codex sessions on the ssh host)
  friends send <target> [--check] [--reply-to <target>] [--no-reply] [--from-mode prompting|bypass] [--local] < message
  friends whoami [--json]            the session this command runs in, i.e. your reply route
  friends resolve <target> [--local] the one live session a target names, as JSON (or why not)

Targets: claude:<name|uuid>, codex:<thread uuid|name>, pi:<name|id> (pi:<id>@<host> for one on another machine).
A claude: or codex: target not found here is looked up on the other computer: the ssh host FRIENDS_REMOTE_HOST
names, else the first line of ~/.config/friends/remote-host. friends ls says which one it uses.
Claude there gets no reply route; Codex gets one when friends there can reach this session.
Run friends where your session runs, not through ssh: it finds the sender from its parent processes.
"written"/"queued" is submission, not delivery.
Pass --reply-to <your friends whoami> when you need an answer; without a route send warns "No reply route".
--check resolves the target and reports permission uncertainty without reading stdin or sending.
Claude sends warn before writing: its live inbound policy is unavailable through this transport.`;

// a cut name ends in … and will not resolve; the id always does
const cut = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

function table(rows, me) {
  if (!rows.length) return 'No live sessions.';
  const cells = rows.map((r) => [
    r.harness + (r.host !== 'local' ? `@${r.host.split(/[.-]/)[0]}` : ''),
    cut(r.name ?? '(unnamed)', 48),
    r.id,
    home(r.cwd ?? ''),
    (r.canReceive ? 'yes' : r.registered === false ? 'no*' : 'no') + (r.status === 'asleep' ? ', asleep' : '') + (me && me.harness === r.harness && me.id === r.id ? ' (you)' : ''),
  ]);
  const head = ['HARNESS', 'NAME', 'ID', 'CWD', 'RECEIVE'];
  let note = cells.some((c) => c[1].endsWith('…')) ? '\nNames ending in … are cut; target those sessions by id.' : '';
  if (rows.some((r) => r.status === 'asleep')) note += '\nasleep: a Pi session fluide put to sleep; a message wakes it.';
  if (rows.some((r) => r.registered === false && !r.canReceive)) note += '\nno*: a live Claude session Claude Code wrote no session record for, so it has no inbox; found from its process and transcript.';
  const width = head.map((h, i) => Math.max(h.length, ...cells.map((c) => c[i].length)));
  return [head, ...cells].map((c) => c.map((v, i) => (i === c.length - 1 ? v : v.padEnd(width[i]))).join('  ')).join('\n') + note;
}

async function main(argv) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') return console.log(USAGE);
  if (cmd === 'ls') {
    const { values } = parseArgs({ args: rest, options: { json: { type: 'boolean' }, remote: { type: 'boolean' } } });
    const rows = [];
    const errors = [];
    for (const [name, list] of [['claude', claudeSessions], ['codex', codexSessions]]) {
      try { rows.push(...list()); } catch (error) { errors.push(`${name}: ${error.message}`); }
    }
    // Pi rows still come back from the registry when fluide core's list fails
    try {
      const pi = await piInventory();
      rows.push(...pi.rows);
      if (pi.error) errors.push(`pi: ${pi.error}`);
    } catch (error) { errors.push(`pi: ${error.message}`); }
    // a Claude session a Pi session hosts is listed as that Pi session, the address that reaches it
    try { rows.splice(0, rows.length, ...foldPiHosted(rows)); } catch (error) { errors.push(`pi hosts: ${error.message}`); }
    if (values.remote) {
      for (const list of [remoteClaudeSessions, remoteCodexSessions]) {
        try { rows.push(...list()); } catch (e) { errors.push(`remote: ${e.message}`); }
      }
    }
    const other = remoteHost();
    if (values.json) console.log(JSON.stringify(values.remote || errors.length ? { sessions: rows, errors, ...(values.remote && { remote: other }) } : rows, null, 2));
    else {
      let me;
      try { me = await detectSelf(); } catch (error) { errors.push(`sender: ${error.message}`); }
      console.log(table(rows, me));
      if (other.host) console.log(`Other computer: ${other.host}, from ${other.from}${values.remote ? '.' : '; `friends ls --remote` lists its sessions.'}`);
    }
    for (const error of errors) console.error(`Inventory incomplete: ${error}`);
    if (errors.length) process.exitCode = 1;
    return;
  }
  if (cmd === 'whoami') {
    const { values } = parseArgs({ args: rest, options: { json: { type: 'boolean' } } });
    const me = await detectSelf();
    if (values.json) return console.log(JSON.stringify(me));
    if (!me) { console.log('Not inside a Claude Code, Codex or Pi session that friends can identify.'); process.exitCode = 1; return; }
    return console.log(`${me.harness}:${me.id}  ${me.name ?? '(unnamed)'}  ${home(me.cwd ?? '')}`);
  }
  if (cmd === 'resolve') {
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { local: { type: 'boolean' } } });
    if (positionals.length !== 1) throw new Error('Give exactly one target: friends resolve <target>');
    return console.log(JSON.stringify(await resolve(positionals[0], { remote: !values.local })));
  }
  if (cmd === 'send') {
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: {
      'reply-to': { type: 'string' }, 'no-reply': { type: 'boolean' }, 'from-mode': { type: 'string' }, local: { type: 'boolean' }, check: { type: 'boolean' },
    } });
    if (positionals.length !== 1) throw new Error('Give exactly one target: friends send <target> < message');
    const result = await send(positionals[0], values.check ? undefined : readFileSync(0, 'utf8'), {
      replyTo: values['reply-to'], noReply: values['no-reply'], mode: values['from-mode'], remote: !values.local, check: values.check,
    });
    return console.log(JSON.stringify(result));
  }
  // not in the usage: friends on another computer runs this here (remoteFriends in lib/friends.mjs)
  if (cmd === 'over-ssh') {
    let answer;
    try { answer = { ok: await answerOverSsh(JSON.parse(readFileSync(0, 'utf8'))) }; } catch (error) { answer = { error: error.message }; }
    return console.log(JSON.stringify(answer));
  }
  throw new Error(`Unknown command ${cmd}\n\n${USAGE}`);
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
