import { Logger } from '@proteinjs/logger';
import { isInstanceOf } from '@proteinjs/util';
import { QueryBuilder, StatementUtil } from '@proteinjs/db-query';
import { Column, Table, getColumnPropertyName, getTables } from '../Table';
import { LiveDeleteRowsOlderThan, ExistingIndex, SchemaOperations, TableChanges } from './SchemaOperations';
import { SchemaMetadata } from './SchemaMetadata';
import { DbDriver } from '../Db';
import { DateColumn, DateTimeColumn, DynamicReferenceColumn, DynamicReferenceTableNameColumn } from '../Columns';
import { StatementConfigFactory } from '../StatementConfigFactory';
import { EncryptedColumns } from '../encryption/EncryptedColumns';
import { findDbEncryptionConfig } from '../encryption/DbEncryptionConfig';
import { PropertyIndexDeclarationError, PropertyIndexSchema } from '../propertyIndex/PropertyIndexSchema';

/**
 * Thrown by the pre-sync duplicate check when a unique index is about to be added to an existing
 * table whose data already violates it. Without the preflight the backend's index backfill fails
 * with an opaque driver error mid-boot; this names the table, the columns, and sample offending
 * values so the operator can resolve the duplicates and boot again.
 */
export class DuplicateValuesForUniqueIndexError extends Error {
  constructor(tableName: string, columnNames: string[], duplicateValues: unknown[]) {
    super(
      `(${tableName}) Cannot create a unique index on (${columnNames.join(', ')}): existing rows hold duplicate ` +
        `values. Resolve the duplicates, then boot again. Duplicate values (up to ` +
        `${DuplicateValuesForUniqueIndexError.MAX_REPORTED_VALUES} shown): ${JSON.stringify(duplicateValues)}`
    );
    this.name = 'DuplicateValuesForUniqueIndexError';
    // ES5 down-leveled `extends Error` loses the subclass prototype — restore it so
    // `instanceof DuplicateValuesForUniqueIndexError` holds for catchers.
    Object.setPrototypeOf(this, DuplicateValuesForUniqueIndexError.prototype);
  }

  static readonly MAX_REPORTED_VALUES = 20;
}

const getEnvVar = (key: string): string | undefined =>
  typeof process !== 'undefined' && process.env ? process.env[key] : undefined;

export interface ColumnTypeFactory {
  getType(column: Column<any, any>): string;
}

export class TableManager {
  /**
   * Bounded verification re-reads for {@link reconcileConcurrentSchemaChange}: an already-exists
   * DDL error proves the conflicting schema change COMMITTED, but INFORMATION_SCHEMA on this
   * connection can briefly lag that commit — 5 × 200ms rides out the propagation without letting
   * a genuine conflict stall for more than ~1s.
   */
  private static readonly RECONCILE_VERIFY_ATTEMPTS = 5;
  private static readonly RECONCILE_VERIFY_RETRY_DELAY_MS = 200;
  private logger = new Logger({ name: this.constructor.name, logLevel: getEnvVar('DB_LOG_LEVEL') as any });
  private dbDriver: DbDriver;
  public columnTypeFactory: ColumnTypeFactory;
  public schemaOperations: SchemaOperations;
  public schemaMetadata: SchemaMetadata;
  /** Whether the driver's package said what a property index rests on ({@link keepingPropertyIndexes}). */
  private keepsPropertyIndexes = false;

  constructor(
    dbDriver: DbDriver,
    columnTypeFactory: ColumnTypeFactory,
    schemaOperations: SchemaOperations,
    schemaMetadata?: SchemaMetadata
  ) {
    this.dbDriver = dbDriver;
    this.columnTypeFactory = columnTypeFactory;
    this.schemaOperations = schemaOperations;
    this.schemaMetadata = schemaMetadata ? schemaMetadata : new SchemaMetadata(dbDriver);
  }

  /**
   * Said by a driver's own package, where it builds its table manager: the transactions this
   * driver runs are serializable, and one the database aborts is run again from the start of its
   * body. A property index (`ColumnOptions.propertyIndex`) rests on both: a row and its index rows
   * are written in one transaction, and they keep one order only then. Where it was never said, a
   * table that declares a property index is refused at load ({@link validatePropertyIndex}).
   *
   * It says something of the driver's transactions and nothing else: no driver is asked which it
   * is, and a driver whose package cannot say it loads every table that declares none.
   */
  keepingPropertyIndexes(): this {
    this.keepsPropertyIndexes = true;
    return this;
  }

  async tableExists(table: Table<any>) {
    return await this.schemaMetadata.tableExists(table);
  }

  /**
   * Reconcile every registered table with the live schema. Absent tables are created as ONE
   * batch (a single schema-update operation on drivers that support it — the prod-boot win),
   * ordered by their foreign-key references ({@link orderByReferences}) so each table's foreign
   * keys resolve against tables created before it — the registry's enumeration order carries no
   * such guarantee; existing tables are altered individually after, so an alter that adds a
   * foreign key to a just-created table sees it live.
   */
  async loadTables(): Promise<void> {
    const tables = this.prepareTablesForLoad(getTables());
    const absentTables: Table<any>[] = [];
    const existingTables: Table<any>[] = [];
    for (const table of tables) {
      this.validateDynamicReferenceColumns(table);
      this.validateRetiredIndexes(table);
      this.validateIndexOrders(table);
      this.validateDeleteRowsOlderThan(table);
      this.validatePropertyIndex(table);
      if (await this.tableExists(table)) {
        existingTables.push(table);
      } else {
        absentTables.push(table);
      }
    }

    if (absentTables.length > 0) {
      const tablesToCreate = this.orderByReferences(absentTables);
      this.logger.info({ message: `Creating tables: ${tablesToCreate.map((table) => table.name).join(', ')}` });
      try {
        await this.schemaOperations.createTables(tablesToCreate);
      } catch (error) {
        await this.reconcileConcurrentSchemaChange(tablesToCreate, error);
      }
      this.logger.info({ message: `Finished creating ${tablesToCreate.length} tables` });
    }

    for (const table of existingTables) {
      await this.alterTableIfChanged(table);
    }
  }

