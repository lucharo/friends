// Preloaded before every test file (bunfig.toml): fluide core's two sockets point into a folder that does not exist,
// so friends never lists or messages the sessions of the core this machine really runs, and nothing is left behind.
// A test that wants a core sets these to a fake one of its own (test/fluide-core.test.mjs).
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const none = join(tmpdir(), `friends-no-core-${randomUUID()}`);
process.env.FLUIDE_CORE_SOCKET = join(none, 'core.sock');
process.env.PI_FLUIDE_AGENT_SOCK = join(none, 'agent.sock');
// nor does a suite run over ssh read as a sender over ssh (test/over-ssh.test.mjs sets it where it is the case under test)
delete process.env.SSH_CONNECTION;
