import type { Column } from '../Table';

/** What a property's value is read as, which says which of an index row's three typed columns holds it. */
export type PropertyIndexType = 'text' | 'number' | 'time';

/** A table's columns by property name, as a function that makes a table of a kind answers them. */
export type PropertyIndexColumns = { [columnPropertyName: string]: Column<any, any> };

/**
 * A column of the row that is copied onto each of its index rows, by its property name. One that
 * a read orders by largest or newest first says `desc`.
 */
export type PropertyIndexInclude = string | { column: string; desc?: boolean };

/**
 * `ColumnOptions.propertyIndex`, declared on a column that holds JSON: the library keeps an index
 * table for the properties inside that column, so rows can be narrowed and ordered by a property
 * that is not a column. Every member is optional.
 *
 * From the declaration the library makes two tables of its own, with the table that declares
 * (`PropertyIndexSchema`): the index table, one row for one property of one row, and the
 * properties table, which says which properties are indexed (`PropertyIndex.add`): a property is
 * indexed for its kind as a whole, whoever the rows of that kind belong to. It keeps a row's
 * index rows in one transaction with the row at every insert, update and delete
 * (`PropertyIndexMaintenance`). A table that declares nothing is written exactly as before.
 *
 * What a declarer has to know:
 *
 * - A statement sent to the driver around `Db` keeps no index rows. One that removes rows, or
 *   changes an indexed property, a row's kind or a column the index rows copy, writes the matching
 *   index rows in the same transaction, or `PropertyIndex.remove` and `add` make them right after.
 * - The kind of table is written twice: where the declaring table's own columns are made and in
 *   `columns`. A declaring table that lets its callers read further scopes hands the same scopes
 *   here, or a read by a property answers fewer rows than its reader may read.
 * - A migration that runs before the schema sync (`Migration.preSchemaSync`) cannot write a
 *   declaring table: its two tables are made by the sync.
 */
export type PropertyIndexDeclaration = {
  /**
   * The column of the same row that says which properties its JSON holds, by its property name.
   * Properties are indexed for one kind at a time, and the table declares an index led by this
   * column, which a fill walks. Where it is a reference to a table of kinds, a delete of a kind's
   * row takes the properties indexed for that kind with it. A table whose rows all hold the same
   * properties names none.
   */
  kind?: string;
  /**
   * The function that makes a table of a kind: handed a table's own columns, it answers them with
   * the record's columns and the kind's (a scoped table's function, or a shared table's, for one).
   * The index table is made through it, so it is a table of that kind, with its columns and its
   * read rule: each column the function adds is copied onto an index row from the row's own
   * column of the same stored name, as the row holds it. Left out, the index table is a plain
   * record table, which a table whose reads are narrowed for a caller (a column's `addToQuery`)
   * may not ask for. The properties table is a plain record table either way.
   */
  columns?: (columns: any) => PropertyIndexColumns;
  /** Columns of the row copied onto each index row, so a read narrows and orders by them from the index alone. */
  include?: PropertyIndexInclude[];
};