  async loadTable(table: Table<any>): Promise<void> {
    for (const preparedTable of this.prepareTablesForLoad([table])) {
      await this.loadSingleTable(preparedTable);
    }
  }

  private async loadSingleTable(table: Table<any>): Promise<void> {
    this.validateDynamicReferenceColumns(table);
    this.validateRetiredIndexes(table);
    this.validateIndexOrders(table);
    this.validateDeleteRowsOlderThan(table);
    this.validatePropertyIndex(table);

    if (await this.tableExists(table)) {
      await this.alterTableIfChanged(table);
    } else {
      this.logger.info({ message: `Creating table: ${table.name}` });
      try {
        await this.schemaOperations.createTables([table]);
      } catch (error) {
        await this.reconcileConcurrentSchemaChange([table], error);
      }
      this.logger.info({ message: `Finished creating table: ${table.name}` });
    }
  }

  /**
   * Column-encryption schema pass (`ColumnOptions.encrypted`): validate declarations,
   * inject the derived companion columns, and append each table's derived search-token
   * table so it is created/altered alongside its base table. When the deployment turns on
   * `requireEncryptedDeclarations` (or `DB_REQUIRE_ENCRYPTED_DECLARATIONS=true`), every
   * text-holding column must declare `encrypted` — registration fails loudly here otherwise.
   *
   * The property-index pass (`ColumnOptions.propertyIndex`) runs at the same place: a
   * declaration is validated, refused by name before any schema is read, and its two tables are
   * appended so they are created/altered alongside the table that declares.
   */
  private prepareTablesForLoad(tables: Table<any>[]): Table<any>[] {
    const encryptedColumns = new EncryptedColumns();
    const propertyIndexSchema = new PropertyIndexSchema();
    const requireDeclarations = this.requireEncryptedDeclarations();
    const prepared: Table<any>[] = [];
    for (const table of tables) {
      encryptedColumns.ensureSchema(table);
      if (requireDeclarations) {
        encryptedColumns.validateDeclarations(table);
      }
      prepared.push(table);
      const tokenTable = encryptedColumns.tokenTableFor(table);
      if (tokenTable) {
        prepared.push(tokenTable);
      }
      prepared.push(...propertyIndexSchema.derivedTablesOf(table));
    }

    return prepared;
  }

  /**
   * The order to create `tables` in: every table after the tables its foreign keys reference
   * (`ColumnOptions.references`), so each foreign key a CREATE declares resolves against a table
   * already created — one statement batch or one statement at a time alike. Tables are grouped by
   * rank (0: references no other table in the set; otherwise one more than the highest rank it
   * references) and keep their given order within a rank, so a deterministic input gives a
   * deterministic output. A reference to the table itself, or to a table outside the set (already
   * created, or not registered), does not constrain the order. A cycle of references cannot be
   * created in any order: it is refused, naming the cycle and every table it blocks.
   */
  private orderByReferences(tables: Table<any>[]): Table<any>[] {
    const tableNames = new Set(tables.map((table) => table.name));
    const referencedTables = new Map<string, string[]>();
    for (const table of tables) {
      const referenced = new Set<string>();
      for (const column of Object.values(table.columns)) {
        const referencedTable = column.options?.references?.table;
        if (referencedTable && referencedTable !== table.name && tableNames.has(referencedTable)) {
          referenced.add(referencedTable);
        }
      }
      referencedTables.set(table.name, Array.from(referenced));
    }

    const ordered: Table<any>[] = [];
    const created = new Set<string>();
    let remaining = tables;
    while (remaining.length > 0) {
      // One rank: every remaining table whose references were all created by EARLIER ranks.
      const rank = remaining.filter((table) => referencedTables.get(table.name)!.every((name) => created.has(name)));
      if (rank.length === 0) {
        throw new Error(this.referenceCycleMessage(remaining, referencedTables));
      }

      ordered.push(...rank);
      rank.forEach((table) => created.add(table.name));
      remaining = remaining.filter((table) => !created.has(table.name));
    }

    return ordered;
  }

  /**
   * Every table in `blocked` references another table in `blocked`, so walking those references
   * from any of them must revisit a table: the walk from the first yields one cycle to name.
   */
  private referenceCycleMessage(blocked: Table<any>[], referencedTables: Map<string, string[]>): string {
    const blockedNames = blocked.map((table) => table.name);
    const walk: string[] = [];
    let current = blockedNames[0];
    while (!walk.includes(current)) {
      walk.push(current);
      current = referencedTables.get(current)!.find((name) => blockedNames.includes(name))!;
    }

    const cycle = [...walk.slice(walk.indexOf(current)), current];
    return (
      `Cannot create tables whose foreign keys form a cycle: ${cycle.join(' -> ')}. A foreign key can only ` +
      `reference a table created before it, so no creation order exists — declare one of these references ` +
      `once the tables exist (an alter adds it). Tables it blocks: ${blockedNames.join(', ')}`
    );
  }

  private requireEncryptedDeclarations(): boolean {
    if (getEnvVar('DB_REQUIRE_ENCRYPTED_DECLARATIONS') === 'true') {
      return true;
    }

    return !!findDbEncryptionConfig()?.requireEncryptedDeclarations;
  }

