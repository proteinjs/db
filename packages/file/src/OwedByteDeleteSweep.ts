import { Logger } from '@proteinjs/logger';
import { StartupTask } from '@proteinjs/server-api';
import { FileStorage } from './FileStorage';
import { OwedByteDeletes } from './OwedByteDeletes';

/**
 * The clock of what the file library still owes the store: once the server has started, one round
 * every period, on every server. A round finishes the byte deletes that are still owed
 * (`OwedByteDeletes.sweep`) and then stores the bytes that are still owed to copies
 * (`FileStorage.finishCopiesDue`). An application that runs no startup tasks calls both on a clock
 * of its own.
 *
 * Nothing keeps two servers apart, and nothing needs to: each part moves the date of every row it
 * reads before it asks anything of the store, so the other servers read none of those rows in
 * that period, and the store answers bytes that are already gone, or already stored, as done. A
 * server runs one round at a time: a tick that finds the earlier round still running does nothing.
 * One part's failure does not keep the other from running.
 */
export class OwedByteDeleteSweep implements StartupTask {
  name = 'Sweep owed byte deletes';
  when: StartupTask['when'] = 'after server start';

  private logger = new Logger({ name: this.constructor.name });
  private timer?: ReturnType<typeof setInterval>;
  private sweeping = false;

  async run(): Promise<void> {
    if (this.timer) {
      return;
    }

    this.timer = setInterval(() => void this.round(), OwedByteDeletes.SWEEP_PERIOD_MINUTES * 60 * 1000);
    // The clock alone never keeps a process from ending.
    this.timer.unref?.();
  }

  private async round(): Promise<void> {
    if (this.sweeping) {
      return;
    }

    this.sweeping = true;
    try {
      await this.sweepOwedByteDeletes();
      await this.finishCopiesDue();
    } finally {
      this.sweeping = false;
    }
  }

  private async sweepOwedByteDeletes(): Promise<void> {
    try {
      await new OwedByteDeletes().sweep();
    } catch (error: any) {
      this.logger.error({ message: `A round of the sweep of owed byte deletes failed`, error });
    }
  }

  /** The copies' part of a round. Its error line carries the NAME of what was thrown, never its message. */
  private async finishCopiesDue(): Promise<void> {
    try {
      await new FileStorage().finishCopiesDue();
    } catch (error) {
      this.logger.error({
        message: `A round of the storing of bytes still owed to copies of files failed`,
        obj: { errorName: (error as { name?: unknown } | null | undefined)?.name },
      });
    }
  }
}
