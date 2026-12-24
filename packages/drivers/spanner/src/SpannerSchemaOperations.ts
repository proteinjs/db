import { Logger } from '@proteinjs/logger';
import {
  Table,
  SchemaOperations,
  TableChanges,
  ColumnTypeChange,
  StatementFactory,
  AlterTableParams,
  StatementUtil,
} from '@proteinjs/db';
import { SpannerDriver } from './SpannerDriver';
import { SpannerColumnTypeFactory } from './SpannerColumnTypeFactory';

const getEnvVar = (key: string): string | undefined =>
  typeof process !== 'undefined' && process.env ? process.env[key] : undefined;

export class SpannerSchemaOperations implements SchemaOperations {
  private logger = new Logger({ name: this.constructor.name, logLevel: getEnvVar('DB_LOG_LEVEL') as any });

  constructor(private spannerDriver: SpannerDriver) {}

  /**
   * Classify a schema-update error as Spanner's "already exists" class — the loser's outcome when
   * two actors concurrently create the same table/index or add the same column and the backend
   * serializes the DDL so it lands exactly once. {@link TableManager} calls this to decide whether
   * a create/alter failure is eligible for verify-then-succeed (it still re-reads the live schema
   * and confirms the intended definition before treating it as success).
   *
   * Matched on gRPC status CODE and a specific MESSAGE class — never a loose substring:
   * - code ∈ { ALREADY_EXISTS (6), FAILED_PRECONDITION (9) }. Cloud Spanner has surfaced the
   *   duplicate-object errors under both across backends/versions; the emulator returns 9
   *   ("Duplicate name in schema: <obj>" for a table/index, "Duplicate column name <table>.<col>"
   *   for a column — verified against the emulator image, 2026-08). Gating on this two-code family
   *   rather than code 9 alone keeps OTHER FAILED_PRECONDITION errors — a stranded read-write
   *   transaction ("a concurrent schema change operation or read-write transaction is already in
   *   progress"), a unique-index backfill uniqueness violation — out of the class.
   * - message ∈ the duplicate/already-exists phrasings. This is the discriminator that keeps
   *   unrelated code-9 errors out, so it is deliberately specific (e.g. "already in progress" does
   *   NOT contain "already exists" and is not matched).
   *
   * - ONE more class, under its own code: INVALID_ARGUMENT (3) naming a ROW DELETION POLICY that
   *   already stands ("Cannot create ROW DELETION POLICY because there is already one on column
   *   named <col> in table <table>." — verified against the emulator image, 2026-11): the loser of
   *   two actors adding the age-out a table declares (`Table.deleteRowsOlderThan`). No other
   *   message under code 3 matches — INVALID_ARGUMENT is every malformed statement's code.
   *
   * The reconcile layer's own errors (unsupported type change, column rename) are plain Errors
   * with no `code` and never match.
   */
  isAlreadyExistsError(error: unknown): boolean {
    const code = (error as { code?: number } | undefined)?.code;
    const message = String((error as { message?: unknown } | undefined)?.message ?? '');
    if (code === 3) {
      return /Cannot create ROW DELETION POLICY because there is already one/i.test(message);
    }

    if (code !== 6 && code !== 9) {
      return false;
    }

    return (
      /Duplicate column name/i.test(message) ||
      /Duplicate name in schema/i.test(message) ||
      /already exists/i.test(message)
    );
  }

  /**
   * Classify a schema-update error as Spanner's "index not found" class — the loser's outcome when
   * two actors concurrently drop the same index (one its table declares retired) and the backend
   * serializes the DDL so it leaves exactly once. The drop-side twin of
   * {@link isAlreadyExistsError}, under its rules — matched on gRPC status CODE and a specific
   * MESSAGE class, never a loose substring:
   * - code = NOT_FOUND (5): the status a DROP of a missing object answers with (verified against
   *   the emulator image, 2026-11).
   * - message names a missing INDEX ("Index not found: <name>"). A missing table or column under
   *   the same code is never ours to tolerate — the sync drops neither — and stays out.
   *
   * The reconcile layer's own errors are plain Errors with no `code` and never match.
   */
  isAlreadyAbsentError(error: unknown): boolean {
    const code = (error as { code?: number } | undefined)?.code;
    if (code !== 5) {
      return false;
    }

    const message = String((error as { message?: unknown } | undefined)?.message ?? '');
    return /Index not found/i.test(message);
  }

  /**
   * Create every table in `tables` — each table's `CREATE TABLE` plus all of its `CREATE INDEX`
   * statements, concatenated across tables in the given order — as ONE schema-update operation.
   * `UpdateDatabaseDdl` applies the batch in order, so a table whose foreign keys reference an
   * earlier table in the list resolves against it, exactly as it did when the statements ran
   * serially.
   */
  async createTables(tables: Table<any>[]) {
    const statements: string[] = [];
    for (const table of tables) {
      statements.push(...this.createTableStatements(table));
    }

    if (statements.length === 0) {
      return;
    }

    await this.spannerDriver.runUpdateSchema(statements);
  }

