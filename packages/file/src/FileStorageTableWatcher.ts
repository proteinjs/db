import { Db, QueryBuilderFactory, Table, TableWatcher } from '@proteinjs/db';
import { Logger } from '@proteinjs/logger';
import { File, FileTable } from './tables/FileTable';
import { tables } from './tables/tables';
import { FileStorage } from './FileStorage';
import { OwedByteDeletes } from './OwedByteDeletes';

/**
 * Deletes a file's derived Files and its stored bytes once its row is durably deleted. Lives at
 * the Db layer so every delete of file rows reaches both — `FileStorage.deleteFile`, a cascade
 * from a table whose column names a file, and system sweeps that delete file rows directly.
 *
 * Neither comes back, so neither goes before the row has. The byte store is outside the database:
 * a rollback brings a row back and never its bytes. A derived File deleted ahead of the row's own
 * delete is gone when another watcher then refuses that delete or keeps the row out of it, and the
 * row that stays names Files that are not there. So both go only when the row's delete can no
 * longer be undone (`afterDeleteDurable` — at once after the row's own statement outside a
 * transaction, after the commit inside one). A delete that another watcher refuses, a row a
 * watcher keeps out of a delete, a statement that fails and a transaction that rolls back never
 * reach this step, so a row that is still there still has its bytes and every derived File it
 * names, wherever this watcher stands among the table's watchers.
 *
 * FIRST, THE COPIES STILL OWED THEIR BYTES FROM THE DELETED FILES ARE FINISHED
 * (`finishCopiesOwedFrom`). Another user's copy of a file (`FileStorage.copyForCaller`) is a row
 * of its own whose bytes are stored after the write that made it, and until then it is served
 * through the file it was made from. A delete that lands in that time would leave the copy with
 * no bytes for good. So this step first stores the bytes of every such copy, as the system and
 * whoever's the copy is, from what the deleted rows name, which is all still stored at this
 * point. It costs one read by an index at each delete of file rows. The rows' delete is durable
 * before this step and is never undone or refused for it, and a copy the step cannot finish is
 * given up.
 *
 * WHAT WAITS FOR IT IS THE DELETE'S ANSWER. The delete's caller awaits this step, as it always
 * awaited the step that follows a durable delete. So a delete of file rows is answered only once
 * the bytes of every copy still owed from those files are stored, one copy after another: for
 * each a read of the store, the maker where the deleted row names no copy for others yet, a write
 * to the store and one transaction. In a run where nothing failed a copy is owed for the moments
 * after it is made; after a process that stopped while storing, until the sweep's next round.
 *
 * THEN THE DERIVED FILES GO (`deleteDerivedFiles`): the Files the deleted rows name in the
 * table's derived file columns, deleted through the Db the step is handed. Each such delete is an
 * ordinary delete of file rows: the table's watchers are asked about it, and this step is told of
 * it in turn, so a derived File's bytes and its own derived Files go the same way. What that
 * gives up: inside a transaction the derived Files no longer leave in the commit that deletes
 * their file, they are deleted after it; and a delete of derived Files that fails or is refused no
 * longer fails the file's delete, which has already happened. It is one error line with their
 * ids, and nothing asks again. Those derived Files, and the ones a process that stops before this
 * step never reached, stay stored: their rows stand in the scope of their file's user, and no row
 * names them.
 *
 * THE ROWS' OWN BYTES GO AFTER. Once the row is gone there is no row left to delete the bytes
 * from later, the store can refuse, and a process can stop between the row's delete and this
 * step. So before a delete's statement runs, `beforeDelete` writes each of its files down as owed
 * a byte delete, in the delete's own write (`OwedByteDeletes`). This step asks the store once for
 * each file and drops what was written down for the files whose bytes are gone. Whatever is left,
 * a file the store refused or a step that never ran, is finished by a sweep on a clock
 * (`OwedByteDeleteSweep`), which deletes bytes only for a file whose row is gone. That record is
 * why the bytes can wait behind the derived Files: nothing writes a derived File down, so its
 * delete stands as close to its file's own as it can.
 *
 * Nothing is thrown at the delete's caller, and the caller waits on no second ask: the row's
 * delete has already happened and stands.
 */
