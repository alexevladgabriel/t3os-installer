// Every step reports through these events. People see them as prompts, spinners and
// progress bars (ui.ts). Agents get one JSON object per line (--agent), so they can run a
// step in the background and tell their user what happens.

export type StepId = "detect" | "source" | "download" | "build" | "flash" | "serve" | "boot" | "finish" | "status";

export type Need =
  | "confirm" // the user has to say yes to something that cannot be undone
  | "secret" // a password or key that only the user has; never in chat or a command line
  | "physical" // hands on the PC or the USB drive
  | "terminal" // a command that must run in the user's own terminal app
  | "browser"; // a code to approve in a browser

export type Event =
  | { type: "step"; step: StepId; state: "start" | "done" | "fail" | "skip"; message: string }
  | { type: "progress"; step: StepId; percent: number; message?: string }
  | { type: "info"; step?: StepId; message: string }
  | { type: "warn"; step?: StepId; message: string }
  | { type: "log"; step: StepId; line: string }
  /** one PC of several: it appeared, or its step changed (monitor --count, serve) */
  | { type: "pc"; pc: string; address: string; state: "installing" | "ready" | "incomplete" | "lost" | "downloading" | "booted"; step: string; minutes: number }
  | { type: "need"; need: Need; message: string; command?: string; url?: string }
  | { type: "result"; command: string; ok: boolean; data?: unknown }
  | { type: "error"; code: string; message: string; hint?: string };

export interface Reporter {
  readonly agent: boolean;
  emit(event: Event): void;
}

/** One JSON object per line on stdout. Nothing else goes to stdout in agent mode. */
export class JsonReporter implements Reporter {
  readonly agent = true;
  constructor(private readonly write: (line: string) => void = (line) => process.stdout.write(line)) {}
  emit(event: Event): void {
    this.write(`${JSON.stringify({ time: new Date().toISOString(), ...event })}\n`);
  }
}

/** Collects events, for tests. */
export class MemoryReporter implements Reporter {
  readonly events: Event[] = [];
  constructor(readonly agent = true) {}
  emit(event: Event): void {
    this.events.push(event);
  }
}

/** A failure with a stable code, for the error event and the exit code. */
export class InstallerError extends Error {
  constructor(readonly code: string, message: string, readonly hint?: string) {
    super(message);
  }
}
