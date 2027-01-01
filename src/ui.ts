// What people see: the same events as agents get, drawn with clack. A download or a flash
// is a progress bar, a build is a spinner with a timer, and first boot is a checklist that
// grows one line per step.

import * as p from "@clack/prompts";
import pc from "picocolors";
import type { Event, Reporter, StepId } from "./events";

type Active =
  | { kind: "spinner"; ui: ReturnType<typeof p.spinner> }
  | { kind: "bar"; ui: ReturnType<typeof p.progress>; percent: number; item: string };

/** Steps whose progress messages are separate steps of their own, shown as a checklist. */
const CHECKLIST: StepId[] = ["boot", "finish"];

type PcEvent = Extract<Event, { type: "pc" }>;

/**
 * One row per PC. A PC changes its label on the way: its MAC while it boots from the network,
 * "t3os" in the first minutes, then its host name. Its address stays, so a row with the same
 * address is the same PC: its row takes the new label, in the same place.
 */
export function placePc(rows: Map<string, PcEvent>, event: PcEvent): Map<string, PcEvent> {
  const key = event.pc === "t3os" ? `@${event.address}` : event.pc;
  const same = (k: string, row: PcEvent) => k === key || (event.address !== "?" && row.address === event.address);
  const next: [string, PcEvent][] = [];
  let placed = false;
  for (const [k, row] of rows) {
    if (!same(k, row)) next.push([k, row]);
    else if (!placed) {
      next.push([key, event]);
      placed = true;
    }
  }
  if (!placed) next.push([key, event]);
  return new Map(next);
}

export class TuiReporter implements Reporter {
  readonly agent = false;
  private active?: Active;
  private step?: StepId;
  private message = "";
  private queued: (() => void)[] = [];
  /** the PCs of a fleet, drawn as a table that redraws in place */
  private pcs = new Map<string, PcEvent>();
  private drawn = 0;

  constructor(private readonly verbose = false) {}

  private startSpinner(message: string) {
    const ui = p.spinner({ indicator: "timer" });
    ui.start(message);
    this.active = { kind: "spinner", ui };
    this.message = message;
  }

  /** Ends the spinner or bar, then prints what waited for it. */
  private stop(message: string, ok = true) {
    const active = this.active;
    this.active = undefined;
    if (active) {
      if (ok) active.ui.stop(message);
      else active.ui.error(message);
    }
    for (const print of this.queued.splice(0)) print();
  }

  /** Prints something now, without breaking the spinner: pause it, print, go on. */
  private interrupt(print: () => void) {
    if (!this.active) return print();
    const message = this.message;
    const bar = this.active.kind === "bar" ? this.active : undefined;
    this.active.ui.clear();
    this.active = undefined;
    print();
    if (bar) {
      const ui = p.progress({ max: 100, style: "heavy" });
      ui.start(message);
      if (bar.percent > 0) ui.advance(bar.percent, message);
      this.active = { ...bar, ui };
    } else this.startSpinner(message);
  }

  private drawFleet() {
    const rows = [...this.pcs.values()];
    const done = rows.filter((pc) => pc.state === "ready" || pc.state === "incomplete").length;
    const missing = rows.filter((pc) => pc.state === "incomplete").length;
    const icon = { installing: pc.cyan("◒"), downloading: pc.cyan("↓"), booted: pc.cyan("●"), ready: pc.green("◇"), incomplete: pc.yellow("▲"), lost: pc.red("■") };
    const width = Math.max(40, (process.stdout.columns ?? 100) - 2);
    const lines = [
      `${pc.gray("│")}  ${pc.bold(`${done} of ${rows.length} PCs done`)}${missing ? pc.yellow(`, ${missing} with something missing`) : ""}`,
      ...rows.map((row) => {
        const text = `${row.pc.padEnd(18)} ${row.address.padEnd(16)} ${String(row.minutes).padStart(3)} min  ${row.step}`;
        return `${pc.gray("│")}  ${icon[row.state]} ${text.slice(0, width - 6)}`;
      }),
    ];
    if (!process.stdout.isTTY) return; // no table without a terminal: the lines came already
    process.stdout.write(`${this.drawn ? `\x1b[${this.drawn}A\x1b[J` : ""}${lines.join("\n")}\n`);
    this.drawn = lines.length;
  }

  emit(event: Event): void {
    if (event.type !== "pc") this.drawn = 0; // other output goes below the table
    switch (event.type) {
      case "pc": {
        if (this.active) {
          this.active.ui.stop(this.message);
          this.active = undefined;
        }
        this.pcs = placePc(this.pcs, event);
        if (!process.stdout.isTTY) p.log.message(`${event.pc}  ${event.address}  ${event.minutes} min  ${event.step}`);
        this.drawFleet();
        return;
      }
      case "step":
        if (event.state === "start") {
          if (this.active) this.stop(this.message);
          this.step = event.step;
          this.startSpinner(event.message);
        } else if (event.state === "skip") {
          this.interrupt(() => p.log.info(pc.dim(event.message)));
        } else if (this.active) {
          this.stop(event.message, event.state === "done");
        } else {
          // the fleet table took the place of the spinner
          if (event.state === "done") p.log.success(event.message);
          else p.log.error(event.message);
          for (const print of this.queued.splice(0)) print();
        }
        return;
      case "progress": {
        const message = event.message ?? this.message;
        if (event.percent < 0) {
          if (this.step && CHECKLIST.includes(this.step) && this.active && message !== this.message) {
            this.active.ui.stop(pc.dim(this.message)); // the step before is done: keep it as a line
            this.startSpinner(message);
          } else if (this.active) {
            this.active.ui.message(message);
            this.message = message;
          }
          return;
        }
        const item = message.split(":")[0] ?? message;
        let bar = this.active?.kind === "bar" && this.active.item === item ? this.active : undefined;
        if (!bar) {
          if (this.active?.kind === "bar") this.active.ui.stop(`${this.active.item}: done`);
          else this.active?.ui.clear();
          const ui = p.progress({ max: 100, style: "heavy" });
          ui.start(message);
          bar = { kind: "bar", ui, percent: 0, item };
          this.active = bar;
        }
        if (event.percent > bar.percent) {
          bar.ui.advance(event.percent - bar.percent, message);
          bar.percent = event.percent;
        } else bar.ui.message(message);
        this.message = message;
        return;
      }
      case "info":
        if (this.active) this.queued.push(() => p.log.info(event.message));
        else p.log.info(event.message);
        return;
      case "warn":
        this.interrupt(() => p.log.warn(event.message));
        return;
      case "log":
        if (this.verbose) this.interrupt(() => p.log.message(pc.dim(event.line)));
        else if (this.active?.kind === "spinner" && !CHECKLIST.includes(event.step))
          this.active.ui.message(`${this.message}  ${pc.dim(event.line.trim().slice(0, 60))}`);
        return;
      case "need":
        this.interrupt(() =>
          p.note(
            [event.message, event.command && pc.cyan(event.command), event.url && pc.underline(event.url)].filter(Boolean).join("\n\n"),
            event.need === "browser" ? "Approve in your browser" : "Your turn",
          ),
        );
        return;
      case "error":
        if (this.active) this.stop(this.message, false);
        p.log.error(`${event.message}${event.hint ? `\n${pc.dim(event.hint)}` : ""}`);
        return;
      case "result":
        return;
    }
  }
}

export function bytes(n: number): string {
  if (n >= 1e12) return `${(n / 1e12).toFixed(1)} TB`;
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`;
  return `${Math.round(n / 1e6)} MB`;
}