  private async alterTableIfChanged(table: Table<any>): Promise<void> {
    const tableChanges = await this.getTableChanges(table);
    this.noteToleratedDifferences(table, tableChanges);
    this.noteRetiredIndexDrops(table, tableChanges);
    this.noteDeleteRowsOlderThan(table, tableChanges);
    if (this.shouldAlterTable(tableChanges)) {
      await this.preflightUniqueIndexAdditions(table, tableChanges);
      this.logger.info({ message: `Altering table: ${table.name}` });
      try {
        await this.schemaOperations.alterTable(table, tableChanges);
      } catch (error) {
        await this.reconcileConcurrentSchemaChange([table], error);
      }
      this.logger.info({ message: `Finished altering table: ${table.name}` });
    }
  }

  /**
   * Reconcile a create/alter DDL failure against a concurrent schema change, closing the
   * check-then-act race in loadTable/loadTables.
   *
   * On a schema-changing release the migration Job, booting pods, and multiple replicas all run
   * Db.init -> loadTables at once. Reconcile is check-then-act (read INFORMATION_SCHEMA -> decide
   * create/alter -> apply DDL): two actors can both observe the same column/table as absent and
   * both issue the CREATE/ALTER. The backend serializes DDL so the object lands EXACTLY once, but
   * the loser's operation fails with an already-exists / duplicate-name error. Before this
   * reconcile that error propagated out of Db.init — a booting pod with no unhandledRejection
   * handler exited (CrashLoopBackOff) and the migration Job exited 1 (a spurious migration-gate
   * failure). The drop side is the same race mirrored: two actors both observe an index the table
   * declares retired and both issue the DROP; the loser's fails with the backend's not-found error.
   *
   * This is NOT a blanket swallow (that would mask real schema failures). Two independent gates
   * must BOTH pass before a failure is treated as success:
   *  1. CLASS — the driver's schema layer, which owns the backend's error codes/messages, must
   *     classify the error as the already-exists class ({@link SchemaOperations.isAlreadyExistsError})
   *     or, for a drop, the already-absent class ({@link SchemaOperations.isAlreadyAbsentError}).
   *     A driver that does not implement a classifier always rethrows here.
   *  2. INTENDED DEFINITION — a re-read of the live schema (the same metadata-backed detection
   *     getTableChanges uses) must confirm every table now exists AND has no remaining changes of
   *     the kind we attempted. A concurrent actor applying our EXACT change satisfies this; a
   *     genuine conflict (e.g. the column landed with a different type, so a column-type change is
   *     still outstanding) does not. The re-read is resilient to brief schema propagation — see
   *     {@link verifyIntendedDefinition} for the bounded retry that prevents a momentarily-stale
   *     INFORMATION_SCHEMA read from false-negativing into the very crash this closes.
   * If either gate fails, the ORIGINAL error propagates unchanged. Because every actor runs this
   * same reconcile, it closes all three windows: migration-Job-vs-pod, pod-vs-pod, and
   * multi-replica boot.
   *
   * OBSERVABILITY: this path is reached ONLY from the create/alter catch (the no-error happy path
   * never calls it). Every outcome that reaches the intended-definition gate is logged LOUDLY at
   * WARN — tolerance fired (treated as applied) OR the re-read failed (genuine conflict / still
   * absent, re-throwing) — so an unexpected activation is visible in prod logs rather than silent.
   * Each of those lines carries the ERROR itself (`obj.error`), never text copied out of it: the
   * backend words a schema error itself and can quote row data in it (a failed backfill names the
   * duplicate key), and only an error OBJECT can be recognized by the logger as one its driver
   * marked to print as a status and a sentence (`LogLineErrors`).
   */
  private async reconcileConcurrentSchemaChange(tables: Table<any>[], error: unknown): Promise<void> {
    const errorClass = this.concurrentErrorClass(error);
    if (!errorClass) {
      throw error;
    }

    const tableNames = tables.map((table) => table.name).join(', ');

    for (const table of tables) {
      await this.verifyIntendedDefinition(table, tableNames, error, errorClass);
    }

    this.logger.warn({
      message: `[schema reconcile] tolerated concurrent ${errorClass} for table(s) '${tableNames}' — re-read verified the object present with the intended definition, treating as applied (a concurrent actor won the race).`,
      obj: { error },
    });
  }

  /**
   * The concurrent-race class a driver puts `error` in, named as the backend names it: ALREADY_EXISTS
   * for the loser of a concurrent create or add, NOT_FOUND for the loser of a concurrent drop;
   * undefined for any other error (or a driver with no classifier), which propagates unchanged.
   */
  private concurrentErrorClass(error: unknown): 'ALREADY_EXISTS' | 'NOT_FOUND' | undefined {
    if (this.schemaOperations.isAlreadyExistsError?.(error)) {
      return 'ALREADY_EXISTS';
    }

    if (this.schemaOperations.isAlreadyAbsentError?.(error)) {
      return 'NOT_FOUND';
    }

    return undefined;
  }