  async alterTable(table: Table<any>, tableChanges: TableChanges) {
    const alterParams: AlterTableParams = {
      tableName: table.name,
      columnsToAdd: [],
      foreignKeysToDrop: [],
      foreignKeysToAdd: [],
      columnRenames: [],
    };
    const indexesToDrop = tableChanges.indexesToDrop;
    const indexesToAdd = tableChanges.indexesToCreate;
    for (const columnPropertyName of tableChanges.columnsToCreate) {
      const column = table.columns[columnPropertyName];
      const columnType = new SpannerColumnTypeFactory().getType(column);
      alterParams.columnsToAdd?.push({ name: column.name, type: columnType, nullable: column.options?.nullable });
      this.logger.info({ message: `[${table.name}] Creating column: ${column.name} (${column.constructor.name})` });
      if (column.options?.unique?.unique && tableChanges.columnsWithUniqueConstraintsToCreate.includes(column.name)) {
        indexesToAdd.push({ name: column.options.unique.indexName, columns: column.name, unique: true });
        this.logger.info({ message: `[${table.name}.${column.name}] Adding unique constraint` });
      }

      if (column.options?.references && tableChanges.columnsWithForeignKeysToCreate.includes(column.name)) {
        alterParams.foreignKeysToAdd?.push({
          table: column.options.references.table,
          column: 'id',
          referencedByColumn: column.name,
        });
        this.logger.info({
          message: `[${table.name}.${column.name}] Adding foreign key -> ${column.options.references.table}.id`,
        });
      }
    }

    for (const columnName of tableChanges.columnsWithUniqueConstraintsToDrop) {
      indexesToDrop.push({ columns: columnName, unique: true });
      this.logger.info({ message: `[${table.name}.${columnName}] Dropping unique constraint` });
    }

    for (const foreignKey of tableChanges.foreignKeysToDrop) {
      alterParams.foreignKeysToDrop?.push(foreignKey);
      this.logger.info({
        message: `[${table.name}.${foreignKey.referencedByColumn}] Dropping foreign key -> ${foreignKey.table}.${foreignKey.column}`,
      });
    }

    const wideningStatements: string[] = [];
    for (const columnTypeChange of tableChanges.columnTypeChanges) {
      const wideningStatement = this.stringWideningStatement(table, columnTypeChange);
      if (!wideningStatement) {
        const errorMessage = `[${table.name}.${columnTypeChange.name}] Unable to change column types in Spanner (only STRING widening is supported in place). Attempted to change type from: ${columnTypeChange.oldType} to: ${columnTypeChange.newType}`;
        this.logger.error({ message: errorMessage });
        throw new Error(errorMessage);
      }
      this.logger.info({
        message: `[${table.name}.${columnTypeChange.name}] Widening column: ${columnTypeChange.oldType} -> ${columnTypeChange.newType}`,
      });
      wideningStatements.push(wideningStatement);
    }

    for (const columnPropertyName of tableChanges.columnsToRename) {
      const column = table.columns[columnPropertyName];
      const errorMessage = `[${table.name}.${column.oldName}] Unable to rename columns in Spanner. Attempted to perform rename: ${column.oldName} -> ${column.name}`;
      this.logger.error({ message: errorMessage });
      throw new Error(errorMessage);
    }

    // One schema-update operation for the whole alter pass, preserving the statement order the
    // serial version applied: alters (add column / drop+add FK), STRING widenings, index drops,
    // index creates; the table's age-out last, so the column it reads is there when it is written.
    const statements: string[] = new StatementFactory()
      .alterTable(alterParams)
      .map((alterStatement) => alterStatement.sql);
    statements.push(...wideningStatements);

    for (const index of tableChanges.indexesToDrop) {
      this.logger.info({
        message: `[${table.name}] Dropping index: ${index.name} (${typeof index.columns === 'string' ? index.columns : index.columns.join(', ')})`,
      });
      statements.push(new StatementFactory().dropIndex(index, table.name).sql);
    }

    for (const index of tableChanges.indexesToCreate) {
      const indexName = StatementUtil.getIndexName(table.name, index);
      this.logger.info({
        message: `[${table.name}] Creating index: ${indexName} (${typeof index.columns === 'string' ? index.columns : index.columns.join(', ')})`,
      });
      statements.push(new StatementFactory().createIndex(index, table.name).sql);
    }

    if (tableChanges.deleteRowsOlderThanToAdd) {
      // ADD only: Spanner refuses it beside a standing policy, and a standing policy is never the
      // sync's to replace or drop (`TableChanges.deleteRowsOlderThanLeftAsItStands`).
      const { column, days } = tableChanges.deleteRowsOlderThanToAdd;
      statements.push(`ALTER TABLE \`${table.name}\` ADD ROW DELETION POLICY (${this.olderThan(column, days)})`);
    }

    if (statements.length === 0) {
      return;
    }

    await this.spannerDriver.runUpdateSchema(statements);
  }

