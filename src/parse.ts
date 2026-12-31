// Turns the output of the t3os scripts into facts. The scripts stay the source of truth;
// this file only reads what they print. Each parser takes one line and never throws.

/** Splits a chunk of output on newlines and carriage returns (curl and dd redraw with \r). */
export function splitLines(buffer: string): { lines: string[]; rest: string } {
  const parts = buffer.split(/\r\n|\r|\n/);
  const rest = parts.pop() ?? "";
  return { lines: parts.filter((line) => line.trim() !== ""), rest };
}

/** curl's progress meter: "  34 2783M   34  946M    0     0  65.9M      0  0:00:42 ...". */
export function parseCurlMeter(line: string): { percent: number; total: string; received: string } | undefined {
  const match = /^\s*(\d{1,3})\s+([\d.]+[kMGT]?)\s+(\d{1,3})\s+([\d.]+[kMGT]?)\s+\d/.exec(line);
  if (!match) return undefined;
  const percent = Number(match[1]);
  return percent <= 100 ? { percent, total: match[2]!, received: match[4]! } : undefined;
}

/** "build: downloading ubuntu-26.04-live-server-amd64.iso (about 3 GB)" -> what it downloads. */
export function parseDownloadName(line: string): string | undefined {
  return /^build: downloading (.+?)(?: \(about [^)]*\))?$/.exec(line.trim())?.[1];
}

/** The last line of build.sh: "built <iso>: t3os <release> (build <id>)". */
export function parseBuilt(line: string): { iso: string; release: string; buildId: string } | undefined {
  const match = /^built (.+?): t3os (.+) \(build ([^)]+)\)$/.exec(line.trim());
  return match ? { iso: match[1]!, release: match[2]!, buildId: match[3]! } : undefined;
}

export type FlashState =
  | { state: "started" | "waiting"; message: string }
  | { state: "writing" | "checking"; percent: number; message: string }
  | { state: "done"; message: string }
  | { state: "failed"; message: string };

/** stick/.cache/flash.status: "writing: 34% of 4.1 GB", "wrote and verified ...", "failed: ...". */
export function parseFlashStatus(text: string): FlashState | undefined {
  const line = text.trim().split("\n").pop()?.trim() ?? "";
  if (!line) return undefined;
  const progress = /^(writing|checking): (\d{1,3})%/.exec(line);
  if (progress) return { state: progress[1] as "writing" | "checking", percent: Number(progress[2]), message: line };
  if (line.startsWith("wrote and verified")) return { state: "done", message: line };
  if (line.startsWith("failed:")) return { state: "failed", message: line.slice(7).trim() };
  if (line.startsWith("started")) return { state: "started", message: line };
  if (line === "waiting") return { state: "waiting", message: "waiting for the terminal" };
  return { state: "started", message: line };
}

export type WaitLine =
  | { kind: "step"; minutes: number; text: string }
  | { kind: "incomplete"; minutes: number; text: string }
  | { kind: "ready"; address: string };

/** stick/wait.sh prints "  3 min  <what happens>" and ends with "ready: <address>". */
export function parseWaitLine(line: string): WaitLine | undefined {
  const ready = /^ready: (\S+)/.exec(line.trim());
  if (ready) return { kind: "ready", address: ready[1]! };
  const step = /^\s*(\d+) min {2}(.*)$/.exec(line);
  if (!step) return undefined;
  const text = step[2]!.trim();
  const minutes = Number(step[1]);
  return text.startsWith("incomplete: ")
    ? { kind: "incomplete", minutes, text: text.slice(12) }
    : { kind: "step", minutes, text };
}

/**
 * The words that stick/flash.sh compares before it erases a drive: on macOS the media name
 * and the size from `diskutil info`, such as "USB Flash Disk 16.0 GB".
 */
export function driveLabel(diskutilInfo: string): string {
  const fields: string[] = [];
  for (const line of diskutilInfo.split("\n")) {
    const match = /^\s*(Device \/ Media Name|Disk Size):\s*([^(]*)/.exec(line);
    if (match) fields.push(match[2]!);
  }
  return fields.join(" ").split(/\s+/).filter(Boolean).join(" ");
}
