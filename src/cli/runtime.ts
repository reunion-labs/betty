import type { Readable } from 'node:stream';

export interface CliRuntime {
  stdout?: (value: string) => void;
  stderr?: (value: string) => void;
  stdin?: Readable;
  setExitCode?: (value: number) => void;
}

export function runtimeWithDefaults(runtime: CliRuntime): Required<CliRuntime> {
  return {
    stdout: runtime.stdout || ((value) => console.log(value)),
    stderr: runtime.stderr || ((value) => console.error(value)),
    stdin: runtime.stdin || process.stdin,
    setExitCode:
      runtime.setExitCode ||
      ((value) => {
        process.exitCode = value;
      })
  };
}
