import chalk from 'chalk';

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const FRAME_INTERVAL_MS = 80;

export interface ProgressReporter {
  /** Marks one unit of work complete and refreshes the display */
  complete(label?: string): void;
  /** Clears the live line (TTY) and stops the animation */
  stop(): void;
}

/**
 * Creates a live progress display for a stage that processes `total` items.
 *
 * On a TTY it renders a single spinner line, updated in place, so a long-
 * running stage (e.g. concurrent LLM calls) visibly advances rather than
 * appearing hung. When stdout is not a TTY — piped, redirected, or in CI —
 * it prints one plain line per completed item so logs stay readable.
 */
export function createProgressReporter(message: string, total: number): ProgressReporter {
  const isTty = Boolean(process.stdout.isTTY);
  let done = 0;
  let lastLabel = '';
  let frame = 0;
  let timer: ReturnType<typeof setInterval> | null = null;

  const render = () => {
    const spinner = SPINNER_FRAMES[frame % SPINNER_FRAMES.length];
    const prefix = `${spinner} ${message} ${done}/${total}`;
    const width = process.stdout.columns ?? 80;

    // Truncate the trailing label so the line never wraps (which would leave
    // orphaned text behind when we redraw in place).
    let labelPart = lastLabel ? ` — ${lastLabel}` : '';
    const room = width - prefix.length - 1;
    if (labelPart.length > room) {
      labelPart = room > 3 ? `${labelPart.slice(0, room - 1)}…` : '';
    }

    const line = `${chalk.cyan(spinner)} ${message} ${chalk.bold(`${done}/${total}`)}${chalk.gray(labelPart)}`;
    process.stdout.write(`\r\x1b[K${line}`);
  };

  if (isTty) {
    render();
    timer = setInterval(() => {
      frame++;
      render();
    }, FRAME_INTERVAL_MS);
    timer.unref?.();
  }

  return {
    complete(label?: string) {
      done++;
      if (label) lastLabel = label;
      if (isTty) {
        render();
      } else {
        process.stdout.write(`   [${done}/${total}]${label ? ` ${label}` : ''}\n`);
      }
    },
    stop() {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      if (isTty) {
        process.stdout.write('\r\x1b[K');
      }
    },
  };
}
