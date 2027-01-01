import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInbox, EVENT, post, serve, sign } from '../skills/wake-dot/server.mjs';

const secretOf = (byte) => `whsec_${Buffer.alloc(32, byte).toString('base64')}`;
const secret = secretOf(7), HOUR = 3600_000;
const url = 'https://connectors.api.openai.com/callback/made-up-path';
const script = new URL('../skills/wake-dot/server.mjs', import.meta.url).pathname;
const cleanups = [];
afterEach(async () => { for (const f of cleanups.splice(0).reverse()) await f(); });

// a stand-in for ChatGPT's callback: records each request, and echoes the challenge unless `answer` says otherwise
function setup(answer) {
  const dir = mkdtempSync(join(tmpdir(), 'friends-dot-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const sent = [], clock = { now: Date.parse('2027-01-01T12:00:00Z') };
  const send = async (to, headers, body) => {
    const payload = JSON.parse(body);
    sent.push({ to, headers, body, payload });
    return (payload.type !== 'verification' && answer?.(sent.length)) || { status: 200, text: JSON.stringify({ challenge: payload.challenge }) };
  };
  const open = () => createInbox({ dir, send, now: () => clock.now, sleep: async () => {} });
  return { dir, sent, clock, open, inbox: open() };
}
const call = async (inbox, method, params) => inbox.rpc({ jsonrpc: '2.0', id: 1, method, params });
const subscription = (over = {}) => ({ name: EVENT.name, arguments: {}, delivery: { mode: 'webhook', url, secret }, cursor: null, ...over });
const tool = async (inbox, name, args = {}) => (await call(inbox, 'tools/call', { name, arguments: args })).result;
const signedWith = (s, { headers, body }) => headers['webhook-signature'].split(' ').includes(sign(s, headers['webhook-id'], headers['webhook-timestamp'], body));

test("signs as the Standard Webhooks specification's own example", () => {
  expect(sign('whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw', 'msg_p5jXN8AQM9LWM0D4loKWxJek', 1614265330, '{"test": 2432232314}')).toBe('v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=');
});

test('a notice reaches a subscribed chat as an ID only, survives a restart, and is unread until read', async () => {
  const { inbox, open, sent, dir } = setup();
  const { result } = await call(inbox, 'events/subscribe', subscription());
  expect(result).toEqual({ id: expect.stringMatching(/^sub_/), refreshBefore: '2027-01-02T12:00:00.000Z', cursor: null, truncated: false });

  const later = open();
  const { noticeId, events } = await later.add({ text: 'the build passed', from: 'codex' });
  expect(events).toEqual([{ id: result.id, status: 200, accepted: true }]);
  expect(sent.map((s) => s.to)).toEqual([url, url]);
  expect(sent[1].payload).toEqual({ eventId: sent[1].headers['webhook-id'], name: 'notice.created', timestamp: '2027-01-01T12:00:00.000Z', data: { notice_id: noticeId }, cursor: null });
  expect(sent[1].headers['x-mcp-subscription-id']).toBe(result.id);
  expect(sent.every((s) => signedWith(secret, s))).toBe(true);

  const unread = async () => JSON.parse((await tool(later, 'list_unread_notices')).content[0].text);
  expect(await unread()).toEqual([{ notice_id: noticeId, created_at: '2027-01-01T12:00:00.000Z' }]);
  expect(JSON.parse((await tool(later, 'read_notice', { notice_id: noticeId })).content[0].text)).toEqual({ from: 'codex', created_at: '2027-01-01T12:00:00.000Z', text: 'the build passed' });
  expect(await unread()).toEqual([]);
  expect(open().status()).toEqual({
    subscriptions: [{ id: result.id, expires: '2027-01-02T12:00:00.000Z' }], unread: 0,
    notices: [{ id: noticeId, from: 'codex', at: '2027-01-01T12:00:00.000Z', readAt: '2027-01-01T12:00:00.000Z' }],
  });

  const log = readFileSync(join(dir, 'log.jsonl'), 'utf8');
  expect(log).toContain('"subscribed"');
  for (const hidden of ['whsec_', 'made-up-path', 'the build passed']) expect(log).not.toContain(hidden);
  expect([dir, join(dir, 'state.json'), join(dir, 'log.jsonl')].map((f) => statSync(f).mode & 0o777)).toEqual([0o700, 0o600, 0o600]);
});

test('an unknown notice ID is an error, names from Object.prototype included', async () => {
  const { inbox } = setup();
  for (const id of ['notice_missing', 'constructor', undefined]) expect(await tool(inbox, 'read_notice', { notice_id: id })).toEqual({ content: [{ type: 'text', text: 'No such notice.' }], isError: true });
});

test('renewing keeps one subscription and needs no second check; an expired one gets nothing until it is renewed', async () => {
  const { inbox, sent, clock } = setup();
  const first = (await call(inbox, 'events/subscribe', subscription())).result;
  clock.now += 20 * HOUR;
  const second = (await call(inbox, 'events/subscribe', subscription())).result;
  expect([second.id, second.refreshBefore, sent.length]).toEqual([first.id, '2027-01-03T08:00:00.000Z', 1]);
  clock.now += 23 * HOUR;
  expect((await inbox.add({ text: 'still on' })).events.length).toBe(1);
  clock.now += 2 * HOUR;
  expect((await inbox.add({ text: 'too late' })).events).toEqual([]);
  expect(inbox.status().unread).toBe(2);
});

test('a requested lifetime is kept between a minute and a day', async () => {
  const { inbox } = setup();
  const until = async (ttlMs) => (await call(inbox, 'events/subscribe', subscription({ ttlMs }))).result.refreshBefore;
  expect([await until(HOUR), await until(1), await until(90 * HOUR), await until(null)]).toEqual(['2027-01-01T13:00:00.000Z', '2027-01-01T12:01:00.000Z', '2027-01-02T12:00:00.000Z', '2027-01-02T12:00:00.000Z']);
});

test('a new secret is checked, and events are signed with both for ten minutes', async () => {
  const { inbox, sent, clock } = setup();
  const next = secretOf(9);
  await call(inbox, 'events/subscribe', subscription());
  await call(inbox, 'events/subscribe', subscription({ delivery: { mode: 'webhook', url, secret: next } }));
  expect(sent.map((s) => s.payload.type)).toEqual(['verification', 'verification']);
  await inbox.add({ text: 'during' });
  clock.now += 11 * 60_000;
  await inbox.add({ text: 'after' });
  expect(sent.slice(2).map((s) => [signedWith(secret, s), signedWith(next, s)])).toEqual([[true, true], [false, true]]);
});

test('a callback that fails the check is not stored', async () => {
  const { inbox, dir } = setup();
  for (const [answer, reason] of [
    [async () => ({ status: 200, text: JSON.stringify({ challenge: 'x'.repeat(43) }) }), 'challenge_failed'],
    [async (_u, _h, body) => ({ status: 500, text: body }), 'challenge_failed'],
    [async () => { throw new DOMException('timed out', 'TimeoutError'); }, 'timeout'],
  ]) {
    const bad = createInbox({ dir, send: answer });
    expect((await call(bad, 'events/subscribe', subscription())).error).toEqual({ code: -32015, message: 'CallbackEndpointError', data: { reason } });
  }
  expect((await inbox.add({ text: 'x' })).events).toEqual([]);
});

test('a bad subscription is refused before anything is sent', async () => {
  const { inbox, sent } = setup();
  const code = async (over) => (await call(inbox, 'events/subscribe', subscription(over))).error.code;
  for (const bad of ['http://chatgpt.com/x', 'https://chatgpt.com.example.com/x', 'https://127.0.0.1/x', 'https://chatgpt.com:8443/x', 'https://me@chatgpt.com/x', 'nonsense']) expect(await code({ delivery: { mode: 'webhook', url: bad, secret } })).toBe(-32015);
  for (const over of [{ name: 'other' }, { arguments: { a: 1 } }, { delivery: { mode: 'poll', url, secret } }, { delivery: { mode: 'webhook', url, secret: 'whsec_c2hvcnQ=' } }, { delivery: undefined }]) expect(await code(over)).toBe(-32602);
  expect(sent).toEqual([]);
});

test('a callback that resolves to this computer is refused', async () => {
  await expect(post('https://localhost/x', {}, '{}')).rejects.toThrow('not public');
});

test('a server error is tried again with the same event ID, up to three times; 410 ends the subscription', async () => {
  let status = 503;
  const { inbox, sent } = setup(() => ({ status, text: '' }));
  const { id } = (await call(inbox, 'events/subscribe', subscription())).result;
  expect((await inbox.add({ text: 'x' })).events).toEqual([{ id, status: 503, accepted: false }]);
  const tries = sent.slice(1).map((s) => s.headers['webhook-id']);
  expect([tries.length, new Set(tries).size]).toEqual([3, 1]);
  status = 413;
  await inbox.add({ text: 'x' });
  expect(sent.length).toBe(5);
  status = 410;
  await inbox.add({ text: 'x' });
  expect((await inbox.add({ text: 'x' })).events).toEqual([]);
});

test('a late 410 does not end a subscription renewed meanwhile, and a stop ends the retries', async () => {
  const during = [];
  const { inbox, sent } = setup(() => during.shift()?.());
  await call(inbox, 'events/subscribe', subscription());
  // `during` runs while the event is being sent, before its answer comes back
  const meanwhile = (method, status) => during.push(() => { call(inbox, method, subscription()); return { status, text: '' }; });
  meanwhile('events/subscribe', 410);
  await inbox.add({ text: 'x' });
  expect((await inbox.add({ text: 'x' })).events.map((e) => e.status)).toEqual([200]);
  const before = sent.length;
  meanwhile('events/unsubscribe', 503);
  await inbox.add({ text: 'x' });
  expect(sent.length).toBe(before + 1);
});

test('unsubscribing stops events', async () => {
  const { inbox } = setup();
  await call(inbox, 'events/subscribe', subscription());
  expect((await call(inbox, 'events/unsubscribe', { name: EVENT.name, arguments: {}, delivery: { mode: 'webhook', url } })).result).toEqual({});
  expect((await inbox.add({ text: 'x' })).events).toEqual([]);
  const { id } = (await call(inbox, 'events/subscribe', subscription())).result;
  await call(inbox, 'events/unsubscribe', { id });
  expect(inbox.status().subscriptions).toEqual([]);
});

test('notices are dropped after 30 days', async () => {
  const { inbox, clock } = setup();
  await inbox.add({ text: 'old' });
  clock.now += 31 * 24 * HOUR;
  const { noticeId } = await inbox.add({ text: 'new' });
  expect(inbox.status().notices.map((n) => n.id)).toEqual([noticeId]);
});

test('over HTTP it advertises events, and refuses web pages and other host names', async () => {
  const { inbox } = setup();
  const server = serve({ inbox, port: 0 });
  cleanups.push(() => server.stop(true));
  const ask = (path, body, headers) => fetch(`http://127.0.0.1:${server.port}${path}`, { method: 'POST', headers, body });
  const rpc = async (method) => (await ask('/mcp', JSON.stringify({ jsonrpc: '2.0', id: 1, method }))).json();
  for (const method of ['initialize', 'server/discover']) expect((await rpc(method)).result.capabilities).toEqual({ tools: {}, events: {} });
  expect((await rpc('events/list')).result.events).toEqual([EVENT]);
  expect((await rpc('tools/list')).result.tools.map((t) => t.name)).toEqual(['read_notice', 'list_unread_notices']);
  expect((await rpc('constructor')).error.code).toBe(-32601);
  expect((await ask('/mcp', '{"jsonrpc":"2.0","method":"notifications/initialized"}')).status).toBe(202);
  expect((await ask('/mcp', 'not json')).status).toBe(400);
  expect((await ask('/notices', '{"text":" "}')).status).toBe(400);
  expect((await ask('/elsewhere', '{}')).status).toBe(404);
  for (const headers of [{ origin: 'https://example.com' }, { host: 'example.com' }]) expect((await ask('/notices', '{"text":"x"}', headers)).status).toBe(403);
  expect(inbox.status().notices).toEqual([]);
});

test('post says when no chat was told, and when the inbox is not running', async () => {
  const { inbox } = setup();
  const server = serve({ inbox, port: 0 });
  cleanups.push(() => server.stop(true));
  const run = async (port, ...args) => {
    const child = Bun.spawn([process.execPath, script, ...args], { env: { ...process.env, FRIENDS_DOT_PORT: String(port) }, stdin: new Blob(['hello']), stdout: 'pipe', stderr: 'pipe' });
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code: await child.exited, out, err };
  };
  const { port } = server;
  const sent = await run(port, 'post', '--from', 'a test');
  expect([sent.code, JSON.parse(sent.out).events, sent.err]).toEqual([0, [], expect.stringContaining('no chat was told')]);
  expect(inbox.status().notices[0].from).toBe('a test');
  server.stop(true);
  expect(await run(port, 'post')).toEqual({ code: 1, out: '', err: expect.stringContaining('Nothing was sent') });
  expect((await run(port, 'nonsense')).err).toContain('Usage');
});
