import { Table } from '../Table';

export interface SchemaOperations {
  /**
   * Create every table in `tables`, in the given order. The order is load-bearing: a table whose
   * foreign keys reference another absent table must appear after it — `TableManager` owns that
   * order and hands the set over already sorted by reference, so drivers never re-order. Drivers
   * that support batched DDL (Spanner) apply the whole set as ONE schema-update operation —
   * statements inside a batch apply in order, so the ordering contract is preserved.
   */
  createTables(tables: Table<any>[]): Promise<void>;
  alterTable(table: Table<any>, changes: TableChanges): Promise<void>;

  /**
   * Classify a create/alter DDL error as the backend's "already exists" class — the loser's
   * outcome when two actors concurrently create the same table/index or add the same column and
   * the backend serializes the DDL so the object lands exactly once. Backend-specific (each driver
   * owns its error codes/messages), so it is optional: a driver that does not implement it opts out
   * of {@link TableManager}'s concurrent-reconcile tolerance and keeps the strict rethrow.
   *
   * MUST match on error CLASS (status code + a specific message class), never a loose substring —
   * it decides whether a failure is eligible for verify-then-succeed, and a genuine failure that
   * slipped into this class would be masked. The tolerance is still safe because TableManager
   * re-reads and confirms the intended definition before treating it as success; this predicate is
   * the first gate, not the whole guard.
   */
  isAlreadyExistsError?(error: unknown): boolean;

  /**
   * Classify a drop DDL error as the backend's "not found" class — the loser's outcome when two
   * actors concurrently drop the same index (one its table declares retired) and the backend
   * serializes the DDL so the object leaves exactly once. The drop-side twin of
   * {@link isAlreadyExistsError}, under the same rules: optional (a driver without it keeps the
   * strict rethrow for its drops), matched on error CLASS and never a loose substring, and only the
   * first gate — {@link TableManager} re-reads the live schema and confirms the intended definition
   * (the index gone, nothing else outstanding) before treating the failure as success.
   */
  isAlreadyAbsentError?(error: unknown): boolean;
}

interface Index {
  name?: string;
  columns: string | string[];
  unique?: boolean;
  /** The columns of `columns`, by their stored names, that the index stores largest first (`Table.indexes`). */
  desc?: string[];
}

/** A standing index as a schema reader reads it: its columns in their order, and which of them it stores largest first. */
export type ExistingIndex = { columns: string[]; desc: string[] };

interface ForeignKey {
  table: string; // table that is referenced
  column: string; // column that is referenced
  referencedByColumn: string; // column the constraint is applied to
}

/**
 * A type change a driver must make or refuse: the live type is NARROWER than declared (the widening
 * a driver may do in place) or a DIFFERENT type. A live type wider than declared is never one of
 * these — it is left as it stands ({@link ToleratedColumnDifference}).
 */
export interface ColumnTypeChange {
  name: string;
  newType: string;
  /** The column's current type in the live schema — lets drivers distinguish legal in-place changes (e.g. Spanner STRING widening) from impossible ones. */
  oldType: string;
  /**
   * Whether the column is nullable in the live schema. A backend whose in-place type change
   * restates the whole column definition (Spanner's ALTER COLUMN) restates THIS, never the
   * declared nullability: a nullability the declaration differs on is left as it stands
   * ({@link ToleratedColumnDifference}), so a widening never tightens or relaxes it on the side.
   */
  nullable: boolean;
}

/**
 * A difference between a declared column and its live column that the schema sync LEAVES AS IT
 * STANDS. The schema only moves forward: a build whose declaration asks for less than the live
 * column already gives — an older build serving after a rollback, before the next release re-runs
 * its migrations — must boot and serve, so the sync never narrows a column, never tightens or
 * relaxes its nullability, and never fails on a live schema that is a superset of what it declares.
 * `TableManager` names each once per sync and continues; none reaches a driver as a change.
 * - `wider-type`: the live type is a wider width of the declared type's family (a live STRING(MAX)
 *   where STRING(500) is declared) — every value the build writes fits; noted at info.
 * - `nullable`: the live column is NULLABLE where NOT NULL is declared — the build writes values
 *   and never a null; noted at info.
 * - `not-null`: the live column is NOT NULL where NULLABLE is declared — a null the build writes
 *   fails at that write, a runtime fact for the operator, never a boot failure; noted at warn.
 */
export type ToleratedColumnDifference =
  | { name: string; difference: 'wider-type'; declaredType: string; physicalType: string }
  | { name: string; difference: 'nullable' }
  | { name: string; difference: 'not-null' };

/**
 * The age-out a live table carries ({@link Table.deleteRowsOlderThan}), as its database reports it:
 * the column's stored name and the days, or `unread`, the database's own text for an age-out this
 * library cannot read as that pair (it is then never taken as equal to a declaration).
 */
export type LiveDeleteRowsOlderThan = { column: string; days: number } | { unread: string };

export interface TableChanges {
  /**
   * The age-out to ADD, by its column's STORED name: present only when the table declares one and
   * the live table carries none (a table that stood before its declaration; a database restored
   * from a backup). The one change the sync ever makes to a table's age-out.
   */
  deleteRowsOlderThanToAdd?: { column: string; days: number };
  /**
   * Never a change: a live age-out that is not the declared one, LEFT AS IT STANDS for the
   * operator's eyes. A start neither replaces nor removes a standing age-out, so a build rolled
   * back to, or an older build starting beside a newer one, never changes the column or the days
   * of one that stands; a migration does. A start still ADDS a declared age-out to a table that
   * carries none, an older build's start included (`Table.deleteRowsOlderThan`, on stopping one).
   */
  deleteRowsOlderThanLeftAsItStands?: { declared: { column: string; days: number }; live: LiveDeleteRowsOlderThan };
  columnsToCreate: string[];
  columnsToRename: string[];
  columnsToAlter: string[];
  columnTypeChanges: ColumnTypeChange[];
  /** Never a change: what the sync leaves as it stands, for the operator's eyes. */
  toleratedColumnDifferences: ToleratedColumnDifference[];
  columnsWithForeignKeysToCreate: string[];
  foreignKeysToCreate: ForeignKey[];
  columnsWithForeignKeysToDrop: string[];
  foreignKeysToDrop: ForeignKey[];
  columnsWithUniqueConstraintsToCreate: string[];
  columnsWithUniqueConstraintsToDrop: string[];
  indexesToCreate: Index[];
  indexesToDrop: Index[];
}
