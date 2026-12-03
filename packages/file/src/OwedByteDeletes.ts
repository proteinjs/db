import { QueryBuilderFactory, getDbAsSystem } from '@proteinjs/db';
import { Logger } from '@proteinjs/logger';
import moment from 'moment';
import { FileStorage } from './FileStorage';
import { OwedByteDelete } from './tables/OwedByteDeleteTable';
import { tables } from './tables/tables';

/**
 * The byte deletes the file library still owes.
 *
 * A file's bytes are in a store outside the database, so they are deleted only once the delete of
 * the file's row is durable (`FileStorageTableWatcher`). A process can stop between the two, and
 * the store can refuse. So that bytes are never left with no row and nothing that finds them,
 * every delete of file rows first writes one row per file here, in the delete's own write (`owe`);
 * the delete then drops the rows of the files whose bytes it deleted (`settle`); and a sweep on a
 * clock (`OwedByteDeleteSweep`) finishes what is left (`sweep`).
 *
 * WHAT MAKES THE SWEEP SAFE IS ITS READ OF THE FILE'S ROW, NOT A WAIT: bytes are deleted only for
 * a file whose row is gone. A row here is written before its delete's statement has run, so the
 * file's row can still stand when the sweep reads it: another watcher kept the file out of the
 * delete, the delete was refused or stopped, or it is still running. Such a row is left, read
 * again one period later, and dropped once it is a day old.
 *
 * Every read and write here is made as the system: the table carries no user and opens no
 * operation to anyone (`OwedByteDeleteTable`).
 */
export class OwedByteDeletes {
  /**
   * The sweep's period. A row is first due one period after it is written, and a row less than a
   * day old is due again one period after each round that read it.
   */
  static readonly SWEEP_PERIOD_MINUTES = 15;
  /**
   * The age from which a row is old. An old row whose file's row still stands is dropped: after a
   * day no delete is still between its owed row and its statement. An old row the store still
   * refuses is due once a day. The library's one length for "this has been tried long enough":
   * `FileStorage` reads it for a copy whose bytes are still owed.
   */
  static readonly OLD_AFTER_HOURS = 24;
  /** The most rows or files one statement of a round names: a large backlog is many small writes. */
  private static readonly ROWS_PER_STATEMENT = 500;

  private logger = new Logger({ name: this.constructor.name });

  /**
   * Writes down that the stored bytes of each of these files are owed a delete: one row per file,
   * in one statement. Called before the delete of the files' rows. Inside a transaction the rows
   * ride it, so they commit or roll back with the delete; outside one they are durable before the
   * delete's statement runs. Either way no file's row is durably gone without its owed row.
   * Nothing is read first: each delete writes rows of its own.
   */
  async owe(fileIds: string[]): Promise<void> {
    if (fileIds.length === 0) {
      return;
    }

    const nextAsk = moment().add(OwedByteDeletes.SWEEP_PERIOD_MINUTES, 'minutes');
    await getDbAsSystem().insertMany(
      tables.OwedByteDelete,
      fileIds.map((file) => ({ file, nextAsk }))
    );
  }

  /**
   * Whether a byte delete is still owed for this file: an owed row of it stands. Every delete of a
   * file's row writes one before its statement and drops it at the end of the step that follows
   * the durable delete (`settle`), so for a file whose row is gone this says that step is not over:
   * it is running, or it never ran and the sweep has not yet finished what it left. Read by the
   * index on the file.
   */
  async owes(fileId: string): Promise<boolean> {
    return (await getDbAsSystem().query(tables.OwedByteDelete, { file: fileId })).length > 0;
  }

  /**
   * Asks the store, once for each file, to delete the bytes of these files, whose rows are gone,
   * and drops every owed row of the files whose bytes are gone, in one statement. A file the store
   * refuses keeps its owed rows for the sweep: its failure is not thrown, is not logged here, and
   * does not keep the files after it from being asked. `FileStorageDriver.deleteFile` answers
   * bytes that are already gone as done, so asking again is safe.
   * @returns The ids of the files the store refused.
   */
  async settle(fileIds: string[]): Promise<string[]> {
    const deletedFileIds: string[] = [];
    const refusedFileIds: string[] = [];
    for (const fileId of fileIds) {
      try {
        await FileStorage.getDriver().deleteFile(fileId);
        deletedFileIds.push(fileId);
      } catch {
        // What the store threw is not kept: only that this file is still owed.
        refusedFileIds.push(fileId);
      }
    }

    if (deletedFileIds.length > 0) {
      await getDbAsSystem().delete(
        tables.OwedByteDelete,
        new QueryBuilderFactory()
          .getQueryBuilder(tables.OwedByteDelete)
          .condition({ field: 'file', operator: 'IN', value: deletedFileIds })
      );
      this.logger.info({
        message: `Deleted stored bytes for deleted file records`,
        obj: { deletedFileIds },
      });
    }

    return refusedFileIds;
  }

