import { Loadable, SourceRepository } from '@proteinjs/reflection';
import { QueryBuilder } from '@proteinjs/db-query';
import { Record } from './Record';
import { Table } from './Table';
import { Db } from './Db';

type RequiredProps<T, K extends keyof T> = Omit<T, K> & {
  [P in K]-?: T[P];
};

export type TableWatcherMap<R extends Record = any> = {
  [tableName: string]: {
    beforeInsert: RequiredProps<TableWatcher<R>, 'beforeInsert'>[];
    afterInsert: RequiredProps<TableWatcher<R>, 'afterInsert'>[];
    beforeUpdate: RequiredProps<TableWatcher<R>, 'beforeUpdate'>[];
    afterUpdate: RequiredProps<TableWatcher<R>, 'afterUpdate'>[];
    beforeDelete: RequiredProps<TableWatcher<R>, 'beforeDelete'>[];
    afterDelete: RequiredProps<TableWatcher<R>, 'afterDelete'>[];
    afterDeleteDurable: RequiredProps<TableWatcher<R>, 'afterDeleteDurable'>[];
  };
};

export const getTableWatcherMap = <R extends Record = any>(): TableWatcherMap<R> => {
  const tableWatcherMap: TableWatcherMap<R> = {};
  const tableWatchers = getTableWatchers();
  for (const tableWatcher of tableWatchers) {
    if (!tableWatcherMap[tableWatcher.table().name]) {
      tableWatcherMap[tableWatcher.table().name] = {
        beforeInsert: [],
        afterInsert: [],
        beforeUpdate: [],
        afterUpdate: [],
        beforeDelete: [],
        afterDelete: [],
        afterDeleteDurable: [],
      };
    }

    const mapping = tableWatcherMap[tableWatcher.table().name];
    if (tableWatcher.beforeInsert) {
      mapping.beforeInsert.push(tableWatcher as any);
    }

    if (tableWatcher.afterInsert) {
      mapping.afterInsert.push(tableWatcher as any);
    }

    if (tableWatcher.beforeUpdate) {
      mapping.beforeUpdate.push(tableWatcher as any);
    }

    if (tableWatcher.afterUpdate) {
      mapping.afterUpdate.push(tableWatcher as any);
    }

    if (tableWatcher.beforeDelete) {
      mapping.beforeDelete.push(tableWatcher as any);
    }

    if (tableWatcher.afterDelete) {
      mapping.afterDelete.push(tableWatcher as any);
    }

    if (tableWatcher.afterDeleteDurable) {
      mapping.afterDeleteDurable.push(tableWatcher as any);
    }
  }

  return tableWatcherMap;
};

export const getTableWatchers = <R extends Record = any>() =>
  SourceRepository.get().objects<TableWatcher<R>>('@proteinjs/db/TableWatcher');

/**
 * Hooks around a table's writes. Every hook's trailing `db` is the Db the invoking write made
 * for its hooks — the write's driver, tables and transaction context AND its system mode — so a
 * watcher's own reads and writes carry the authority of the write that fired it: a system write's
 * follow-on runs as system (a background purge with no session user), a request's as its session.
 * The Db hands it to every hook; a watcher never opens a Db of its own for the write's follow-on.
 * Optional in the type so an implementer that ignores it still conforms.
 */
export interface TableWatcher<R extends Record = Record> extends Loadable {
  name(): string;
  table(): Table<R>;
  beforeInsert?<T extends R>(record: Omit<T, keyof R>, db?: Db): Promise<Omit<T, keyof R>>;
  afterInsert?<T extends R>(record: T, db?: Db): Promise<void>;
  beforeUpdate?<T extends R>(record: Partial<T>, qb: QueryBuilder<T>, db?: Db): Promise<Partial<T>>;
  afterUpdate?<T extends R>(recordUpdateCount: number, record: Partial<T>, qb: QueryBuilder<T>, db?: Db): Promise<void>;
  /**
   * Asked before a delete removes anything: `recordsToDelete` are the rows the delete read. After
   * the table's watchers the delete runs, in this order, the rows' column cascades, the rows' own
   * statement, the cascades from the tables that reference the rows and the removal of the rows'
   * search-token rows; the `afterDelete` watchers are asked last.
   *
   * A watcher may refuse the delete by throwing: the delete stops there, having removed nothing.
   * Or it may keep rows out of the delete: it narrows `deleteQb` and takes the rows out of
   * `recordsToDelete`. The statement follows `deleteQb` and every other step follows that list as
   * the watchers left it, so a row kept out of a delete keeps everything that would have gone
   * with it: the records its columns cascade to, the rows that cascade from it and its
   * search-token rows. Both are needed: a row left in the list loses those although the statement
   * spared it, and a row left in the statement is deleted without them.
   */
  beforeDelete?<T extends R>(
    recordsToDelete: T[],
    initialQb: QueryBuilder<T>,
    deleteQb: QueryBuilder<T>,
    db?: Db
  ): Promise<void>;
  afterDelete?<T extends R>(
    recordDeleteCount: number,
    deletedRecords: T[],
    initialQb: QueryBuilder<T>,
    deleteQb: QueryBuilder<T>,
    db?: Db
  ): Promise<void>;
  /**
   * These rows are durably deleted. A delete tells it as soon as the statement that removed the
   * rows is durable, which is earlier than `afterDelete` and holds where `afterDelete` does not:
   *
   * - Outside a transaction: at once after the rows' own statement, BEFORE the delete's cascades,
   *   reverse cascades and `afterDelete` watchers. Any of those that throws leaves the rows deleted
   *   and `afterDelete` unreached; this step has already been told.
   * - Inside a transaction: after the transaction commits, and never when it rolls back
   *   (`Db.runAfterCommit`). `db` then no longer rides that transaction: it has committed.
   *
   * `deletedRecords` are the rows as the `beforeDelete` watchers left them, in a list of the step's
   * own: a change an `afterDelete` watcher makes to the delete's list does not reach it. The step's
   * watchers share that list: read it, never change it. A delete they leave with no row tells
   * nothing. Rows the database removes by age (`Table.deleteRowsOlderThan`) are told to no watcher.
   *
   * It is a telling, not a part of the write: the rows are already gone when it runs, so a throw
   * here is logged with the watcher's name and neither fails the delete nor keeps the table's
   * other watchers from being told.
   */
  afterDeleteDurable?<T extends R>(deletedRecords: T[], db?: Db): Promise<void>;
}