  /**
   * Re-read the live schema until `table` is present with the intended definition, retrying a
   * BOUNDED number of times ({@link RECONCILE_VERIFY_ATTEMPTS} × {@link RECONCILE_VERIFY_RETRY_DELAY_MS}).
   *
   * The already-exists error means the conflicting DDL has COMMITTED — the object exists — but
   * INFORMATION_SCHEMA on this connection can briefly lag that commit, and a single point-in-time
   * read that misses it would false-negative into a re-throw, reintroducing the exact boot crash
   * this reconcile closes. So the re-read's job is (a) to wait out momentary invisibility and
   * (b) to verify the DEFINITION matches intent. A momentary stale read resolves via retry into
   * success; only a definition still absent or mismatched after every attempt is a genuine
   * conflict — logged at WARN, then the ORIGINAL error re-throws.
   */
  private async verifyIntendedDefinition(
    table: Table<any>,
    tableNames: string,
    error: unknown,
    errorClass: 'ALREADY_EXISTS' | 'NOT_FOUND'
  ): Promise<void> {
    let remainingChanges: TableChanges | undefined;
    for (let attempt = 1; attempt <= TableManager.RECONCILE_VERIFY_ATTEMPTS; attempt++) {
      if (attempt > 1) {
        await this.delay(TableManager.RECONCILE_VERIFY_RETRY_DELAY_MS);
      }

      if (!(await this.tableExists(table))) {
        remainingChanges = undefined;
        continue;
      }

      remainingChanges = await this.getTableChanges(table);
      if (!this.shouldAlterTable(remainingChanges)) {
        return; // verified: present with the intended definition
      }
    }

    if (!remainingChanges) {
      // Still absent after every re-read — not the concurrent-winner case; surface the original
      // error rather than masking it.
      this.logger.warn({
        message: `[schema reconcile] caught ${errorClass} for table(s) '${tableNames}' but '${table.name}' is still absent after ${TableManager.RECONCILE_VERIFY_ATTEMPTS} re-reads — NOT a concurrent apply; re-throwing.`,
        obj: { error },
      });
      throw error;
    }

    // The object exists but the live schema still differs from the intended definition, so a
    // concurrent actor did NOT apply our exact change (a genuine conflict). Propagate.
    this.logger.warn({
      message: `[schema reconcile] caught ${errorClass} for table '${table.name}' but the live schema does NOT match the intended definition after ${TableManager.RECONCILE_VERIFY_ATTEMPTS} re-reads (genuine conflict) — re-throwing.`,
      obj: { remainingChanges, error },
    });
    throw error;
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * A name declared both as an index of the table and as one it retired is a contradiction the
   * sync could only resolve by dropping what it just created, every boot — refused by name before
   * any schema is read. The declared names are read as the drivers spell them: a declared `name`,
   * else the derived one, for the table's indexes and for each column's unique index.
   */
  private validateRetiredIndexes(table: Table<any>): void {
    const declaredNames = this.declaredIndexNames(table);
    const contradictions = table.retiredIndexes.filter((name) => declaredNames.has(name));
    if (contradictions.length === 0) {
      return;
    }

    throw new Error(
      `(${table.name}) An index cannot be both declared and retired: ${contradictions.join(', ')}. Remove it from ` +
        `\`indexes\` to retire it, or from \`retiredIndexes\` to keep it`
    );
  }

  /**
   * An index that says which of its columns it stores largest first (`Table.indexes`, `desc`) is
   * refused by name before any schema is read where the sync could not keep it true: a column
   * named that is none of the index's own, and a driver whose metadata reader does not read the
   * order a standing index stores its columns in (it has no {@link SchemaMetadata.getExistingIndexes}),
   * where the declared index would look changed, and be made again, at every start. An index
   * that names none asks nothing more of any driver.
   */
  private validateIndexOrders(table: Table<any>): void {
    for (const index of table.indexes) {
      const largestFirst = (index.desc ?? []) as string[];
      if (largestFirst.length === 0) {
        continue;
      }

      const columns = index.columns.map((propertyName) => table.columns[propertyName as string]!.name);
      const indexName = StatementUtil.getIndexName(table.name, { name: index.name, columns, unique: index.unique });
      const refuse = (reason: string): never => {
        throw new Error(`(${table.name}) The index ${indexName} cannot declare \`desc\`: ${reason}`);
      };
      const notItsOwn = largestFirst.filter((propertyName) => !(index.columns as string[]).includes(propertyName));
      if (notItsOwn.length > 0) {
        return refuse(`${notItsOwn.join(', ')} is no column of the index`);
      }

      if (!this.schemaMetadata.getExistingIndexes) {
        return refuse(
          `this driver does not read the order a standing index stores its columns in, so the index would be made again at every start`
        );
      }
    }
  }

  /** Every index name the table's declaration makes, spelled as the drivers spell it. */
  private declaredIndexNames(table: Table<any>): Set<string> {
    const names = new Set<string>();
    for (const index of table.indexes) {
      const columns = index.columns.map((propertyName) => table.columns[propertyName as string]!.name);
      names.add(StatementUtil.getIndexName(table.name, { name: index.name, columns, unique: index.unique }));
    }

    for (const columnPropertyName in table.columns) {
      const column = table.columns[columnPropertyName];
      if (column.options?.unique?.unique) {
        names.add(
          StatementUtil.getIndexName(table.name, {
            name: column.options.unique.indexName,
            columns: [column.name],
            unique: true,
          })
        );
      }
    }

    return names;
  }

  /**
   * A declared age-out ({@link Table.deleteRowsOlderThan}) the database could not honor as declared,
   * or could honor only by skipping work this library does at a delete, is refused by name before
   * any schema is read: a column the table does not declare or that holds no time, days that are not
   * a whole number of 1 or more, a table whose own declaration gives a delete work to do, and a
   * driver whose database has no age-out of its own (its metadata reader has no
   * {@link SchemaMetadata.getDeleteRowsOlderThan}), where the rows would never leave. A table that
   * declares nothing asks nothing of the database and passes on every driver.
   */
  private validateDeleteRowsOlderThan(table: Table<any>): void {
    const declared = table.deleteRowsOlderThan;
    if (declared === undefined) {
      return;
    }

    const refuse = (reason: string): never => {
      throw new Error(`(${table.name}) deleteRowsOlderThan cannot be declared: ${reason}`);
    };
    const column = table.columns[declared.column];
    if (!column) {
      return refuse(`the table declares no column '${declared.column}'`);
    }

    if (!isInstanceOf(column, DateTimeColumn) && !isInstanceOf(column, DateColumn)) {
      return refuse(`'${declared.column}' is not a time column (a DateTimeColumn or a DateColumn)`);
    }

    if (!Number.isInteger(declared.days) || declared.days < 1) {
      return refuse(`days must be a whole number of days, 1 or more (declared: ${declared.days})`);
    }

    const deleteWork = this.declaredDeleteWork(table);
    if (deleteWork.length > 0) {
      return refuse(
        `the database deletes the row itself and would skip the work this table gives a delete: ${deleteWork.join(', ')}`
      );
    }

    if (!this.schemaMetadata.getDeleteRowsOlderThan) {
      return refuse(`this driver's database has no age-out of its own, so the rows would never leave`);
    }
  }

  /**
   * A declared property index (`ColumnOptions.propertyIndex`) is refused by name before any schema
   * is read where the driver's package never said that its transactions keep a row and its index
   * rows in order ({@link keepingPropertyIndexes}). A table that declares none asks nothing more
   * of any driver.
   */
  private validatePropertyIndex(table: Table<any>): void {
    if (this.keepsPropertyIndexes) {
      return;
    }

    const [column] = new PropertyIndexSchema().declaringColumns(table);
    if (column !== undefined) {
      throw new PropertyIndexDeclarationError(
        table.name,
        column,
        `this driver does not support a property index, which needs transactions that are serializable and are run again when the database aborts them; remove propertyIndex from '${column}' or use a driver that supports it`
      );
    }
  }

  private validateDynamicReferenceColumns(table: Table<any>): void {
    const isDynamicRefColumn = (column: any): column is DynamicReferenceColumn<any> =>
      typeof column.dynamicRefTableColName === 'string';

    const isDynamicRefTableNameColumn = (column: any): column is DynamicReferenceTableNameColumn =>
      typeof column.referenceColumnName === 'string';

    // Quick check if there are any dynamic reference columns
    const hasDynamicColumns = Object.values(table.columns).some(
      (column) => isDynamicRefColumn(column) || isDynamicRefTableNameColumn(column)
    );

    if (!hasDynamicColumns) {
      return;
    }

    interface DynamicRefColumnInfo {
      columnName: string;
      tableColumnName: string;
    }

    const dynamicRefColumns: DynamicRefColumnInfo[] = [];
    const dynamicRefTableNameColumns = new Set<string>();

    // collect both dynamic reference columns and table name columns
    Object.entries(table.columns).forEach(([_, column]) => {
      if (isDynamicRefColumn(column)) {
        dynamicRefColumns.push({
          columnName: column.name,
          tableColumnName: column.dynamicRefTableColName,
        });
      } else if (isDynamicRefTableNameColumn(column)) {
        dynamicRefTableNameColumns.add(column.name);
      }
    });

    // Validate references and mark used table names
    dynamicRefColumns.forEach(({ columnName, tableColumnName }) => {
      if (!dynamicRefTableNameColumns.has(tableColumnName)) {
        throw new Error(
          `Table ${table.name} has a DynamicReferenceColumn '${columnName}' but is missing its required DynamicReferenceTableNameColumn '${tableColumnName}'`
        );
      }
      // Mark this table name column as used by removing it from the set
      dynamicRefTableNameColumns.delete(tableColumnName);
    });

    // Any remaining table name columns are unused
    if (dynamicRefTableNameColumns.size > 0) {
      const unusedColumn = dynamicRefTableNameColumns.values().next().value;
      throw new Error(
        `Table ${table.name} has a DynamicReferenceTableNameColumn '${unusedColumn}' but no DynamicReferenceColumn references it`
      );
    }
  }

  private shouldAlterTable(tableChanges: TableChanges) {
    if (
      tableChanges.deleteRowsOlderThanToAdd === undefined &&
      tableChanges.columnsToCreate.length == 0 &&
      tableChanges.columnsToRename.length == 0 &&
      tableChanges.columnsToAlter.length == 0 &&
      tableChanges.columnsWithForeignKeysToDrop.length == 0 &&
      tableChanges.columnsWithUniqueConstraintsToDrop.length == 0 &&
      tableChanges.indexesToCreate.length == 0 &&
      tableChanges.indexesToDrop.length == 0
    ) {
      return false;
    }

    return true;
  }

  /**
   * The census, at every schema sync of an existing table: the physical columns no declared column
   * of the table owns — a column a rename retired (`tags` beside the `tag_list` that replaced it),
   * a column the table dropped from its declaration. Such a column is never read or altered by the
   * schema sync and never seated by the row reader; it rides every row of the table until a
   * migration retires it. One WARN per table naming the columns — names only, never a value.
   */
  private warnUndeclaredColumns(table: Table<any>, physicalColumnNames: string[]): void {
    const declared = new Set<string>();
    for (const columnPropertyName in table.columns) {
      declared.add(table.columns[columnPropertyName].name);
    }

    const undeclared = physicalColumnNames.filter((columnName) => !declared.has(columnName));
    if (undeclared.length === 0) {
      return;
    }

    this.logger.warn({
      message: `Physical columns no declared column owns; a migration retires them`,
      obj: { table: table.name, columns: undeclared },
    });
  }

  private async getTableChanges(table: Table<any>) {
    const { indexesToCreate, indexesToDrop } = await this.getIndexOperations(table);
    const tableChanges: TableChanges = {
      columnsToCreate: [],
      columnsToRename: [],
      columnsToAlter: [],
      columnTypeChanges: [],
      toleratedColumnDifferences: [],
      columnsWithForeignKeysToCreate: [],
      foreignKeysToCreate: [],
      columnsWithForeignKeysToDrop: [],
      foreignKeysToDrop: [],
      columnsWithUniqueConstraintsToCreate: [],
      columnsWithUniqueConstraintsToDrop: [],
      indexesToCreate,
      indexesToDrop,
    };

    const columnMetadata = await this.schemaMetadata.getColumnMetadata(table);
    const uniqueColumns = await this.schemaMetadata.getUniqueColumns(table);
    const foreignKeys = await this.schemaMetadata.getForeignKeys(table);
    this.warnUndeclaredColumns(table, Object.keys(columnMetadata));
    for (const columnPropertyName in table.columns) {
      const column = table.columns[columnPropertyName];
      const physical = columnMetadata[column.name];
      if (physical) {
        let alter = false;
        const declaredType = this.columnTypeFactory.getType(column);
        const relation = TableManager.physicalTypeRelation(declaredType, physical.type);
        if (relation === 'wider') {
          tableChanges.toleratedColumnDifferences.push({
            name: column.name,
            difference: 'wider-type',
            declaredType,
            physicalType: physical.type,
          });
        } else if (relation !== 'same') {
          tableChanges.columnTypeChanges.push({
            name: column.name,
            newType: declaredType,
            oldType: physical.type,
            nullable: physical.isNullable,
          });
          alter = true;
        }

        if (column.options?.nullable === false && physical.isNullable) {
          tableChanges.toleratedColumnDifferences.push({ name: column.name, difference: 'nullable' });
        } else if (column.options?.nullable && !physical.isNullable) {
          tableChanges.toleratedColumnDifferences.push({ name: column.name, difference: 'not-null' });
        }

        if (column.options?.unique?.unique === false && uniqueColumns.includes(column.name)) {
          // console.log(`column.options?.unique?.unique`)
          tableChanges.columnsWithUniqueConstraintsToDrop.push(column.name);
          alter = true;
        } else if (column.options?.unique?.unique && !uniqueColumns.includes(column.name)) {
          tableChanges.columnsWithUniqueConstraintsToCreate.push(column.name);
          alter = true;
        }

        if (
          (!column.options?.references && foreignKeys[column.name]) ||
          (column.options?.references &&
            foreignKeys[column.name] &&
            foreignKeys[column.name].referencedTableName != column.options.references.table)
        ) {
          // console.log(`column.options?.references`)
          tableChanges.columnsWithForeignKeysToDrop.push(column.name);
          tableChanges.foreignKeysToDrop.push({
            table: foreignKeys[column.name].referencedTableName,
            column: foreignKeys[column.name].referencedColumnName,
            referencedByColumn: column.name,
          });
          alter = true;
        } else if (column.options?.references && !foreignKeys[column.name]) {
          tableChanges.columnsWithForeignKeysToCreate.push(column.name);
          tableChanges.foreignKeysToCreate.push({
            table: column.options.references.table,
            column: 'id',
            referencedByColumn: column.name,
          });
          alter = true;
        }

        if (alter) {
          tableChanges.columnsToAlter.push(columnPropertyName);
        }

        continue;
      }

      if (column.oldName && columnMetadata[column.oldName]) {
        tableChanges.columnsToRename.push(columnPropertyName);
        continue;
      }

      tableChanges.columnsToCreate.push(columnPropertyName);
    }

    await this.readDeleteRowsOlderThan(table, tableChanges);

    return tableChanges;
  }

  /**
   * What a declared age-out ({@link Table.deleteRowsOlderThan}) asks of the live table. Where the
   * live table carries NONE it is to be ADDED (a table that stood before its declaration; a
   * database restored from a backup). Where one STANDS that is not the declared one (other days,
   * another column, a text the driver could not read) it is LEFT AS IT STANDS and named: the schema
   * only moves forward, so a start never changes or removes a standing age-out — a build rolled
   * back to, or an older build starting beside a newer one, would otherwise change which rows the
   * database deletes. A table that declares nothing is NEVER READ, whatever stands on it: an
   * age-out made by hand is not the sync's.
   */
  private async readDeleteRowsOlderThan(table: Table<any>, tableChanges: TableChanges): Promise<void> {
    const declaration = table.deleteRowsOlderThan;
    if (declaration === undefined || !this.schemaMetadata.getDeleteRowsOlderThan) {
      return;
    }

    const declared = { column: table.columns[declaration.column]!.name, days: declaration.days };
    const live = await this.schemaMetadata.getDeleteRowsOlderThan(table);
    if (live === null) {
      tableChanges.deleteRowsOlderThanToAdd = declared;
    } else if (!('column' in live) || live.column !== declared.column || live.days !== declared.days) {
      tableChanges.deleteRowsOlderThanLeftAsItStands = { declared, live };
    }
  }

  /**
   * The work a table's own declaration gives a delete, which a row the DATABASE deletes by age would
   * skip: its cascade, a column whose `beforeDelete` cascades, the search-token rows of a searchable
   * encrypted column. Read off the table alone; work other declarations aim at the table (a reverse
   * cascade from a reference column elsewhere, a table watcher) is not seen here.
   */
  private declaredDeleteWork(table: Table<any>): string[] {
    const work: string[] = [];
    if (table.cascadeDeleteReferences().length > 0) {
      work.push('cascadeDeleteReferences');
    }

    for (const columnPropertyName in table.columns) {
      // A reference column always carries the hook and works only when it cascades; any other
      // column that declares the hook is taken to work.
      const column = table.columns[columnPropertyName] as Column<any, any> & { cascadeDelete?: boolean };
      if (typeof column.beforeDelete !== 'undefined' && column.cascadeDelete !== false) {
        work.push(`${columnPropertyName}.beforeDelete`);
      }
    }

    if (new EncryptedColumns().tokenTableFor(table)) {
      work.push('a searchable encrypted column');
    }

    if (new PropertyIndexSchema().declares(table)) {
      work.push('a property index');
    }

    return work;
  }

  private async getIndexOperations(table: Table<any>) {
    const existingIndexes = await this.existingIndexes(table);
    const indexesToDrop: {
      name?: string;
      columns: string | string[];
      unique?: boolean;
    }[] = [];
    const indexesToCreate: {
      name?: string;
      columns: string | string[];
      unique?: boolean;
      desc?: string[];
    }[] = [];
    // An index is told from another by its columns in their order and by which of them it stores
    // largest first. Where none is, the text is the columns' list alone, as it always was.
    const serialized = (columns: string[], largestFirst: string[]): string =>
      JSON.stringify(columns.map((column) => (largestFirst.includes(column) ? `${column} DESC` : column)));
    const currentIndexMap: { [serializedColumns: string]: boolean } = {};
    const existingIndexMap: { [serializedColumns: string]: boolean } = {};
    for (const keyName in existingIndexes) {
      existingIndexMap[serialized(existingIndexes[keyName].columns, existingIndexes[keyName].desc)] = true;
    }

    if (table.indexes) {
      for (const index of table.indexes) {
        const columns = index.columns.map((x) => table.columns[x as string]!.name);
        const largestFirst = (index.desc ?? []).map((x) => table.columns[x as string]!.name);
        const serializedColumns = serialized(columns, largestFirst);
        currentIndexMap[serializedColumns] = true;
        if (!existingIndexMap[serializedColumns]) {
          indexesToCreate.push({
            name: index.name,
            columns,
            unique: index.unique,
            ...(largestFirst.length > 0 ? { desc: largestFirst } : {}),
          });
        }
      }
    }

    // An index the table declares RETIRED is dropped by its name wherever it stands — unique or
    // not, whatever its suffix; the suffix rules below keep only what the table never claimed.
    const retiredIndexNames = new Set(table.retiredIndexes);
    for (const keyName in existingIndexes) {
      const existingIndex = existingIndexes[keyName].columns;
      if (retiredIndexNames.has(keyName)) {
        indexesToDrop.push({ name: keyName, columns: existingIndex });
        continue;
      }

      const serializedColumns = serialized(existingIndex, existingIndexes[keyName].desc);
      if (
        !currentIndexMap[serializedColumns] &&
        keyName != 'PRIMARY' &&
        keyName != 'PRIMARY_KEY' &&
        !keyName.endsWith('_unique') &&
        !keyName.endsWith('_foreign') &&
        !keyName.startsWith('IDX_')
      ) {
        indexesToDrop.push({ name: keyName, columns: existingIndex });
      }
    }

    return { indexesToCreate, indexesToDrop };
  }

  /**
   * The table's standing indexes: through the reader that also reads the order each stores its
   * columns in, where the driver's metadata has one ({@link SchemaMetadata.getExistingIndexes}), else
   * through {@link SchemaMetadata.getIndexes}, every column then read as stored smallest first.
   * One read of the schema either way.
   */
  private async existingIndexes(table: Table<any>): Promise<{ [keyName: string]: ExistingIndex }> {
    if (this.schemaMetadata.getExistingIndexes) {
      return await this.schemaMetadata.getExistingIndexes(table);
    }

    const columnsByName = await this.schemaMetadata.getIndexes(table);
    const live: { [keyName: string]: ExistingIndex } = {};
    for (const keyName in columnsByName) {
      live[keyName] = { columns: columnsByName[keyName], desc: [] };
    }

    return live;
  }

  /**
   * Pre-sync duplicate check: before an alter adds a unique index (via `ColumnOptions.unique` or
   * a unique entry in `Table.indexes`) to an EXISTING table, verify the data can satisfy it.
   * Existing duplicates would otherwise surface as an opaque backend backfill failure mid-boot;
   * this throws {@link DuplicateValuesForUniqueIndexError} naming the table, columns, and sample
   * offending values instead. Runs only on the alter path (a freshly created table has no rows),
   * and only when a unique index is actually being added — steady-state boots never pay for it.
   */
  private async preflightUniqueIndexAdditions(table: Table<any>, tableChanges: TableChanges): Promise<void> {
    const uniqueAdditions: string[][] = tableChanges.columnsWithUniqueConstraintsToCreate.map((columnName) => [
      columnName,
    ]);
    for (const index of tableChanges.indexesToCreate) {
      if (index.unique) {
        uniqueAdditions.push(Array.isArray(index.columns) ? index.columns : [index.columns]);
      }
    }

    for (const columnNames of uniqueAdditions) {
      await this.assertNoDuplicateValues(table, columnNames);
    }
  }

  /**
   * Read the key column(s) of every row (NULLs excluded — a unique index admits them) and group
   * in memory. A full-column read is acceptable here: it runs once, at boot, only when a NEW
   * unique index is being added over existing data.
   */
  private async assertNoDuplicateValues(table: Table<any>, columnNames: string[]): Promise<void> {
    const propertyNames = columnNames.map((columnName) => {
      const propertyName = getColumnPropertyName(table, columnName);
      if (!propertyName) {
        throw new Error(`(${table.name}) Unable to resolve a column property for column: ${columnName}`);
      }

      return propertyName;
    });

    const qb = new QueryBuilder(table.name).select({ fields: propertyNames });
    for (const propertyName of propertyNames) {
      qb.condition({ field: propertyName, operator: 'IS NOT NULL' });
    }

    const statementConfigFactory = new StatementConfigFactory(this.dbDriver.getDbName());
    const rows = await this.dbDriver.runQuery((config) => qb.toSql(statementConfigFactory.getStatementConfig(config)));

    const counts = new Map<string, { count: number; values: unknown[] }>();
    for (const row of rows) {
      const values = columnNames.map((columnName) => (row as any)[columnName]);
      const key = JSON.stringify(values);
      const entry = counts.get(key) ?? { count: 0, values };
      entry.count += 1;
      counts.set(key, entry);
    }

    const duplicates: unknown[] = [];
    for (const entry of Array.from(counts.values())) {
      if (entry.count > 1) {
        duplicates.push(entry.values.length === 1 ? entry.values[0] : entry.values);
        if (duplicates.length >= DuplicateValuesForUniqueIndexError.MAX_REPORTED_VALUES) {
          break;
        }
      }
    }

    if (duplicates.length > 0) {
      throw new DuplicateValuesForUniqueIndexError(table.name, columnNames, duplicates);
    }
  }

  /**
   * Name, once per sync, every difference the sync leaves as it stands
   * ({@link ToleratedColumnDifference}): the schema only moves forward, so a live column wider or
   * more permissive than declared is noted at info, and a live NOT NULL where NULLABLE is declared
   * — the one a later write can trip on — at warn. Names and types only, never a value.
   */
  private noteToleratedDifferences(table: Table<any>, tableChanges: TableChanges): void {
    for (const difference of tableChanges.toleratedColumnDifferences) {
      const column = `[${table.name}.${difference.name}]`;
      switch (difference.difference) {
        case 'wider-type':
          this.logger.info({
            message: `${column} Live column is wider than declared: ${difference.physicalType} where ${difference.declaredType} is declared; left as it stands (the schema only moves forward)`,
            obj: {
              table: table.name,
              column: difference.name,
              declaredType: difference.declaredType,
              physicalType: difference.physicalType,
            },
          });
          break;
        case 'nullable':
          this.logger.info({
            message: `${column} Live column is NULLABLE where NOT NULL is declared; left as it stands (the schema only moves forward)`,
            obj: { table: table.name, column: difference.name },
          });
          break;
        case 'not-null':
          this.logger.warn({
            message: `${column} Live column is NOT NULL where NULLABLE is declared; left as it stands (the schema only moves forward) — a null written to it fails at that write until a migration relaxes it`,
            obj: { table: table.name, column: difference.name },
          });
          break;
      }
    }
  }

  /**
   * Name, once per drop, every index the sync drops because the table declares it retired — the
   * line an operator reads to know the sync removed it, not a hand. Names only.
   */
  private noteRetiredIndexDrops(table: Table<any>, tableChanges: TableChanges): void {
    const retiredIndexNames = new Set(table.retiredIndexes);
    for (const index of tableChanges.indexesToDrop) {
      if (!index.name || !retiredIndexNames.has(index.name)) {
        continue;
      }

      const columns = typeof index.columns === 'string' ? [index.columns] : index.columns;
      this.logger.info({
        message: `[${table.name}] Dropping retired index: ${index.name} (${columns.join(', ')}) — the table declares it retired`,
        obj: { table: table.name, index: index.name, columns },
      });
    }
  }

  /**
   * Name, once per sync, what the sync does about a declared age-out: the one it is about to add
   * (info: the line an operator reads to know the sync set which rows the database deletes, not a
   * hand), and a standing one that is not the declared one, left as it stands (warn: the database
   * deletes on other terms than this build declares). Names and numbers only.
   */
  private noteDeleteRowsOlderThan(table: Table<any>, tableChanges: TableChanges): void {
    const say = (ageOut: LiveDeleteRowsOlderThan): string =>
      'unread' in ageOut ? ageOut.unread : `${ageOut.column} older than ${ageOut.days} days`;
    const toAdd = tableChanges.deleteRowsOlderThanToAdd;
    if (toAdd) {
      this.logger.info({
        message: `[${table.name}] Rows the database deletes by age: ${say(toAdd)} (the live table: none)`,
        obj: { table: table.name, declared: toAdd },
      });
    }

    const stands = tableChanges.deleteRowsOlderThanLeftAsItStands;
    if (stands) {
      this.logger.warn({
        message: `[${table.name}] Rows the database deletes by age: the live table carries ${say(stands.live)} where ${say(stands.declared)} is declared; left as it stands (the schema only moves forward) — a migration changes a standing age-out, a start never does`,
        obj: { table: table.name, declared: stands.declared, live: stands.live },
      });
    }
  }

  /**
   * How the live type relates to the declared one. One width grammar is read, the one bounded
   * types share: `BASE(n)` / `BASE(MAX)` names a family (STRING(500), STRING(MAX), BYTES(16)) whose
   * widths order, MAX the widest — a live STRING(MAX) is wider than a declared STRING(500), a live
   * STRING(200) narrower. Type strings of any other form (INT64, TIMESTAMP, a bare `varchar`)
   * relate by equality alone: unequal is a different type.
   */
  private static physicalTypeRelation(
    declaredType: string,
    physicalType: string
  ): 'same' | 'wider' | 'narrower' | 'different' {
    if (declaredType === physicalType) {
      return 'same';
    }

    const declared = TableManager.parseBoundedType(declaredType);
    const physical = TableManager.parseBoundedType(physicalType);
    if (!declared || !physical || declared.family !== physical.family) {
      return 'different';
    }

    if (declared.width === physical.width) {
      return 'same';
    }

    if (physical.width === 'MAX') {
      return 'wider';
    }

    if (declared.width === 'MAX') {
      return 'narrower';
    }

    return physical.width > declared.width ? 'wider' : 'narrower';
  }

  private static parseBoundedType(type: string): { family: string; width: number | 'MAX' } | undefined {
    const match = /^([A-Za-z0-9_]+)\((\d+|MAX)\)$/.exec(type);
    if (!match) {
      return undefined;
    }

    return { family: match[1], width: match[2] === 'MAX' ? 'MAX' : Number(match[2]) };
  }
}
