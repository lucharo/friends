// fluide core's two sockets, spoken directly: friends has no fluide dependency, so the paths and frames below are copied
// from thenewcomputer/fluide (specification 5.2, read 2026-12-12), not imported.
//
// - The client socket lists sessions: `sessions.list` answers every session the app's sidebar shows, asleep ones
//   (session-sleep's `asleep` field) and those on other machines (`<id>@<ssh alias>`) included. It is JSON lines
//   (specification/tools/frames.mjs): the client sends `hello`, core answers `welcome` (or `refuse`), then `req`/`res`
//   (docs/architecture/client-contract.md, sections 1 and 2; specification/client-protocol.json). Since specification 5.0
//   it is the only list a newer Pi is on: it writes no registry entry (fluide#731).
// - The agent socket takes the message: `{type: "session", action: "send", sessionId, item}`, one JSON line, one reply
//   carrying the same `id` (core/agent-commands.mjs, shared/agent-socket.mjs `ask`). An item of kind "mail" is written
//   whole as <xsm dir>/inbox/<id>/<at>-<item id>.json, the file friends wrote itself before, then core rings the
//   session, or starts it first when `wake: true` and it is asleep; the same item id again is that mail, never a second
//   one (core/session-send.mjs putMail). A client socket's `session.send` would record the message as the person's own
//   prompt (`from: {kind: "person"}`, core.md K-217) and refuses mail, so friends does not send there.
import { existsSync } from 'node:fs';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, resolve as resolvePath } from 'node:path';

// the client protocol's major friends speaks (specification/client-protocol.json `contract`)
export const CONTRACT = 4;

const home = (env) => env.HOME || homedir();
// core's folder before its state moved to ~/.fluide: $PI_FLUIDE_DIR, else ~/.pi/fluide (shared/fluide-dir.mjs oldDir)
const oldDir = (env) => (env.PI_FLUIDE_DIR ? resolvePath(env.PI_FLUIDE_DIR) : join(home(env), '.pi', 'fluide'));
// ~/.fluide ($FLUIDE_DIR); none when only $PI_FLUIDE_DIR is set, a folder of the old layout (shared/fluide-dir.mjs fluideHome)
const fluideHome = (env) => (env.FLUIDE_DIR ? resolvePath(env.FLUIDE_DIR) : env.PI_FLUIDE_DIR ? null : join(home(env), '.fluide'));
// the moved place first, then the old one, which core links to the moved one; the first that exists, else the first
const firstThere = (paths) => paths.find((p) => existsSync(p)) ?? paths[0];

/** core's client socket: $FLUIDE_CORE_SOCKET, else a core.sock beside the agent socket this Pi was given (on a computer
 * whose core is linked from another, both sit in the link's folder), else ~/.fluide/run/core/core.sock, else
 * ~/.pi/fluide/core/core.sock (shared/core-start.mjs coreSocketPath, defaultCoreSocket) */
export function coreSocketPath(env = process.env) {
  if (env.FLUIDE_CORE_SOCKET) return resolvePath(env.FLUIDE_CORE_SOCKET);
  const agent = env.PI_FLUIDE_AGENT_SOCK || env.PI_FLUIDE_BROWSER_SOCK;
  const beside = agent ? join(dirname(String(agent)), 'core.sock') : null;
  if (beside && existsSync(beside)) return beside;
  const h = fluideHome(env);
  return firstThere([...(h ? [join(h, 'run', 'core', 'core.sock')] : []), join(oldDir(env), 'core', 'core.sock')]);
}

/** core's agent socket: $PI_FLUIDE_AGENT_SOCK (or the older $PI_FLUIDE_BROWSER_SOCK), else ~/.fluide/run/core/agent.sock,
 * else ~/.pi/fluide/agent.sock (shared/agent-socket.mjs agentSocketPath) */
