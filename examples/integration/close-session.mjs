// The Hook of the example: marks the session of the task as closed. A Hook gets everything it may know from the JSON
// file that BETTY_HOOK_CONTEXT names, and exits with 0 when it has done its work.
import fs from 'node:fs';
import path from 'node:path';

const { workspace } = JSON.parse(fs.readFileSync(process.env.BETTY_HOOK_CONTEXT, 'utf8'));
const ledger = path.join(workspace.taskRoot, 'context', 'demo-bot', 'session.json');
// The Hook runs for every task, also for those that this integration did not create.
if (fs.existsSync(ledger)) {
  fs.writeFileSync(ledger, JSON.stringify({ ...JSON.parse(fs.readFileSync(ledger, 'utf8')), state: 'closed' }));
}
