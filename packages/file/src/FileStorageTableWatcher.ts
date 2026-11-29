import { Table, TableWatcher } from '@proteinjs/db';
import { File, FileTable } from './tables/FileTable';
import { OwedByteDeletes } from './OwedByteDeletes';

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
 * What that order gives up, and what covers it: once the row is gone there is no row left to
 * delete the bytes from later, the store can refuse, and a process can stop between the row's
 * delete and this step. So before a delete's statement runs, `beforeDelete` writes each of its
 * files down as owed a byte delete, in the delete's own write (`OwedByteDeletes`). The step that
 * follows the durable delete asks the store once for each file and drops what it wrote down for
 * the files whose bytes are gone. Whatever is left, a file the store refused or a step that never
 * ran, is finished by a sweep on a clock (`OwedByteDeleteSweep`), which deletes bytes only for a
 * file whose row is gone. Nothing is thrown at the delete's caller, and the caller waits on no
 * second ask: the row's delete has already happened and stands.
 */
export class FileStorageTableWatcher implements TableWatcher<File> {
  private owedByteDeletes = new OwedByteDeletes();

  name(): string {
    return this.constructor.name;
  }

  table(): Table<File> {
    return new FileTable();
  }

  async beforeDelete<T extends File>(recordsToDelete: T[]): Promise<void> {
    await this.owedByteDeletes.owe(recordsToDelete.map((record) => record.id));
  }

  async afterDeleteDurable<T extends File>(deletedRecords: T[]): Promise<void> {
    await this.owedByteDeletes.settle(deletedRecords.map((record) => record.id));
  }
}