export function agentSocketPath(env = process.env) {
  const set = env.PI_FLUIDE_AGENT_SOCK || env.PI_FLUIDE_BROWSER_SOCK;
  if (set) return String(set);
  const h = fluideHome(env);
  return firstThere([...(h ? [join(h, 'run', 'core', 'agent.sock')] : []), join(oldDir(env), 'agent.sock')]);
}

// nothing listening: no core (shared/agent-socket.mjs sendOne)
const NO_CORE = new Set(['ENOENT', 'ECONNREFUSED', 'ENOTSOCK']);

// One connection that writes `first`, hands each JSON line it reads to onLine(value, send, finish) and resolves with what
// finish() is given; { absent: true } when nothing listens, { failed: true, error } when the call does not finish.
function converse(path, first, onLine, { timeoutMs, what, connect = createConnection }) {
  return new Promise((done) => {
    if (!existsSync(path)) return done({ absent: true });
    let buf = '';
    let over = false;
    const s = connect(path);
    const finish = (v) => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      s.destroy();
      done(v);
    };
    const timer = setTimeout(() => finish({ failed: true, error: `fluide core did not answer ${what} within ${Math.round(timeoutMs / 1000)} s` }), timeoutMs);
    const send = (frame) => { if (!over) s.write(`${JSON.stringify(frame)}\n`); };
    s.setEncoding('utf8');
    s.on('connect', () => send(first));
    s.on('data', (d) => {
      buf += d;
      for (let nl; !over && (nl = buf.indexOf('\n')) >= 0;) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        let v;
        try { v = JSON.parse(line); } catch { continue; }
        onLine(v, send, finish);
      }
    });
    s.on('error', (e) => finish(NO_CORE.has(e?.code) ? { absent: true } : { failed: true, error: `${e?.code ?? 'error'}: ${e?.message ?? e}` }));
    s.on('close', () => finish({ failed: true, error: `fluide core closed the connection before it answered ${what}` }));
  });
}

/**
 * One request on core's client socket: hello, welcome, the request, its answer.
 * → { ok: true, result } | { ok: false, error } (core's error sentence) | { absent: true } | { failed: true, error }.
 * A core that refuses friends' contract and names its own is asked once more in that one: friends uses only requests
 * every contract so far has kept (sessions.list since contract 1).
 */
export async function coreRequest(name, params = {}, { env = process.env, path = coreSocketPath(env), timeoutMs = 5000, version = '0', contract = CONTRACT } = {}) {
  const hello = { t: 'hello', contract, client: { name: 'friends', version } };
  const r = await converse(path, hello, (f, send, finish) => {
    if (f?.t === 'welcome') return send({ t: 'req', id: 'friends-1', name, params });
    if (f?.t === 'refuse') return finish({ refused: true, error: String(f.error ?? 'refused'), contract: f.contract });
    if (f?.t === 'res' && f.id === 'friends-1') {
      return finish(f.ok === true ? { ok: true, result: f.result } : { ok: false, error: typeof f.error === 'string' && f.error ? f.error : `fluide core could not answer ${name}` });
    }
  }, { timeoutMs, what: name });
  if (r.refused && Number.isInteger(r.contract) && r.contract !== contract) return coreRequest(name, params, { env, path, timeoutMs, version, contract: r.contract });
  if (r.refused) return { failed: true, error: `fluide core refused friends: ${r.error}` };
  return r;
}

/**
 * One command on core's agent socket (shared/agent-socket.mjs ask): `{ id, type, caller: "script", ...command }`.
 * → core's reply | { absent: true } | { failed: true, error }
 */
let asks = 0;
export function agentAsk(type, command = {}, { env = process.env, path = agentSocketPath(env), timeoutMs = 15_000 } = {}) {
  const id = `friends-${process.pid}-${Date.now().toString(36)}-${++asks}`;
  return converse(path, { ...command, id, type, caller: 'script' }, (m, _send, finish) => { if (m?.id === id) finish(m); }, { timeoutMs, what: `"${type}"` });
}