export class FileStorageTableWatcher implements TableWatcher<File> {
  private owedByteDeletes = new OwedByteDeletes();
  private logger = new Logger({ name: this.constructor.name });
  /**
   * The most derived Files one delete of the step names: more are deleted in pieces of this size,
   * each a delete of its own. Every delete of file rows first writes one owed row per file, all in
   * one write (`OwedByteDeletes.owe`), and the rows of one delete can name three times as many
   * derived Files as there are rows: in pieces, no write the step causes grows with the delete it
   * follows. The number `OwedByteDeletes` names for one statement of its sweep, for the same
   * reason. What a piece costs: the table's watchers are asked once for each.
   */
  private derivedFilesPerDelete = 500;

  name(): string {
    return this.constructor.name;
  }

  table(): Table<File> {
    return new FileTable();
  }

  async beforeDelete<T extends File>(recordsToDelete: T[]): Promise<void> {
    await this.owedByteDeletes.owe(recordsToDelete.map((record) => record.id));
  }

  async afterDeleteDurable<T extends File>(deletedRecords: T[], db?: Db): Promise<void> {
    await this.finishCopiesOwedFrom(deletedRecords);
    // Optional in the hook contract for implementers that do not need it; the Db hands it to every hook.
    await this.deleteDerivedFiles(deletedRecords, db!);
    await this.owedByteDeletes.settle(deletedRecords.map((record) => record.id));
  }

  /**
   * Has the bytes stored of every copy that is still owed them from the deleted rows
   * (`FileStorage.finishCopiesOwedFrom`), while the rows' derived files and their own bytes are
   * all still there. Rows with no such copy cost one read by an index and nothing else.
   *
   * A failure is caught here: the file's delete has already happened, and its derived files and
   * its bytes are still deleted. Its error line carries the number of deleted rows and the NAME of
   * what was thrown, never its message.
   */
  private async finishCopiesOwedFrom(deletedRecords: File[]): Promise<void> {
    try {
      await new FileStorage().finishCopiesOwedFrom(deletedRecords);
    } catch (error) {
      this.logger.error({
        message: `The copies still owed their bytes from deleted file records could not be finished`,
        obj: { deletedFiles: deletedRecords.length, errorName: this.nameOf(error) },
      });
    }
  }

  /**
   * Deletes the Files the deleted rows name in the table's derived file columns
   * (`FileTable.derivedFileColumns`), in pieces of at most `derivedFilesPerDelete`. Rows that name
   * none cost no read and no delete; a derived File that is already gone is not found, and nothing
   * is asked for it.
   *
   * Through `db`, the Db the step was handed, and no other: it carries the mode of the delete
   * that removed the files and nothing wider. So after a user's own delete a derived File is
   * deleted as that user, who reaches only their own files, and it is deleted as the system only
   * where the file's own delete was made as the system.
   *
   * A piece that fails or is refused is caught here: the file's delete has already happened, the
   * pieces after it are still tried, and the rows' own bytes are still deleted. Its error line
   * carries the piece's ids and the NAME of what was thrown, never its message: the words of a
   * refusal are its author's, and can say what the refused rows belong to.
   */
  private async deleteDerivedFiles(deletedRecords: File[], db: Db): Promise<void> {
    const derivedFileIds: string[] = [];
    for (const record of deletedRecords) {
      for (const column of FileTable.derivedFileColumns) {
        const derivedFileId = record[column]?._id;
        if (derivedFileId) {
          derivedFileIds.push(derivedFileId);
        }
      }
    }

    for (let start = 0; start < derivedFileIds.length; start += this.derivedFilesPerDelete) {
      const piece = derivedFileIds.slice(start, start + this.derivedFilesPerDelete);
      try {
        await db.delete(
          tables.File,
          new QueryBuilderFactory()
            .getQueryBuilder(tables.File)
            .condition({ field: 'id', operator: 'IN', value: piece })
        );
      } catch (error) {
        this.logger.error({
          message: `Derived files of deleted file records could not be deleted and remain stored`,
          obj: { derivedFileIds: piece, errorName: this.nameOf(error) },
          // Every id of the piece: a list is otherwise printed up to its first hundred.
          inspectOptions: { maxArrayLength: null },
        });
      }
    }
  }

  /** The name of what was thrown (`Error`, `TableAuthError`): the kind of failure, without its words. */
  private nameOf(error: unknown): string | undefined {
    const name = (error as { name?: unknown } | null | undefined)?.name;
    return typeof name === 'string' ? name : undefined;
  }
}