  /**
   * One round of the sweep: every owed row that is due is read and its date moved, then each
   * row's file is looked at.
   *
   * - The file's row is gone: the store is asked to delete the bytes, and every owed row of the
   *   file is dropped (`settle`), whatever the row's age.
   * - The file's row still stands: nothing of the file is deleted. The owed row is left to be read
   *   again, and dropped once it is old.
   * - The store refuses: the row stays, due again one period later. Once it is old it is due once
   *   a day, and each such refusal is one error line that holds the file's id and nothing else.
   *
   * The dates are moved before anything is asked: the first process to read a row takes it out of
   * every other process's rounds for that period, and a row this round does not finish has
   * already been moved.
   * @param now The time the rows' dates are read against: the clock's, unless a caller gives another.
   */
  async sweep(now: moment.Moment = moment()): Promise<void> {
    const due = await getDbAsSystem().query(
      tables.OwedByteDelete,
      new QueryBuilderFactory()
        .getQueryBuilder(tables.OwedByteDelete)
        .condition({ field: 'nextAsk', operator: '<=', value: now })
    );
    if (due.length === 0) {
      return;
    }

    const oldSince = now.clone().subtract(OwedByteDeletes.OLD_AFTER_HOURS, 'hours');
    const old = due.filter((row) => !row.created.isAfter(oldSince));
    const young = due.filter((row) => row.created.isAfter(oldSince));
    await this.moveNextAsk(young, now.clone().add(OwedByteDeletes.SWEEP_PERIOD_MINUTES, 'minutes'));
    await this.moveNextAsk(old, now.clone().add(OwedByteDeletes.OLD_AFTER_HOURS, 'hours'));

    const oldRowIdsByFile = new Map<string, string[]>();
    for (const row of old) {
      oldRowIdsByFile.set(row.file, [...(oldRowIdsByFile.get(row.file) ?? []), row.id]);
    }
    const dueFileIds = Array.from(new Set(due.map((row) => row.file)));
    for (const fileIds of this.chunks(dueFileIds)) {
      const standing = await this.filesWithARow(fileIds);
      const refusedFileIds = await this.settle(fileIds.filter((fileId) => !standing.has(fileId)));

      const oldRowIdsOfStandingFiles: string[] = [];
      for (const fileId of fileIds.filter((fileId) => standing.has(fileId))) {
        oldRowIdsOfStandingFiles.push(...(oldRowIdsByFile.get(fileId) ?? []));
      }
      await this.drop(oldRowIdsOfStandingFiles);

      for (const fileId of refusedFileIds.filter((fileId) => oldRowIdsByFile.has(fileId))) {
        this.logger.error({
          message: `Stored bytes of a deleted file have been refused a delete for a day or more and remain in the store`,
          obj: { fileId },
        });
      }
    }
  }

  /** Moves the date these rows are next due to `nextAsk`. */
  private async moveNextAsk(rows: OwedByteDelete[], nextAsk: moment.Moment): Promise<void> {
    for (const rowIds of this.chunks(rows.map((row) => row.id))) {
      await getDbAsSystem().update(
        tables.OwedByteDelete,
        { nextAsk },
        new QueryBuilderFactory()
          .getQueryBuilder(tables.OwedByteDelete)
          .condition({ field: 'id', operator: 'IN', value: rowIds })
      );
    }
  }

  /**
   * Which of these files still have a row. Read as the system: a file's row is scoped to its
   * user, and a round of the sweep runs with none.
   */
  private async filesWithARow(fileIds: string[]): Promise<Set<string>> {
    const rows = await getDbAsSystem().query(
      tables.File,
      new QueryBuilderFactory()
        .getQueryBuilder(tables.File)
        .select({ fields: ['id'] })
        .condition({ field: 'id', operator: 'IN', value: fileIds })
    );
    return new Set(rows.map((row) => row.id));
  }

  /** Drops these owed rows, by their own ids. */
  private async drop(rowIds: string[]): Promise<void> {
    for (const someRowIds of this.chunks(rowIds)) {
      await getDbAsSystem().delete(
        tables.OwedByteDelete,
        new QueryBuilderFactory()
          .getQueryBuilder(tables.OwedByteDelete)
          .condition({ field: 'id', operator: 'IN', value: someRowIds })
      );
    }
  }

  private chunks<T>(list: T[]): T[][] {
    const chunks: T[][] = [];
    for (let start = 0; start < list.length; start += OwedByteDeletes.ROWS_PER_STATEMENT) {
      chunks.push(list.slice(start, start + OwedByteDeletes.ROWS_PER_STATEMENT));
    }
    return chunks;
  }
}
