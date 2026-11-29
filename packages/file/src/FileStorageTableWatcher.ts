import { Table, TableWatcher } from '@proteinjs/db';
import { Logger } from '@proteinjs/logger';
import { File, FileTable } from './tables/FileTable';
import { FileStorage } from './FileStorage';
import { FileStorageError } from './FileStorageError';

/**
 * Deletes a file's stored bytes once its row is durably deleted. Lives at the Db layer so every
 * delete path reaches the byte store — `FileStorage.deleteFile`, reference cascades (e.g.
 * `file.preview`), and system sweeps that delete file rows directly.
 *
 * The byte store is outside the database: a rollback brings a row back and never its bytes. So
 * the bytes go only when the row's delete can no longer be undone (`afterDeleteDurable` — at once
 * after the row's own statement outside a transaction, after the commit inside one). A delete that
 * another watcher refuses, a statement that fails and a transaction that rolls back never reach
 * this step, so a row that is still there still has its bytes, wherever this watcher stands among
 * the table's watchers.
 *
 * What that order gives up: once the row is gone there is no row left to retry a failed byte
 * delete from. Each byte delete is therefore tried a few times here (`FileStorageDriver.deleteFile`
 * is idempotent on the goal state, so a try after one that removed the bytes succeeds), and bytes
 * that still cannot be deleted stay in the store, named by file id in one error line so they can
 * be deleted later. Nothing is thrown: the row's delete has already happened and stands. A process
 * that stops between the row's delete and this step leaves the bytes too, with no line written.
 */
export class FileStorageTableWatcher implements TableWatcher<File> {
  /** How many times a file's byte delete is tried before its bytes are left in the store. */
  private static readonly BYTE_DELETE_TRIES = 3;
  /**
   * The wait before the second try; the wait before the third is twice that. Kept short: the
   * caller of the row's delete is waiting on this step.
   */
  private static readonly BYTE_DELETE_RETRY_WAIT_MS = 100;

  private logger = new Logger({ name: this.constructor.name });

  name(): string {
    return this.constructor.name;
  }

  table(): Table<File> {
    return new FileTable();
  }

  async afterDeleteDurable<T extends File>(deletedRecords: T[]): Promise<void> {
    const deletedFileIds: string[] = [];
    for (const record of deletedRecords) {
      if (await this.deleteStoredBytes(record.id)) {
        deletedFileIds.push(record.id);
      }
    }

    if (deletedFileIds.length > 0) {
      this.logger.info({
        message: `Deleted stored bytes for deleted file records`,
        obj: { deletedFileIds },
      });
    }
  }

  /**
   * Deletes one file's stored bytes, trying again after a failure. Bytes that are still there
   * after the last try are logged once: the file's id, the number of tries, and the driver's own
   * code and status for the failure when it gave one — never the caught error itself, and nothing
   * else of the file.
   * @returns Whether the bytes are gone.
   */
  private async deleteStoredBytes(fileId: string): Promise<boolean> {
    let failure: unknown;
    for (let tries = 1; tries <= FileStorageTableWatcher.BYTE_DELETE_TRIES; tries++) {
      try {
        await FileStorage.getDriver().deleteFile(fileId);
        return true;
      } catch (error) {
        failure = error;
      }

      if (tries < FileStorageTableWatcher.BYTE_DELETE_TRIES) {
        await this.wait(tries * FileStorageTableWatcher.BYTE_DELETE_RETRY_WAIT_MS);
      }
    }

    this.logger.error({
      message: `Stored bytes of a deleted file could not be deleted and remain in the store`,
      obj: {
        fileId,
        tries: FileStorageTableWatcher.BYTE_DELETE_TRIES,
        ...(FileStorageError.is(failure) ? { code: failure.code, status: failure.status } : {}),
      },
    });
    return false;
  }

  private wait(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
