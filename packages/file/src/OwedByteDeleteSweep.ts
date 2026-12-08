import { Logger } from '@proteinjs/logger';
import { StartupTask } from '@proteinjs/server-api';
import { OwedByteDeletes } from './OwedByteDeletes';

/**
 * The clock of the owed byte deletes: once the server has started, one round of
 * `OwedByteDeletes.sweep` every period, on every server. An application that runs no startup
 * tasks calls `OwedByteDeletes.sweep` on a clock of its own.
 *
 * Nothing keeps two servers apart, and nothing needs to: a round moves the date of every row it
 * reads before it asks anything of the store, so the other servers read none of those rows in
 * that period, and the store answers bytes that are already gone as done. A server runs one round
 * at a time: a tick that finds the earlier round still running does nothing.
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
      await new OwedByteDeletes().sweep();
    } catch (error: any) {
      this.logger.error({ message: `A round of the sweep of owed byte deletes failed`, error });
    } finally {
      this.sweeping = false;
    }
  }
}