  private createTableStatements(table: Table<any>): string[] {
    const indexes: { name?: string; columns: string[]; unique?: boolean; desc?: string[] }[] = [];
    for (const { name, columns, unique, desc } of table.indexes) {
      indexes.push({
        name,
        columns: columns.map((x) => table.columns[x as string]!.name),
        unique,
        // The columns the index stores largest first, by their stored names (`Table.indexes`).
        ...(desc && desc.length > 0 ? { desc: desc.map((x) => table.columns[x as string]!.name) } : {}),
      });
    }

    const serializedColumns: { name: string; type: string; nullable?: boolean }[] = [];
    const foreignKeys: { table: string; column: string; referencedByColumn: string }[] = [];
    for (const columnPropertyName in table.columns) {
      const column = table.columns[columnPropertyName];
      const columnType = new SpannerColumnTypeFactory().getType(column);
      serializedColumns.push({ name: column.name, type: columnType, nullable: column.options?.nullable });
      this.logger.info({ message: `[${table.name}] Creating column: ${column.name} (${column.constructor.name})` });
      if (column.options?.unique?.unique) {
        indexes.push({
          name: column.options.unique.indexName,
          // the column object in hand IS the unique column — indexing table.columns by
          // column NAME assumed property name == column name (crashes for any column
          // whose property differs, e.g. jobTitle -> job_title)
          columns: [column.name],
          unique: true,
        });
        this.logger.info({ message: `[${table.name}.${column.name}] Adding unique constraint` });
      }

      if (column.options?.references) {
        foreignKeys.push({ table: column.options.references.table, column: 'id', referencedByColumn: column.name });
        this.logger.info({
          message: `[${table.name}.${column.name}] Adding foreign key -> ${column.options.references.table}.id`,
        });
      }
    }

    const statements = [
      new StatementFactory().createTable(table.name, serializedColumns, 'id', foreignKeys).sql +
        this.rowDeletionPolicyClause(table),
    ];
    for (const index of indexes) {
      const indexName = StatementUtil.getIndexName(table.name, index);
      this.logger.info({
        message: `[${table.name}] Creating index: ${indexName} (${index.columns.join(', ')})`,
      });
      statements.push(new StatementFactory().createIndex(index, table.name).sql);
    }

    return statements;
  }

  /**
   * The clause that ends the `CREATE TABLE` of a table that declares an age-out
   * (`Table.deleteRowsOlderThan`), so the table is never without it; empty for every other table.
   * Spanner's own form: `CREATE TABLE … ) PRIMARY KEY (…), ROW DELETION POLICY (OLDER_THAN(col, INTERVAL n DAY))`.
   */
  private rowDeletionPolicyClause(table: Table<any>): string {
    const declared = table.deleteRowsOlderThan;
    if (declared === undefined) {
      return '';
    }

    const columnName = table.columns[declared.column]!.name;
    this.logger.info({
      message: `[${table.name}] Rows the database deletes by age: ${columnName} older than ${declared.days} days`,
    });
    return `, ROW DELETION POLICY (${this.olderThan(columnName, declared.days)})`;
  }

  /** The policy's expression, the same text at a create and at an add. */
  private olderThan(columnName: string, days: number): string {
    return `OLDER_THAN(\`${columnName}\`, INTERVAL ${days} DAY)`;
  }

  /**
   * Spanner supports exactly one in-place column type change: widening a `STRING(n)` to a larger
   * `STRING(m)` or `STRING(MAX)`. Returns the `ALTER COLUMN` statement when `change` is such a
   * widening, or `null` for any other type change. Spanner's `ALTER COLUMN` replaces the full
   * column definition, so nullability is restated from the LIVE column (`change.nullable`), never
   * the declared one: a nullability the declaration differs on is left as it stands by the sync,
   * and a widening must not tighten or relax it on the side.
   */
  private stringWideningStatement(table: Table<any>, change: ColumnTypeChange): string | null {
    const parseStringLength = (type: string): number | 'MAX' | null => {
      const match = /^STRING\((\d+|MAX)\)$/.exec(type);
      if (!match) {
        return null;
      }
      return match[1] === 'MAX' ? 'MAX' : Number(match[1]);
    };
    const oldLength = parseStringLength(change.oldType);
    const newLength = parseStringLength(change.newType);
    const isWidening =
      oldLength !== null && newLength !== null && oldLength !== 'MAX' && (newLength === 'MAX' || newLength > oldLength);
    if (!isWidening) {
      return null;
    }

    const notNull = change.nullable ? '' : ' NOT NULL';
    return `ALTER TABLE \`${table.name}\` ALTER COLUMN \`${change.name}\` ${change.newType}${notNull}`;
  }
}
