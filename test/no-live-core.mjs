// Preloaded before every test file (bunfig.toml): fluide core's two sockets point into an empty temporary folder, so
// friends never lists or messages the sessions of the core this machine really runs. A test that wants a core sets
// these to a fake one of its own (test/fluide-core.test.mjs).
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';

const none = mkdtempSync('/tmp/fr-nocore-');
process.env.FLUIDE_CORE_SOCKET = join(none, 'core.sock');
process.env.PI_FLUIDE_AGENT_SOCK = join(none, 'agent.sock');
