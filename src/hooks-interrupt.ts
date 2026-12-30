// The signals that end a command while it is at work on a synchronous Hook. The Hook has a process group of its own, so
// a command that just died would leave it running, and its records unfinished. Only that work is watched. Anywhere else a
// signal ends the command at once: a handler would have to wait for the synchronous Git commands, which would make them
// impossible to interrupt.
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
export type InterruptSignal = typeof SIGNALS[number];

// One interruption can arrive twice: `timeout` signals the command and then its whole process group, and a package
// manager passes on the Ctrl-C that the terminal has already sent to every process. A repeat within this time is taken
// for the same interruption. A person who presses Ctrl-C again is slower.
const SAME_INTERRUPTION_MS = 100;

let received: InterruptSignal | undefined;
let watches = 0;
let repeats: NodeJS.Timeout | undefined;
const reactions = new Set<(signal: InterruptSignal) => void>();

function stopListening(): void {
  clearTimeout(repeats);
  for (const signal of SIGNALS) process.off(signal, interrupt);
}

// Only the first signal is taken. After its repeats a signal has its default effect again, and ends the command at once.
function interrupt(signal: NodeJS.Signals): void {
  if (received) return;
  received = signal as InterruptSignal;
  repeats = setTimeout(stopListening, SAME_INTERRUPTION_MS);
  for (const react of reactions) react(received);
}

/** The signal that interrupted this command; it starts no further Hook and ends itself with it (see `endInterrupted`). */
export function interruptedBy(): InterruptSignal | undefined { return received; }

/** Watches for the signals until the returned function is called. Watches can be nested. */
export function watchInterrupts(): () => Promise<void> {
  if (watches++ === 0 && !received) for (const signal of SIGNALS) process.on(signal, interrupt);
  return async () => {
    // A signal that has arrived is only seen when the event loop polls. The second of two immediates comes after a
    // whole poll, so a signal from before this point is not lost with the listeners.
    for (let turn = 0; turn < 2; turn++) await new Promise((resolve) => setImmediate(resolve));
    // After a signal, the time for its repeats decides.
    if (--watches === 0 && !received) stopListening();
  };
}

/** Calls `react` when a signal is taken, until the returned function is called. */
export function onInterrupt(react: (signal: InterruptSignal) => void): () => void {
  reactions.add(react);
  return () => { reactions.delete(react); };
}

/**
 * Ends an interrupted process with the signal it took, so that its caller sees what it would have seen without the
 * watch. Called last, once everything is recorded and printed; it does nothing when no signal was taken.
 */
export async function endInterrupted(): Promise<void> {
  const signal = received;
  if (!signal) return;
  for (const stream of [process.stdout, process.stderr]) {
    // Nobody may be left to read it, such as after a SIGHUP: that must not replace the signal with an error.
    stream.once('error', () => undefined);
    await new Promise<void>((resolve) => { stream.write('', () => resolve()); });
  }
  stopListening();
  received = undefined;
  process.kill(process.pid, signal);
}
