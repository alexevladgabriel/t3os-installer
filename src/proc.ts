// Runs commands. capture() for quick facts, stream() for the long t3os scripts (one
// callback per line, also for curl's \r redraws), interactive() when the user must type
// into the script itself (sudo password, a browser code).

import { splitLines } from "./parse";

export interface RunOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  stdin?: string;
}

function environment(extra?: Record<string, string | undefined>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries({ ...process.env, ...extra })) if (value !== undefined) env[key] = value;
  return env;
}

/** Runs a command and returns its output. Never throws for a failed command. */
export async function capture(cmd: string[], options: RunOptions = {}): Promise<{ code: number; out: string; err: string }> {
  try {
    const proc = Bun.spawn(cmd, {
      cwd: options.cwd,
      env: environment(options.env),
      stdin: options.stdin === undefined ? "ignore" : new Blob([options.stdin]),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, out: out.trim(), err: err.trim() };
  } catch (error) {
    return { code: 127, out: "", err: (error as Error).message };
  }
}

export async function which(name: string): Promise<string | undefined> {
  return Bun.which(name) ?? undefined;
}

/** Runs a command and calls onLine for each line of stdout and stderr, as it comes. */
export async function stream(
  cmd: string[],
  onLine: (line: string, from: "out" | "err") => void,
  options: RunOptions = {},
): Promise<number> {
  const proc = Bun.spawn(cmd, {
    cwd: options.cwd,
    env: environment(options.env),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const pump = async (readable: ReadableStream<Uint8Array>, from: "out" | "err") => {
    const decoder = new TextDecoder();
    let rest = "";
    for await (const chunk of readable) {
      const split = splitLines(rest + decoder.decode(chunk, { stream: true }));
      rest = split.rest;
      for (const line of split.lines) onLine(line, from);
    }
    if (rest.trim()) onLine(rest, from);
  };
  await Promise.all([pump(proc.stdout, "out"), pump(proc.stderr, "err")]);
  return proc.exited;
}

/** Runs a command on the user's terminal: they see its output and can type into it. */
export async function interactive(cmd: string[], options: RunOptions = {}): Promise<number> {
  const proc = Bun.spawn(cmd, { cwd: options.cwd, env: environment(options.env), stdin: "inherit", stdout: "inherit", stderr: "inherit" });
  return proc.exited;
}
