import {
  Db,
  QueryBuilder,
  QueryBuilderFactory,
  RecordAccessError,
  ReferenceColumn,
  Table,
  TableWatcher,
} from '@proteinjs/db';
import { Logger } from '@proteinjs/logger';
import { File, FileTable } from './tables/FileTable';
import { tables } from './tables/tables';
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
 * THE DERIVED FILES GO FIRST (`deleteDerivedFiles`): the Files the deleted rows name in the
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
 *
 * AND WHAT A ROW NAMES, before it is written (`beforeInsert`, `beforeUpdate`): the Files a row
 * names are the library's to write, and a user's own write names one thing, a preview of that
 * user's when the file is made (`refuseWhatAUsersInsertMayNotName`, `withoutWhatItNames`). At the
 * Db layer for the same reason as the deletes: every write of file rows is asked, whichever door
 * it came through.
 */
export class FileStorageTableWatcher implements TableWatcher<File> {
  /** The one column, of those that name a File, a user's own insert may fill (`refuseWhatAUsersInsertMayNotName`). */
  private static readonly columnAUsersInsertMayFill: keyof File = 'preview';

  private owedByteDeletes = new OwedByteDeletes();
  private logger = new Logger({ name: this.constructor.name });
  /** The table's columns that name a File, found once (`columnsThatNameAFile`). */
  private namingColumns?: (keyof File)[];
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

  async beforeInsert<T extends File>(record: Omit<T, keyof File>, db?: Db): Promise<Omit<T, keyof File>> {
    // Optional in the hook contract for implementers that do not need it; the Db hands it to every hook.
    await this.refuseWhatAUsersInsertMayNotName(record, db!);
    return record;
  }

  async beforeUpdate<T extends File>(record: Partial<T>, _qb: QueryBuilder<T>, db?: Db): Promise<Partial<T>> {
    return this.withoutWhatItNames(record, db!);
  }

  async beforeDelete<T extends File>(recordsToDelete: T[]): Promise<void> {
    await this.owedByteDeletes.owe(recordsToDelete.map((record) => record.id));
  }

  async afterDeleteDurable<T extends File>(deletedRecords: T[], db?: Db): Promise<void> {
    // Optional in the hook contract for implementers that do not need it; the Db hands it to every hook.
    await this.deleteDerivedFiles(deletedRecords, db!);
    await this.owedByteDeletes.settle(deletedRecords.map((record) => record.id));
  }

  /**
   * WHAT A FILE'S ROW NAMES IS THE LIBRARY'S TO WRITE. The Files a row names, in every column of
   * the table that points at a File (`columnsThatNameAFile`: its variants, its copy for others, a
   * variant's original), are made and named by the library, as the system, in the row's own
   * scope; the library serves them, drops them and deletes them with the row. A USER'S OWN WRITE
   * NAMES ONE THING: a preview, when the file is made, that is a File of that user stored first (a
   * document's first page, a film's poster: a picture the caller made where the library's maker
   * makes none).
   *
   * So of a user's insert, through any door (`FileStorage.createFile`, the table's own service):
   * a column that names a File is empty, or it is `preview` and the File it names is one the
   * insert's own Db reads. `db` is the Db the hook was handed; it carries the write's own mode,
   * and a user's Db reads the files of that user's scope and no others. One count for a row that
   * names a preview, and no read for a row that names none. The id asked about is the one the Db
   * would store: the field read as the record's serializer reads it (awaited), through the
   * column's own `serialize`, so what is asked about is what is written.
   *
   * Any other insert is refused whole before its statement runs (`RecordAccessError`, the
   * row-level refusal). The refusal is the same for a File of another user and for an id no row
   * has, and says neither; a row that names another row of its own batch is refused too, since a
   * preview is stored before the file that names it.
   *
   * An insert made as the system stands outside: the library's own inserts are made so.
   */
  private async refuseWhatAUsersInsertMayNotName(record: Partial<File>, db: Db): Promise<void> {
    if (db.isSystem()) {
      return;
    }

    for (const column of this.columnsThatNameAFile()) {
      const namedFileId: unknown = await (tables.File.columns[column] as ReferenceColumn<File>).serialize(
        (await record[column]) as File['preview']
      );
      if (!namedFileId) {
        continue;
      }
      if (
        column !== FileStorageTableWatcher.columnAUsersInsertMayFill ||
        !(await this.isAFileOfTheWriter(namedFileId, db))
      ) {
        throw new RecordAccessError(`A user's insert of a file names only a preview that is a file of that user`);
      }
    }
  }

  /**
   * A USER'S UPDATE NEVER CHANGES WHAT A ROW NAMES: the columns that name a File
   * (`columnsThatNameAFile`) are left out of it, as the Db leaves out of an update a column that
   * cannot be rewritten, and the rest of the update is written. So a caller that read a row and
   * sends it back whole changes what it meant to change, whatever the row named when it was read,
   * and the row keeps what the library last named on it.
   *
   * An update made as the system is handed on as it came: the library's own updates are made so.
   */
  private withoutWhatItNames<T extends File>(record: Partial<T>, db: Db): Partial<T> {
    if (db.isSystem()) {
      return record;
    }

    const kept: Partial<T> = Object.assign({}, record);
    for (const column of this.columnsThatNameAFile()) {
      delete kept[column];
    }
    return kept;
  }

  /** Whether the write's own Db reads a File of this id: for a user's Db, a File of that user's scope. */
  private async isAFileOfTheWriter(fileId: unknown, db: Db): Promise<boolean> {
    if (typeof fileId !== 'string') {
      return false;
    }

    const found = await db.getRowCount(
      tables.File,
      new QueryBuilderFactory().getQueryBuilder(tables.File).condition({ field: 'id', operator: '=', value: fileId })
    );
    return found > 0;
  }

  /**
   * The table's columns that name a File: every column of it that is a reference to the file
   * table, read off the table's own declaration. Nothing lists them by hand, so a column added
   * later that names a File is the library's to write from its first day.
   */
  private columnsThatNameAFile(): (keyof File)[] {
    if (!this.namingColumns) {
      const columns = tables.File.columns as { [propertyName: string]: { referenceTable?: string } };
      this.namingColumns = Object.keys(columns).filter(
        (propertyName) => columns[propertyName].referenceTable === tables.File.name
      ) as (keyof File)[];
    }
    return this.namingColumns;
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
