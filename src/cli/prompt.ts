/**
 * Questions in a terminal, for `yap init` and `yap create`. Built on
 * node:readline/promises so the manager-only CLI stays dependency-free.
 *
 * Lines are queued as they arrive and each question takes the next one, so
 * answers typed (or piped, in tests) ahead of their question are not lost.
 * Hidden input works by muting what readline echoes while that question is
 * open: the typed characters never reach the output, and readline keeps no
 * history. Text pasted ahead of a hidden question is echoed as it arrives,
 * like anything else typed into a visible one. The streams are
 * injected, so tests drive the whole flow without a terminal.
 */
import { createInterface, type Interface } from "node:readline/promises";
import { Writable } from "node:stream";

import { CliError } from "../instance/errors.js";

export interface AskOptions {
  /** Shown in brackets; an empty answer takes it. */
  default?: string;
  /** Read without echoing what is typed (a password, a secret key). */
  hidden?: boolean;
}

/** What the setup questions need: a way to ask, and a way to say something between questions. */
export interface Asker {
  ask(question: string, options?: AskOptions): Promise<string>;
  say(text: string): void;
  /** Called once the questions are done. */
  close?(): void;
}

/** Passes writes through to the real output, except while muted. */
class Gate extends Writable {
  muted = false;
  constructor(private readonly target: NodeJS.WritableStream) {
    super();
  }
  /** readline reads the width for line editing. */
  get columns(): number | undefined {
    return (this.target as { columns?: number }).columns;
  }
  override _write(chunk: Buffer | string, _encoding: BufferEncoding, done: (error?: Error | null) => void): void {
    if (!this.muted) this.target.write(chunk);
    done();
  }
}

export class Prompter implements Asker {
  private readonly gate: Gate;
  private readonly rl: Interface;
  private readonly lines: string[] = [];
  private waiting: ((line: string | null) => void) | undefined;
  private closed = false;
  private cancelled = false;

  /**
   * `terminal`: whether input is a TTY that readline should put in raw mode
   * (line editing, echo). Off for piped streams, which do not echo anyway.
   */
  constructor(
    input: NodeJS.ReadableStream,
    private readonly output: NodeJS.WritableStream,
    terminal: boolean,
  ) {
    this.gate = new Gate(output);
    // No history: Up at a later question would otherwise bring back a hidden answer.
    this.rl = createInterface({ input, output: this.gate, terminal, historySize: 0 });
    this.rl.on("line", (line) => {
      if (this.waiting) {
        const resolve = this.waiting;
        this.waiting = undefined;
        resolve(line);
      } else this.lines.push(line);
    });
    this.rl.on("close", () => {
      this.closed = true;
      this.waiting?.(null);
      this.waiting = undefined;
    });
    // Ctrl+C in raw mode arrives here, not as a signal: end the questions,
    // dropping answers typed ahead so none of them can confirm anything.
    this.rl.on("SIGINT", () => {
      this.cancelled = true;
      this.lines.length = 0;
      this.output.write("\n");
      this.rl.close();
    });
  }

  private next(): Promise<string | null> {
    if (this.cancelled) return Promise.resolve(null);
    const queued = this.lines.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    if (this.closed) return Promise.resolve(null);
    return new Promise((resolve) => (this.waiting = resolve));
  }

  async ask(question: string, options: AskOptions = {}): Promise<string> {
    const shown = options.default !== undefined && options.default !== "" ? ` [${options.default}]` : "";
    this.output.write(`${question}${shown}: `);
    if (options.hidden) this.gate.muted = true;
    let line: string | null;
    try {
      line = await this.next();
    } finally {
      this.gate.muted = false;
    }
    // A hidden answer's Enter was muted with the rest of it.
    if (options.hidden && line !== null) this.output.write("\n");
    if (line === null) throw new CliError("setup was cancelled before it was confirmed — nothing was written");
    const answer = line.trim();
    return answer === "" ? (options.default ?? "") : answer;
  }

  say(text: string): void {
    this.output.write(`${text}\n`);
  }

  /** Gives the terminal back (raw mode off). Call once the questions are done. */
  close(): void {
    this.rl.close();
  }
}
