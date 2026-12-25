import path from 'node:path';
import { describeRepoSessionScript } from './test-support/repo-session-examples.js';

// Every case of the repo-session example script, against the core's copy (the cases live in the test support, so a
// distribution that ships its own copy runs the same smoke cases against it).
describeRepoSessionScript({
  script: path.join(process.cwd(), 'skills/chora/references/repo-session-examples/scripts/repo-session.sh'),
  sessionPrefix: 'chora',
  instruction: { readBrief: 'Please read and carry out', whenFinished: 'When finished', end: ', and make the last line <!-- done -->.' }
});
