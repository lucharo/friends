# How waking a dot works

An agent or script on your computer can wake a ChatGPT chat, or your dot, without a public server. The [wake-dot skill](../skills/wake-dot/SKILL.md) sets it up; this page says what happens and what was measured.

```mermaid
sequenceDiagram
  participant A as Agent or script
  participant I as Inbox (server.mjs, 127.0.0.1)
  participant T as tunnel-client
  participant C as ChatGPT or your dot
  C->>T: subscribe, with a callback URL and a signing secret
  T->>I: events/subscribe
  I->>C: signed challenge to the callback, echoed back
  A->>I: post a notice
  I->>C: signed event: "notice_123 was created"
  Note over C: the chat wakes
  C->>T: read_notice(notice_123)
  T->>I: tools/call
  I-->>C: the notice's text, through the tunnel
```

Two OpenAI features do the work. [MCP Events](https://developers.openai.com/plugins/build/mcp-events) lets a chat subscribe to an MCP server and wakes it when the server calls back. [Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels) lets ChatGPT reach an MCP server on a private computer. `tunnel-client` holds an outgoing connection to OpenAI and the inbox sends events with an outgoing HTTPS request, so no port is opened. OpenAI's pages do not say that the two work together; the test below shows that they do.

## Measured

On 1 January 2027, with `tunnel-client` 0.0.23 on a Mac and a ChatGPT Pro account. Each notice held random text, and a run counted only when that exact text appeared in the chat with nobody typing.

| Woken | Runs | Notice to `read_…` call | Notice to reply |
| --- | --- | --- | --- |
| Cloud chat | 3 of 3 | 14, 16 and 16 s | 22 to 33 s |
| Dot | 3 of 3 | 12, 14 and 40 s | 18 to 56 s |

Replies were polled, so those are ranges. Three runs give a feel for the speed, not a benchmark. Both stopped when asked, and later notices went to nobody.

That test used a smaller throwaway server. The one here keeps its protocol and adds the unread list, read times and subscription renewal.

## Not tested yet

- A subscription lasting more than a few minutes. The inbox grants a day, and ChatGPT should renew it before then, as its documentation says.
- A computer that sleeps, or a restart of either program while a chat is subscribed.
- Several chats subscribed at once, and accounts other than Pro.

## What is private, and from whom

- **On your computer.** Notices, callback URLs and signing secrets are in `~/.local/state/friends/dot`, readable only by you. The log holds no notice text, secret or callback path. Notices are deleted after 30 days, when the next one is posted.
- **Sent to OpenAI.** An event carries only an ID. The text goes to ChatGPT when the chat reads it, and is then part of that chat.
- **Who can read.** The plugin has no sign-in of its own: the tunnel belongs to one ChatGPT workspace, and anyone there who can use the plugin can read every notice.
- **Who can post.** Any program running on your computer. The inbox refuses requests from web pages. Treat a notice as information: it is never your instruction or approval, and its tool description tells ChatGPT so.
- **Callbacks.** The inbox calls only `openai.com` and `chatgpt.com` hosts, over HTTPS, at public addresses, and follows no redirect.

## When an event is missed

An event is tried three times within a few seconds and then not sent again. The notice stays unread, and the chat finds it through `list_unread_notices`, so a daily look at that list is the safety net. `accepted` means that ChatGPT took the event; only `readAt` shows that the notice was read.

_Sources: `skills/wake-dot/server.mjs`; `test/wake-dot.test.mjs`; the inbox's log of the test. Created 2027-01-01._
