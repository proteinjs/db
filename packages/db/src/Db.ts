import { DbService, ObjectQuery, Query, QueryOptions, getDbService } from './services/DbService';
import { Service } from '@proteinjs/service';
import { Loadable, SourceRepository } from '@proteinjs/reflection';
import {
  Column,
  Table,
  UpdateRows,
  getColumnPropertyName,
  tableByName,
  addDefaultFieldValues,
  addUpdateFieldValues,
} from './Table';
import { ReverseCascadeEdgeIndex } from './ReverseCascadeEdgeIndex';
import { Record, RecordSerializer, SerializedRecord } from './Record';
import { Logger } from '@proteinjs/logger';
import { getSourceRecordSync } from './source/SourceRecordSync';
import { ParameterizationConfig, ParamType, QueryBuilder, Statement, StatementFactory } from '@proteinjs/db-query';
import { QueryBuilderFactory } from './QueryBuilderFactory';
import { StatementConfigFactory } from './StatementConfigFactory';
import { TableManager } from './schema/TableManager';
import { TableAuth } from './auth/TableAuth';
import { TableServiceAuth } from './auth/TableServiceAuth';
import { TableWatcherRunner } from './TableWatcherRunner';
import {
  DefaultTransactionContextFactory,
  PostCommitHook,
  getDefaultTransactionContextFactory,
  TransactionContextData,
} from './transaction/TransactionContextFactory';
import { isInstanceOf } from '@proteinjs/util';
import { Reference } from './reference/Reference';
import { ReferenceArray } from './reference/ReferenceArray';
import { ReferenceCache } from './reference/ReferenceCache';
import { ArrayMembershipUpdate, applyArrayMembershipOps } from './reference/ArrayMembershipOps';
import { PreservedPath, overlayPreservedPaths } from './UpdatePreserving';
import { DuplicateKeyError } from './DuplicateKeyError';
import { TransactionOptions } from './transaction/TransactionRetryPolicy';
import { EncryptionDerivedTableRegistry } from './encryption/EncryptionDerivedTableRegistry';
import { PropertyIndexMaintenance } from './propertyIndex/PropertyIndexMaintenance';
import { PropertyIndexRead } from './propertyIndex/PropertyIndexRead';
import { PropertyIndexSchema } from './propertyIndex/PropertyIndexSchema';

/** get `Db` if on server, and `DbService` if on browser */
export const getDb = <R extends Record = Record>() =>
  typeof self === 'undefined' ? new Db<R>() : (getDbService() as Db<R>);
export const getDbAsSystem = <R extends Record = Record>() => new Db<R>(undefined, undefined, undefined, true);

const getEnvVar = (key: string): string | undefined =>
  typeof process !== 'undefined' && process.env ? process.env[key] : undefined;

/**
 * The lazily-resolved default driver lives on the global object (window in browser, globalThis
 * elsewhere) rather than on a class static: per-package installs can put multiple live copies of
 * @proteinjs/db in one process (each sibling package's nested node_modules hosts its own copy),
 * and a per-copy static means every copy asks the DefaultDbDriverFactory for its own driver —
 * multiple live db clients per process (two Spanner clients holding gRPC channels open was the
 * 2026-08-14 thought-ui jest-never-exits incident). Anchoring on the global gives every copy the
 * one driver — same pattern as reflection's SourceRepository and this package's ReferenceCache.
 */
const DEFAULT_DB_DRIVER_GLOBAL_KEY = '__proteinjs_db_defaultDbDriver';

const getGlobal = (): any => (typeof window !== 'undefined' ? window : globalThis);

export type DbDriverQueryStatementConfig = ParameterizationConfig & {
  prefixTablesWithDb?: boolean;
  getDriverColumnType?: (tableName: string, columnName: string) => string;
  handleCaseSensitivity: (tableName: string, columnName: string, caseSensitive: boolean) => string;
  /** Driver SQL for truncating a datetime column to a bucket unit (`QueryBuilder.timeBucket`). */
  dateTruncExpression?: (resolvedColumnName: string, unit: 'day' | 'hour' | 'minute') => string;
  /** Driver SQL standing in for a bound param's placeholder, by driver type (`StatementConfig.paramExpression`). */
  paramExpression?: (placeholder: string, type: ParamType) => string;
  /**
   * Driver text for the index a read names (`QueryBuilder.forceIndex`), written after the table's
   * name (`StatementConfig.forceIndexExpression`). A driver that gives none refuses such a read.
   */
  forceIndexExpression?: (indexName: string) => string;
  /**
   * Driver text for a read whose query inside asks to be matched by one read of each side
   * (`QueryBuilder.oneReadOfEachSide`), written at the start of the read's statement
   * (`StatementConfig.oneReadOfEachSideExpression`). A driver that gives none sends the statement
   * without it.
   */
  oneReadOfEachSideExpression?: () => string;
};

export type DbDriverDmlStatementConfig = ParameterizationConfig & {
  prefixTablesWithDb?: boolean;
  getDriverColumnType?: (tableName: string, columnName: string) => string;
  /** Driver SQL standing in for a bound param's placeholder, by driver type (`StatementConfig.paramExpression`). */
  paramExpression?: (placeholder: string, type: ParamType) => string;
};

export interface DefaultDbDriverFactory extends Loadable {
  getDbDriver(): DbDriver;
}

export interface DbDriver {
  getDbName(): string;
  createDbIfNotExists(): Promise<void>;
  /**
   * Create the named database. When `ddl` is provided the statements are applied as part of
   * creation (on Spanner: `CreateDatabase.extra_statements` — one operation, atomic with the
   * create), so the database is born with its full schema. Fails if the database already exists.
   */
  createDb(name: string, options?: { ddl?: string[] }): Promise<void>;
  /** Drop the named database. */
  dropDb(name: string): Promise<void>;
  start?(): Promise<void>;
  stop?(): Promise<void>;
  getTableManager(): TableManager;
  runQuery(
    generateStatement: (config: DbDriverQueryStatementConfig) => Statement,
    transaction?: any
  ): Promise<SerializedRecord[]>;
  /**
   * Run one write statement. On `transaction` it rides that transaction; without one it is a
   * transaction of its own, and `options.retry` (`TransactionRetryPolicy`) is how the driver
   * re-runs it when the database aborts it — the driver's own road when omitted, else the bound
   * named, past which the driver throws `TransactionRetryExhaustedError`. A driver that never
   * re-runs an aborted statement (the abort reaches the caller at once) already satisfies every
   * policy.
   */
  runDml(
    generateStatement: (config: DbDriverDmlStatementConfig) => Statement,
    transaction?: any,
    options?: TransactionOptions
  ): Promise<number>;
  /**
   * Run `fn` as one transaction. `options.retry` (`TransactionRetryPolicy`) is how the driver
   * re-runs the whole body when the database aborts the transaction — see `runDml`.
   */
  runTransaction<T>(fn: (transaction: any) => Promise<T>, options?: TransactionOptions): Promise<T>;
  /**
   * Run `fn` with one read-only snapshot of the database: every query handed that snapshot as its
   * `transaction` (`runQuery`) reads the database as it stood at one moment. The driver ends the
   * snapshot when `fn` settles, whether it resolved or threw. A read that sends several statements
   * and must see one moment rides it (a read by a property, `PropertyIndexRead`). A driver whose
   * backend has no such read leaves this undeclared: each statement then reads at its own moment.
   */
  runInReadSnapshot?<T>(fn: (snapshot: any) => Promise<T>): Promise<T>;
  /**
   * The driver's per-operation deadline, in milliseconds: the longest one statement it runs may
   * take before the driver fails it — the bound the driver enforces, as configured. Not a whole
   * transaction's budget (a transaction the database aborts and the driver re-runs may take
   * longer in all). Code that waits on another request's write — a row it depends on whose insert
   * may still be in flight — sizes its wait by this, so the wait follows what the deployment
   * configured its database to tolerate rather than a number of its own.
   */
  getOperationDeadlineMs(): number;
  /**
   * The most bound parameters one statement may carry on this driver's backend, when the backend
   * bounds it — `Db.insertMany` sizes its multi-row statements by it (`columns × rows` parameters
   * each), so a batch wider than the bound goes as the fewest statements that fit instead of one
   * the backend refuses. A driver whose backend declares no such bound leaves this undeclared,
   * and a batch on it is always one statement.
   */
  getStatementParameterLimit?(): number;
  /**
   * Whether `error` — what this driver's `runDml` threw — is the backend refusing a row because a
   * row with the same key is already there (the primary key, or a unique index). `Db.insert` and
   * `Db.insertMany` rethrow such a refusal as the typed `DuplicateKeyError`, so a caller can take
   * it by type. A driver that declares no classifier lets the backend's error through as it came.
   */
  isDuplicateKeyError?(error: unknown): boolean;
}

/**
 * What only code on the server sets on a read's preload. A referenced table is loaded only when `admits` answers
 * `true` for it; a table it does not admit is left unloaded, for the caller to ask for itself. The table
 * service's door sets it to its own answer for each table (`TableServiceAuth`). It is a function, so it never
 * crosses the service: one set by a page does nothing. Absent, or anything but a function, every referenced
 * table is loaded as before (the Db's own door for each still refuses the whole read where it refuses the
 * caller).
 */
export type PreloadHold = { admits?: (tableName: string) => boolean };

/** Read options as the Db takes them: a caller's `QueryOptions`, and the hold on its preload. */
export type HeldQueryOptions<T> = Omit<QueryOptions<T>, 'preloadReferences'> & {
  preloadReferences?: NonNullable<QueryOptions<T>['preloadReferences']> & PreloadHold;
};

export class Db<R extends Record = Record> implements DbService<R> {
  private dbDriver: DbDriver;
  private getTable: (tableName: string) => Table<any>;
  private logger = new Logger({ name: this.constructor.name, logLevel: getEnvVar('DB_LOG_LEVEL') as any });
  private statementConfigFactory: StatementConfigFactory;
  private auth = new TableAuth();
  private tableWatcherRunner = new TableWatcherRunner<R>();
  private transactionContextFactory: DefaultTransactionContextFactory;
  /**
   * The read-only snapshot this instance's reads ride outside a transaction: set on the instance
   * that is made for the statements of one read ({@link inOneReadSnapshot}), and on no other.
   */
  private readSnapshot?: unknown;
  public serviceMetadata: Service['serviceMetadata'] = {
    auth: {
      canAccess: (methodName, args) => new TableServiceAuth().canAccess(methodName, args),
    },
  };

  constructor(
    dbDriver?: DbDriver,
    getTable?: (tableName: string) => Table<any>,
    transactionContextFactory?: DefaultTransactionContextFactory,
    private runAsSystem: boolean = false
  ) {
    this.dbDriver = dbDriver ? dbDriver : Db.getDefaultDbDriver();
    this.getTable = getTable ?? tableByName;
    this.statementConfigFactory = new StatementConfigFactory(this.dbDriver.getDbName(), getTable);
    this.transactionContextFactory = transactionContextFactory
      ? transactionContextFactory
      : this.getDefaultTransactionContextFactory();
  }

  /**
   * Whether this Db writes as the SYSTEM (`getDbAsSystem()`: no table-auth gate, no scope) rather
   * than as the session's user. The Db a write hands its hooks ({@link newHookDb}) answers for the
   * invoking write, so a watcher that must tell a user's write from a system one (archive on a
   * user's delete; stand aside on a purge) reads the write's mode here instead of the session.
   */
  isSystem(): boolean {
    return this.runAsSystem;
  }

  static getDefaultDbDriver(): DbDriver {
    if (!getGlobal()[DEFAULT_DB_DRIVER_GLOBAL_KEY]) {
      const defaultDbDriverFactory = SourceRepository.get().object<DefaultDbDriverFactory>(
        '@proteinjs/db/DefaultDbDriverFactory'
      );
      if (!defaultDbDriverFactory) {
        throw new Error(
          `Unable to find a @proteinjs/db/DefaultDbDriverFactory implementation. Either implement DefaultDbDriverFactory or pass in a db driver when instantiating Db.`
        );
      }

      getGlobal()[DEFAULT_DB_DRIVER_GLOBAL_KEY] = defaultDbDriverFactory.getDbDriver();
    }

    return getGlobal()[DEFAULT_DB_DRIVER_GLOBAL_KEY];
  }

  private getDefaultTransactionContextFactory(): DefaultTransactionContextFactory {
    const defaultTransactionContextFactory = getDefaultTransactionContextFactory();
    if (!defaultTransactionContextFactory) {
      throw new Error(`Unable to find a @proteinjs/db/DefaultTransactionContextFactory implementation.`);
    }

    return defaultTransactionContextFactory;
  }

  /**
   * Boot-time reconciliation, in THE load-bearing order:
   * 1. ensure the database exists;
   * 2. pre-schema-sync migrations ({@link MigrationRunner.runPreSchemaSyncMigrations}) — data
   *    repairs new schema invariants depend on (e.g. deduplicating rows before a unique-index
   *    backfill, which fails loudly over violating data); an immediate no-op unless a migration
   *    declares {@link Migration.preSchemaSync};
   * 3. schema sync — create/alter every registered table (the DDL);
   * 4. source-record sync — through {@link getSourceRecordSync}: the runner is server-only code
   *    behind the `@proteinjs/db/source` subpath (the browser index never carries it), registered
   *    by the server's one import of that subpath; a boot without it fails here, loudly.
   */
  async init(): Promise<void> {
    await this.dbDriver.createDbIfNotExists();
    // Resolved lazily, on purpose: Db sits at the BOTTOM of this package's module graph
    // (Table -> Record -> Columns -> ReferenceArray -> Db), while MigrationRunner sits above it
    // (it loads MigrationTable, whose class `extends Table`). A top-level import here closes
    // that loop downward — an entry module that starts anywhere in the lower chain would then
    // evaluate MigrationTable's `extends Table` while Table.ts is still mid-load (ES5
    // downlevel: "Class extends value undefined is not a constructor"). A call-time import
    // keeps the edge runtime-only, when the whole graph is complete.
    const { MigrationRunner } = await import('./MigrationRunner');
    await new MigrationRunner().runPreSchemaSyncMigrations(this.dbDriver.getTableManager());
    await this.dbDriver.getTableManager().loadTables();
    // A table that declares a property index (`ColumnOptions.propertyIndex`): whatever fill or
    // removal a stopped server left unfinished is started again here, and not waited for. Where
    // no table declares, this is one walk of the tables' column options in memory. Resolved
    // lazily for the reason above: PropertyIndex imports Db.
    const { PropertyIndex } = await import('./propertyIndex/PropertyIndex');
    await PropertyIndex.resumeAll(this.newSystemDb());
    await getSourceRecordSync().load();
  }

  async tableExists<T extends R>(table: Table<T>): Promise<boolean> {
    return await this.dbDriver.getTableManager().tableExists(table);
  }

  async get<T extends R>(table: Table<T>, query: Query<T>, options?: HeldQueryOptions<T>): Promise<T> {
    // A read by a property takes a window; for one row, a window of one.
    if (isInstanceOf(query, QueryBuilder) && PropertyIndexRead.namesAProperty(query as QueryBuilder<T>)) {
      return (await this.queryByAProperty(table, query, options, true))[0];
    }

    return (await this.query(table, query, options))[0];
  }

  /**
   * Whether this Db's caller can reach one row of a table by its id: as a reader, or, when that read
   * answers nothing, as a writer of it. A table's columns may hide from a read a row they leave open
   * to a write (a column's `addToQuery` is handed the operation it is asked for); a write that depends
   * on such a row has it there to write.
   *
   * The second question is the read by id an update of the row makes before it writes
   * (`updateArrayMembership`, `updatePreserving`): the columns' queries for a write, as this Db's
   * caller. It is asked only when the first found nothing, and only of a caller the table's update
   * door admits. The answer is a yes or a no: no row is handed back.
   *
   * A call for the server's own code: the table service admits the calls it names (`TableServiceAuth`)
   * and a `Transaction` queues the operations it names (`TRANSACTION_OPERATIONS`), and this is neither.
   */
  async canReach<T extends R>(table: Table<T>, id: string): Promise<boolean> {
    if (await this.get(table, { id } as ObjectQuery<T>)) {
      return true;
    }

    if (!this.runAsSystem && !this.auth.canPerform(table, 'update')) {
      return false;
    }

    const qb = new QueryBuilderFactory().getQueryBuilder(table);
    await this.addColumnQueries(table, qb, 'write');
    qb.select({ fields: ['id'] as any });
    qb.condition({ field: 'id', operator: '=', value: id as T[keyof T] });
    return (await this._query(table, qb)).length > 0;
  }

  /**
   * Insert one row. Outside a transaction the insert is a transaction of its own, and
   * `options.retry` names how it is re-run when the database aborts it (`TransactionRetryPolicy`:
   * the driver's own road when omitted; a bounded policy for a best-effort write, past which the
   * caller takes `TransactionRetryExhaustedError`). Inside a transaction the transaction's policy
   * governs, and an insert naming one of its own is refused.
   */
  async insert<T extends R>(table: Table<T>, record: Omit<T, keyof R>, options?: TransactionOptions): Promise<T> {
    if (!this.runAsSystem) {
      this.auth.canInsert(table);
    }
    const driverOptions = this.ownTransactionOptions(options);

    let recordCopy = Object.assign({}, record);
    await addDefaultFieldValues(table, recordCopy, this.runAsSystem);
    recordCopy = await this.tableWatcherRunner.runBeforeInsertTableWatchers(table, recordCopy, this.newHookDb());
    await this.addColumnInsertHooks(table, recordCopy);
    const encryptionContext = await this.encryptionWriteContext(table, recordCopy);
    const recordSerializer = new RecordSerializer(table, encryptionContext);
    const serializedRecord = await recordSerializer.serialize(recordCopy);
    const generateInsert = (config: DbDriverDmlStatementConfig) =>
      new StatementFactory<T>().insert(
        table.name,
        serializedRecord as Partial<T>,
        this.statementConfigFactory.getStatementConfig(config)
      );
    // A table that declares a property index: the row's statement and its index rows are one commit.
    const indexRows = this.declaresPropertyIndex(table) ? new PropertyIndexMaintenance() : undefined;
    const indexed = !!indexRows && (await indexRows.concernsInsert(table, [recordCopy]));
    await this.withRowAndItsIndexRows(indexed, driverOptions, async (statementOptions) => {
      try {
        await this.dbDriver.runDml(generateInsert, this.transactionForDriver(), statementOptions);
      } catch (error) {
        throw this.insertFailure(table, error);
      }
      if (indexed) {
        await indexRows!.afterInsert(table, [recordCopy], this.newSystemDb());
      }
    });
    if (encryptionContext) {
      // The same write that stored the ciphertext maintains its search tokens (rides the
      // ambient transaction when there is one).
      const { EncryptionTokenMaintenance } = await import('./encryption/EncryptionTokenMaintenance');
      await new EncryptionTokenMaintenance().afterInsert(
        table,
        recordCopy,
        encryptionContext.keyOwner,
        this.newSystemDb()
      );
    }
    await this.runColumnAfterInsertHooks(table, recordCopy);
    await this.tableWatcherRunner.runAfterInsertTableWatchers(table, recordCopy as T, this.newHookDb());
    return recordCopy as T;
  }

  /**
   * Insert `records` as ONE statement (a multi-row INSERT) instead of one statement per row,
   * each row keeping every contract {@link insert} gives a single one: the table's default field
   * values, the before-insert table watchers, the columns' before-insert hooks, the encryption
   * context, then — after the statement — the search-token upkeep, the columns' after-insert
   * hooks and the after-insert table watchers. Each phase runs per row, in the order given, and
   * sees the row exactly as `insert` would; what differs from N single inserts is only that every
   * row's before-phases precede the statement and every row's after-phases follow it.
   *
   * Atomic: inside a transaction the statement rides it; outside one this opens a transaction
   * of its own around the batch, so a row the database refuses fails the whole batch and no row
   * of it lands. A batch wider than the driver's statement parameter bound
   * ({@link DbDriver.getStatementParameterLimit}) goes as the fewest statements that fit, in
   * order, inside that same transaction.
   *
   * Returns the rows as inserted (defaults applied, watchers' changes carried), in order. An
   * empty list inserts nothing and returns [].
   */
  async insertMany<T extends R>(table: Table<T>, records: Omit<T, keyof R>[]): Promise<T[]> {
    if (!this.runAsSystem) {
      this.auth.canInsert(table);
    }
    if (records.length === 0) {
      return [];
    }
    if (!this.transactionContextFactory.getTransactionContext().currentTransaction) {
      const db = this.newSelfWrapDb();
      return await db.runTransaction(async () => await db.insertMany(table, records));
    }

    const prepared: {
      recordCopy: any;
      encryptionContext?: { keyOwner: string };
      serializedRecord: SerializedRecord;
    }[] = [];
    for (const record of records) {
      let recordCopy = Object.assign({}, record);
      await addDefaultFieldValues(table, recordCopy, this.runAsSystem);
      recordCopy = await this.tableWatcherRunner.runBeforeInsertTableWatchers(table, recordCopy, this.newHookDb());
      await this.addColumnInsertHooks(table, recordCopy);
      const encryptionContext = await this.encryptionWriteContext(table, recordCopy);
      const serializedRecord = await new RecordSerializer(table, encryptionContext).serialize(recordCopy);
      prepared.push({ recordCopy, encryptionContext, serializedRecord });
    }

    for (const statementRows of this.chunkByParameterLimit(prepared.map((row) => row.serializedRecord))) {
      const generateInsert = (config: DbDriverDmlStatementConfig) =>
        new StatementFactory<T>().insertMany(
          table.name,
          statementRows as Partial<T>[],
          this.statementConfigFactory.getStatementConfig(config)
        );
      try {
        await this.dbDriver.runDml(generateInsert, this.transactionForDriver());
      } catch (error) {
        throw this.insertFailure(table, error);
      }
    }

    // A table that declares a property index: the whole batch's index rows, in the batch's transaction.
    if (this.declaresPropertyIndex(table)) {
      await new PropertyIndexMaintenance().afterInsert(
        table,
        prepared.map((row) => row.recordCopy),
        this.newSystemDb()
      );
    }

    for (const { recordCopy, encryptionContext } of prepared) {
      if (encryptionContext) {
        const { EncryptionTokenMaintenance } = await import('./encryption/EncryptionTokenMaintenance');
        await new EncryptionTokenMaintenance().afterInsert(
          table,
          recordCopy,
          encryptionContext.keyOwner,
          this.newSystemDb()
        );
      }
      await this.runColumnAfterInsertHooks(table, recordCopy);
      await this.tableWatcherRunner.runAfterInsertTableWatchers(table, recordCopy as T, this.newHookDb());
    }
    return prepared.map((row) => row.recordCopy as T);
  }

  /**
   * Update the rows `query` selects (the one row `record.id` names when there is no query).
   * Outside a transaction the update is a transaction of its own, and `options.retry` names how
   * it is re-run when the database aborts it (`TransactionRetryPolicy`: the driver's own road when
   * omitted; a bounded policy for a best-effort write — a live progress row the next step
   * rewrites anyway — past which the caller takes `TransactionRetryExhaustedError`). Inside a
   * transaction the transaction's policy governs, and an update naming one of its own is refused.
   */
  async update<T extends R>(
    table: Table<T>,
    record: Partial<T>,
    query?: Query<T>,
    options?: TransactionOptions
  ): Promise<number> {
    if (!this.runAsSystem) {
      this.auth.canUpdate(table);
    }

    if (!query && !record.id) {
      throw new Error(`Update must be called with either a Query or a record with an id property`);
    }
    const driverOptions = this.ownTransactionOptions(options);

    let recordCopy = Object.assign({}, record);
    // Immutable columns can never be rewritten through an update — strip them from the payload
    // (e.g. a ScopedRecord's `scope`: forced on insert; a client-path update rewriting it would
    // reassign the row into another user's scope).
    for (const columnPropertyName in table.columns) {
      const column = (table.columns as any)[columnPropertyName];
      const immutable = column?.options?.immutable;
      if (immutable === true || (typeof immutable === 'function' && immutable(this.runAsSystem))) {
        delete (recordCopy as any)[columnPropertyName];
      }
    }
    await addUpdateFieldValues(table, recordCopy);
    const qb = this.theCodesOwnBuilder(table, query) ?? (await this.builderFor(table, query, true));
    await this.addColumnQueries(table, qb, 'write');
    if (!query) {
      qb.condition({ field: 'id', operator: '=', value: recordCopy.id as T[keyof T] });
    }

    // The one row these conditions name, when they name a row by id: read off what they were built from.
    const rowId = this.singleRowIdTarget(recordCopy, query);

    recordCopy = await this.tableWatcherRunner.runBeforeUpdateTableWatchers(table, recordCopy, qb, this.newHookDb());
    await this.runColumnBeforeUpdateHooks(table, recordCopy, { id: rowId, conditions: qb });
    let recordUpdateCount: number;
    if (await this.updateTouchesEncryptedColumns(table, recordCopy)) {
      recordUpdateCount = await this.updateEncrypted(table, recordCopy, qb, driverOptions);
    } else {
      const recordSerializer = new RecordSerializer<T>(table);
      const serializedRecord = await recordSerializer.serialize(recordCopy);
      delete serializedRecord['id'];
      // A table that declares a property index, and a payload that names a column its index rows
      // are made from: the statement and the index rows of the rows it wrote are one commit. Any
      // other update is sent exactly as before: no transaction is opened and nothing is read.
      const indexRows = this.declaresPropertyIndex(table) ? new PropertyIndexMaintenance() : undefined;
      const indexed = !!indexRows && indexRows.concernsUpdate(table, recordCopy);
      recordUpdateCount = await this.withRowAndItsIndexRows(indexed, driverOptions, async (statementOptions) => {
        // Which rows the update wrote. One that names its row by id says so by its count. One that
        // names its rows by conditions reads them under those conditions and writes them by their
        // ids, the form `updateEncrypted` and every delete have, so the index rows follow exactly
        // the rows written.
        const rowIds = indexed && rowId === undefined ? (await this._query(table, qb)).map((row) => row.id) : undefined;
        if (rowIds && rowIds.length === 0) {
          return 0;
        }

        const rows = rowIds
          ? new QueryBuilderFactory()
              .getQueryBuilder(table)
              .condition({ field: 'id', operator: 'IN', value: rowIds as T[keyof T][] })
          : qb;
        const generateUpdate = (config: DbDriverDmlStatementConfig) =>
          new StatementFactory<T>().update(
            table.name,
            serializedRecord as Partial<T>,
            rows,
            this.statementConfigFactory.getStatementConfig(config)
          );
        const count = await this.dbDriver.runDml(generateUpdate, this.transactionForDriver(), statementOptions);
        if (indexed && count > 0) {
          await indexRows!.afterUpdate(table, rowIds ?? [rowId as string], recordCopy, this.newSystemDb());
        }
        return count;
      });
    }
    if (!this.runAsSystem && recordUpdateCount === 0 && rowId !== undefined) {
      await this.runZeroRowFilteredWriteHooks(table, rowId, 'write', recordCopy);
    }
    await this.tableWatcherRunner.runAfterUpdateTableWatchers(
      table,
      recordUpdateCount,
      recordCopy,
      qb,
      this.newHookDb()
    );
    return recordUpdateCount;
  }

  /**
   * Apply commutative membership ops (add/remove/move) to a `ReferenceArrayColumn`
   * read-modify-write against COMMITTED truth, so concurrent membership writers
   * converge instead of last-write-wins clobbering each other (the write-side
   * lost-update class). Self-wraps in a transaction when called outside one; the
   * driver's abort/retry re-executes the read, so a retried transaction applies
   * its ops to fresh truth rather than replaying a stale list snapshot.
   *
   * Returns the update count (0 when the ops are a no-op against committed truth
   * or the record no longer exists — a concurrently deleted record wins).
   */
  async updateArrayMembership<T extends R>(table: Table<T>, update: ArrayMembershipUpdate): Promise<number> {
    if (!this.transactionContextFactory.getTransactionContext().currentTransaction) {
      const db = this.newSelfWrapDb();
      return await db.runTransaction(async () => await db.updateArrayMembership(table, update));
    }

    const column = (table.columns as any)[update.columnPropertyName];
    if (!column || column.constructor?.name !== 'ReferenceArrayColumn') {
      throw new Error(
        `updateArrayMembership requires a ReferenceArrayColumn; '${update.columnPropertyName}' on table '${table.name}' is not one`
      );
    }

    const qb = new QueryBuilderFactory().getQueryBuilder(table);
    await this.addColumnQueries(table, qb, 'write');
    qb.select({ fields: ['id', update.columnPropertyName] as any });
    qb.condition({ field: 'id', operator: '=', value: update.recordId as T[keyof T] });
    const rows = await this._query(table, qb);
    if (rows.length === 0) {
      // Same id-targeted single-row refusal path as `update`/`delete`: 0 rows for a non-system
      // caller can mean "row filtered out because the caller lacks write" — surface that as a
      // typed refusal rather than a silent 0 (an existence-honest no-op still returns 0, since the
      // hook only throws when the row exists AND the caller lacks write on its permission source).
      if (!this.runAsSystem && typeof update.recordId === 'string') {
        await this.runZeroRowFilteredWriteHooks(table, update.recordId, 'write');
      }
      return 0;
    }

    const currentRefArray = (rows[0] as any)[update.columnPropertyName] as ReferenceArray<any> | null | undefined;
    const currentIds = currentRefArray?._ids ?? [];
    const { ids, changed } = applyArrayMembershipOps(currentIds, update.ops);
    if (!changed) {
      return 0;
    }

    const record: Partial<T> = { id: update.recordId } as Partial<T>;
    (record as any)[update.columnPropertyName] = new ReferenceArray((column as any).referenceTable, ids);
    return await this.update(table, record);
  }

  /**
   * Update with committed-truth preservation for column sub-paths the writer does
   * not own (see `UpdatePreserving.ts`). The payload's listed paths are overlaid
   * with their committed values read inside the same transaction, so this write
   * commutes with the writers that own those paths (e.g. a structural editor op
   * writing a JSON object's styling while a debounced text save owns `content`).
   * Self-wraps in a transaction when called outside one. Plain-JSON columns only.
   */
  async updatePreserving<T extends R>(table: Table<T>, record: Partial<T>, preserve: PreservedPath[]): Promise<number> {
    if (!this.transactionContextFactory.getTransactionContext().currentTransaction) {
      const db = this.newSelfWrapDb();
      return await db.runTransaction(async () => await db.updatePreserving(table, record, preserve));
    }

    if (!record.id) {
      throw new Error(`updatePreserving must be called with a record with an id property`);
    }

    const applicable = preserve.filter((p) => (record as any)[p.columnPropertyName] !== undefined);
    if (applicable.length === 0) {
      return await this.update(table, record);
    }

    const qb = new QueryBuilderFactory().getQueryBuilder(table);
    await this.addColumnQueries(table, qb, 'write');
    qb.select({ fields: ['id', ...applicable.map((p) => p.columnPropertyName)] as any });
    qb.condition({ field: 'id', operator: '=', value: record.id as T[keyof T] });
    const rows = await this._query(table, qb);
    if (rows.length === 0) {
      // See `updateArrayMembership`: fire the id-targeted zero-row refusal so a capability-denied
      // preserving write surfaces a typed error instead of a silent 0.
      if (!this.runAsSystem && typeof record.id === 'string') {
        await this.runZeroRowFilteredWriteHooks(table, record.id, 'write');
      }
      return 0;
    }

    const recordCopy: Partial<T> = Object.assign({}, record);
    for (const p of applicable) {
      (recordCopy as any)[p.columnPropertyName] = overlayPreservedPaths(
        (rows[0] as any)[p.columnPropertyName],
        (recordCopy as any)[p.columnPropertyName],
        p.paths,
        p.whenType
      );
    }

    return await this.update(table, recordCopy);
  }

  async delete<T extends R>(table: Table<T>, query: Query<T>): Promise<number> {
    if (!this.runAsSystem) {
      this.auth.canDelete(table);
    }

    const qb = this.theCodesOwnBuilder(table, query) ?? (await this.builderFor(table, query, true));
    await this.addColumnQueries(table, qb, 'delete');
    const recordsToDelete = await this._query(table, qb);
    if (recordsToDelete.length == 0) {
      if (!this.runAsSystem) {
        const id = this.singleRowIdTarget(undefined, query);
        if (id !== undefined) {
          await this.runZeroRowFilteredWriteHooks(table, id, 'delete');
        }
      }
      return 0;
    }

    const recordsToDeleteIds = recordsToDelete.map((record) => record.id);
    const deleteQb = new QueryBuilderFactory().getQueryBuilder(table);
    deleteQb.condition({ field: 'id', operator: 'IN', value: recordsToDeleteIds as T[keyof T][] });
    const generateDelete = (config: DbDriverDmlStatementConfig) =>
      new StatementFactory<T>().delete(table.name, deleteQb, this.statementConfigFactory.getStatementConfig(config));
    await this.runColumnBeforeDeletes(table, recordsToDelete);
    await this.tableWatcherRunner.runBeforeDeleteTableWatchers(table, recordsToDelete, qb, deleteQb, this.newHookDb());
    // A table that declares a property index: the rows' statement and the removal of their index
    // rows are one commit. The index rows that go are those of the rows as the before-delete
    // watchers left them, not of the ids read first: a row a watcher kept from the delete stands,
    // and keeps its index rows.
    const indexRows = this.declaresPropertyIndex(table) ? new PropertyIndexMaintenance() : undefined;
    // Rows that are the kinds of a declaring table's rows (its kind column refers to this table):
    // the properties indexed for those kinds leave in the same commit, and nothing else of them.
    const kindsOf = new PropertyIndexSchema().declaringColumnsWhoseKindsAreRowsOf(table.name);
    const oneCommit = !!indexRows || kindsOf.length > 0;
    const recordDeleteCount = await this.withRowAndItsIndexRows(oneCommit, undefined, async () => {
      const count = await this.dbDriver.runDml(generateDelete, this.transactionForDriver());
      const deletedIds = recordsToDelete.map((record) => record.id);
      if (indexRows) {
        await indexRows.afterDelete(table, deletedIds, this.newSystemDb());
      }
      if (kindsOf.length > 0) {
        await new PropertyIndexMaintenance().afterDeleteOfKinds(kindsOf, deletedIds, this.newSystemDb());
      }
      return count;
    });
    // The rows' own statement has run: what a watcher is told of as durably deleted
    // (`TableWatcher.afterDeleteDurable`). Asked here, ahead of the cascades, because a throw from
    // any step below leaves these rows deleted and the after-delete watchers unreached; and through
    // `runAfterCommit`, so inside a transaction the telling waits for the commit and never follows
    // a rollback. A table with no such watcher, and a delete its before-delete watchers left with
    // no row, queue nothing. The step is handed its own copy of the list, made here: inside a
    // transaction it runs after the after-delete watchers below, which are handed the delete's list,
    // and a change one of them makes to that list must not change what the step is told.
    if (recordsToDelete.length > 0 && this.tableWatcherRunner.hasAfterDeleteDurableTableWatchers(table)) {
      const durablyDeletedRecords = [...recordsToDelete];
      await this.runAfterCommit(() =>
        this.tableWatcherRunner.runAfterDeleteDurableTableWatchers(table, durablyDeletedRecords, this.newHookDb())
      );
    }
    await this.runCascadeDeletions(table, recordsToDelete);
    await this.runColumnReverseCascadeDeletions(table, recordsToDelete);
    await this.deleteEncryptionTokenRows(table, recordsToDeleteIds as string[]);
    await this.tableWatcherRunner.runAfterDeleteTableWatchers(
      table,
      recordDeleteCount,
      recordsToDelete,
      qb,
      deleteQb,
      this.newHookDb()
    );
    return recordDeleteCount;
  }

  /**
   * Delete, in ONE statement and by `qb` as it stands, rows of a table the library made from a
   * declaration (`EncryptionDerivedTableRegistry`; a property index's two tables). Nothing is read
   * first and no step of {@link delete} runs: such a table has no door for a caller, no cascade and
   * no hook, and its rows are removed by the library's own system code alone, in the transaction of
   * the write they follow. A table watcher is not told of these removals.
   *
   * A system Db's call, and for a derived table only: refused by name for any other caller or
   * table. It is no member of `DbService` and none of a `Transaction`'s operations.
   */
  async deleteDerivedRows<T extends Record>(table: Table<T>, qb: QueryBuilder<T>): Promise<number> {
    if (!this.runAsSystem) {
      throw new Error(`(${table.name}) deleteDerivedRows is for the library's own system code, never a caller's Db`);
    }
    if (!EncryptionDerivedTableRegistry.get(table.name)) {
      throw new Error(`(${table.name}) deleteDerivedRows is for a table the library made from a declaration`);
    }

    const generateDelete = (config: DbDriverDmlStatementConfig) =>
      new StatementFactory<T>().delete(table.name, qb, this.statementConfigFactory.getStatementConfig(config));
    return await this.dbDriver.runDml(generateDelete, this.transactionForDriver());
  }

  /**
   * A column's `beforeDelete` hook cascades the delete through reference columns, with the
   * authority of the write that fired it ({@link newHookDb}).
   */
  private async runColumnBeforeDeletes(table: Table<any>, recordsToDelete: Record[]) {
    for (const columnPropertyName in table.columns) {
      const column = (table.columns as any)[columnPropertyName] as Column<any, any>;
      if (typeof column.beforeDelete !== 'undefined') {
        await column.beforeDelete(table, columnPropertyName, recordsToDelete, this.getTable, this.newHookDb());
      }
    }
  }

  private async runCascadeDeletions(table: Table<any>, deletedRecords: Record[]) {
    const deletedRecordIds = deletedRecords.map((record) => record.id);
    if (deletedRecordIds.length < 1) {
      return;
    }

    if (table.cascadeDeleteReferences().length < 1) {
      return;
    }

    for (const cascadeDeleteReference of table.cascadeDeleteReferences()) {
      const referenceTable = this.getTable(cascadeDeleteReference.table);
      const referenceColumnPropertyName = getColumnPropertyName(referenceTable, cascadeDeleteReference.referenceColumn);
      this.logger.info({
        message: `Executing cascade delete for table: ${table.name}`,
        obj: {
          table: table.name,
          referenceTable: referenceTable.name,
          referenceColumnPropertyName,
          deletedRecordIds,
        },
      });
      const cascadeDeleteQb = new QueryBuilderFactory().getQueryBuilder(referenceTable);
      cascadeDeleteQb.condition({
        field: referenceColumnPropertyName as string,
        operator: 'IN',
        value: deletedRecordIds,
      });
      const deleteCount = await this.delete(referenceTable, cascadeDeleteQb);
      this.logger.info({
        message: `Cascade deleted ${deleteCount} record${deleteCount == 1 ? '' : 's'}`,
      });
    }
  }

  /**
   * Reverse cascades driven by column-level flags on reference columns only.
   * Edges come from the `ReverseCascadeEdgeIndex` (derived once per process from the static
   * table registry) instead of a per-delete scan over every registered table's columns.
   * Supports:
   *  - ReferenceColumn
   *  - DynamicReferenceColumn
   *  - ReferenceArrayColumn (stringified JSON) via LIKE-prefilter + exact check
   */
  private async runColumnReverseCascadeDeletions(table: Table<any>, deletedRecords: Record[]): Promise<void> {
    const deletedIds = deletedRecords.map((r) => r.id);
    if (deletedIds.length === 0) {
      return;
    }

    const deletedIdSet = new Set<string>(deletedIds);
    for (const edge of ReverseCascadeEdgeIndex.get().getEdges(table.name)) {
      const { referencingTable, columnPropertyName } = edge;

      if (edge.refKind === 'dynamicReference') {
        const qb = new QueryBuilderFactory().getQueryBuilder(referencingTable);
        await this.addColumnQueries(referencingTable, qb, 'read');

        qb.condition({ field: edge.dynamicRefTableColumnPropertyName as any, operator: '=', value: table.name as any });
        qb.condition({ field: columnPropertyName as any, operator: 'IN', value: deletedIds as any });

        this.logger.info({
          message: `Executing reverse cascade (dynamic) for table: ${table.name}`,
          obj: { referencingTable: referencingTable.name, columnPropertyName, deletedIds },
        });

        const deleteCount = await this.delete(referencingTable, qb);
        this.logger.info({
          message: `Reverse cascade (dynamic) deleted ${deleteCount} record${deleteCount == 1 ? '' : 's'}`,
        });
      } else if (edge.refKind === 'reference') {
        const qb = new QueryBuilderFactory().getQueryBuilder(referencingTable);
        await this.addColumnQueries(referencingTable, qb, 'read');
        qb.condition({ field: columnPropertyName as any, operator: 'IN', value: deletedIds as any });

        this.logger.info({
          message: `Executing reverse cascade (ReferenceColumn) for table: ${table.name}`,
          obj: { referencingTable: referencingTable.name, columnPropertyName, deletedIds },
        });

        const deleteCount = await this.delete(referencingTable, qb);
        this.logger.info({
          message: `Reverse cascade (ReferenceColumn) deleted ${deleteCount} record${deleteCount == 1 ? '' : 's'}`,
        });
      } else {
        await this.reverseDeleteReferenceArrayHolders(referencingTable, columnPropertyName, deletedIds, deletedIdSet);
      }
    }
  }

  /**
   * Reverse cascade for ReferenceArrayColumn that stores stringified JSON array of IDs.
   * Strategy:
   *  1) LIKE prefilter with %"<id>"% in chunks
   *  2) Exact check in memory via deserialized ReferenceArray._ids
   *  3) Delete by primary key in chunks
   */
  private async reverseDeleteReferenceArrayHolders(
    referencingTable: Table<any>,
    columnPropertyName: string,
    deletedIds: string[],
    deletedIdSet: Set<string>
  ): Promise<void> {
    const likeChunkSize = 100;
    const deleteChunkSize = 1000;

    this.logger.info({
      message: `Executing reverse cascade (ReferenceArrayColumn) for table`,
      obj: { referencingTable: referencingTable.name, columnPropertyName, deletedIdsCount: deletedIds.length },
    });

    for (const idsChunk of this.chunk(deletedIds, likeChunkSize)) {
      const qb = new QueryBuilderFactory().getQueryBuilder(referencingTable);
      await this.addColumnQueries(referencingTable, qb, 'read');

      qb.select({ fields: ['id', columnPropertyName] });
      qb.and([{ field: columnPropertyName, operator: 'IS NOT NULL' }]);

      const likeConds = idsChunk.map((id) => {
        const escaped = String(id).replace(/"/g, '\\"');
        return { field: columnPropertyName, operator: 'LIKE' as const, value: `%"${escaped}"%` };
      });
      qb.or(likeConds);

      const candidates = await this._query(referencingTable, qb);

      const holderIdsToDelete: string[] = [];
      for (const rec of candidates) {
        const refArr = rec[columnPropertyName] as ReferenceArray<Record> | null | undefined;
        const ids = (refArr && (refArr as any)._ids ? (refArr as any)._ids : []) as string[];
        if (!ids?.length) {
          continue;
        }
        if (ids.some((x) => deletedIdSet.has(x))) {
          holderIdsToDelete.push(rec.id);
        }
      }

      if (holderIdsToDelete.length === 0) {
        continue;
      }

      const uniqueIds = Array.from(new Set(holderIdsToDelete));
      for (const delChunk of this.chunk(uniqueIds, deleteChunkSize)) {
        const delQb = new QueryBuilderFactory()
          .getQueryBuilder(referencingTable)
          .condition({ field: 'id', operator: 'IN', value: delChunk });

        const deleteCount = await this.delete(referencingTable, delQb);
        this.logger.info({
          message: `Reverse cascade (ReferenceArrayColumn) deleted ${deleteCount} record${deleteCount == 1 ? '' : 's'}`,
          obj: { referencingTable: referencingTable.name, columnPropertyName, batchSize: delChunk.length },
        });
      }
    }
  }

  /**
   * Run a query. Column queries (scope guards etc.) are always applied.
   *
   * PAGING: this method is also the cursor-window surface — `CursorWindowPager` composes each
   * window as a fresh QueryBuilder (cursor conditions + sort + `paginate(0, windowSize)`)
   * through here, so every window rides the caller's driver, ambient transaction, and column
   * queries. Iterating consumers go through it (`RecordIterator` server-side,
   * `QueryCursorLoader` in the UI) instead of positional `paginate(start, end)` offsets,
   * which drift under concurrent writes (rows slide across window frames).
   */
  async query<T extends R>(table: Table<T>, query: Query<T>, options?: HeldQueryOptions<T>): Promise<T[]> {
    const qb = this.theCodesOwnBuilder(table, query) ?? (await this.builderFor(table, query));
    // A builder that names a property of a column's JSON value is answered from that column's
    // property index. Any other builder takes the path below, untouched: the one thing asked of it
    // is this walk of its parts in memory.
    if (PropertyIndexRead.namesAProperty(qb)) {
      return await this.queryByAProperty(table, qb, options, false);
    }

    // Public query interface always runs column queries
    await this.addColumnQueries(table, qb);

    return this._query(table, qb, options);
  }

  /**
   * A read of rows by a property of a column's JSON value (`ColumnOptions.propertyIndex`,
   * `PropertyIndexRead`): which rows and in what order are read from the column's index table, as
   * the system and under that table's own rule, which is run as this Db's caller (a query that
   * rule adds is asked first and alone, as the system, and what it answers stands in its place as
   * values); the rows themselves are then read by their ids through this Db's own {@link query},
   * so the table's auth block, its column queries and the caller's read options stand on every
   * row answered. The table's column queries are not added to the caller's builder: its parts are
   * read before them.
   */
  private async queryByAProperty<T extends R>(
    table: Table<T>,
    query: Query<T>,
    options: HeldQueryOptions<T> | undefined,
    oneRow: boolean
  ): Promise<T[]> {
    const qb = this.theCodesOwnBuilder(table, query) ?? (await this.builderFor(table, query));
    if (!this.runAsSystem) {
      this.auth.canQuery(table);
    }

    return await new PropertyIndexRead({
      addColumnQueries: (ruledTable, ruledQb) => this.addColumnQueries(ruledTable as Table<any>, ruledQb as any),
      getTable: (tableName) => this.getTable(tableName),
      inOneSnapshot: (read) =>
        this.inOneReadSnapshot((reader) =>
          read({
            rows: (ofTable, ofQb, readOptions) => reader.query(ofTable as Table<any>, ofQb as any, readOptions),
            systemRows: (derivedTable, derivedQb) => reader.newSystemDb().query(derivedTable, derivedQb as any),
            systemRawRows: (ofTable, ofQb) => reader.newSystemDb().queryAggregates(ofTable as Table<any>, ofQb as any),
          })
        ),
    }).rows<T>(table, qb, options, oneRow);
  }

  /**
   * Runs `read` so that the statements it sends through the Db it is handed see the database at
   * one moment. Outside a transaction, on a driver that gives a read-only snapshot
   * (`DbDriver.runInReadSnapshot`), that Db is a fresh instance of this one whose reads ride one
   * snapshot, as do the reads of the system instances it makes; the driver ends the snapshot when
   * `read` settles. Inside a transaction the statements ride it, as every read does, and no
   * snapshot is opened; on a driver that gives none, each statement reads at its own moment, as
   * before. Only reads ride the snapshot: a write is never handed it.
   */
  private async inOneReadSnapshot<V>(read: (reader: Db<R>) => Promise<V>): Promise<V> {
    const driver = this.dbDriver;
    if (
      !driver.runInReadSnapshot ||
      this.readSnapshot !== undefined ||
      this.transactionContextFactory.getTransactionContext().currentTransaction
    ) {
      return await read(this);
    }

    return await driver.runInReadSnapshot(async (snapshot) => {
      const reader = new Db<R>(this.dbDriver, this.getTable, this.transactionContextFactory, this.runAsSystem);
      reader.readSnapshot = snapshot;
      return await read(reader);
    });
  }

  private async _query<T extends R>(table: Table<T>, qb: QueryBuilder, options?: HeldQueryOptions<T>): Promise<T[]> {
    if (!this.runAsSystem) {
      this.auth.canQuery(table);
    }

    const generateQuery = (config: DbDriverQueryStatementConfig) =>
      qb.toSql(this.statementConfigFactory.getStatementConfig(config));
    const serializedRecords = await this.dbDriver.runQuery(generateQuery, this.readerForDriver());
    // One pass over the result set — synchronous when no row needs an await (see
    // `RecordSerializer.deserializeAll`): no promise per row, no yield of the loop between rows.
    const records = await new RecordSerializer<T>(table).deserializeAll(serializedRecords);
    await this.preloadReferences(records, options);
    return records;
  }

  /**
   * Batch-load the result set's references: one IN query per referenced table, grouped
   * across rows and reference-array members, instead of a `get()` per reference (a 30-row
   * window over references was 30 serialized point reads — each through its own default-
   * driver Db). The batch queries ride THIS instance — driver, table resolution, ambient
   * transaction, and authority — so a preload behaves like part of the query that carried
   * it. References already loaded, or serveable from `ReferenceCache` (`Reference.get`
   * consults it per read, deliberately never stamping `_object`), are left untouched. So are the references
   * into a table the options' `admits` does not admit (`PreloadHold`): asked once for each table that has a
   * reference to load.
   */
  private async preloadReferences(records: any[], queryOptions?: HeldQueryOptions<any>) {
    const { preloadReferences } = queryOptions || {};
    if (!preloadReferences?.enabled) {
      return;
    }

    // A table the asker's `admits` does not admit is left as it came: its references stay unloaded.
    const admitted = new Map<string, boolean>();
    const admits = (tableName: string): boolean => {
      if (typeof preloadReferences.admits !== 'function') {
        return true;
      }

      if (!admitted.has(tableName)) {
        admitted.set(tableName, preloadReferences.admits(tableName) === true);
      }
      return admitted.get(tableName) === true;
    };

    const pendingReferences: Reference<any>[] = [];
    const pendingReferenceArrays: ReferenceArray<any>[] = [];
    for (const record of records) {
      for (const [fieldPropertyName, fieldValue] of Object.entries(record)) {
        if (preloadReferences.excludeColumns?.includes(fieldPropertyName)) {
          continue;
        }

        if (preloadReferences.includeColumns && !preloadReferences.includeColumns.includes(fieldPropertyName)) {
          continue;
        }

        if (isInstanceOf(fieldValue, Reference)) {
          const reference = fieldValue as Reference<any>;
          if (
            !reference._object &&
            reference._id &&
            !ReferenceCache.get().get(reference._table, reference._id) &&
            admits(reference._table)
          ) {
            pendingReferences.push(reference);
          }
        } else if (isInstanceOf(fieldValue, ReferenceArray)) {
          const referenceArray = fieldValue as ReferenceArray<any>;
          if (!referenceArray._objects && (referenceArray._ids.length === 0 || admits(referenceArray._table))) {
            pendingReferenceArrays.push(referenceArray);
          }
        }
      }
    }

    const idsByTable = new Map<string, Set<string>>();
    const addIds = (tableName: string, ids: string[]) => {
      if (ids.length === 0) {
        return;
      }
      let tableIds = idsByTable.get(tableName);
      if (!tableIds) {
        tableIds = new Set();
        idsByTable.set(tableName, tableIds);
      }
      for (const id of ids) {
        tableIds.add(id);
      }
    };
    for (const reference of pendingReferences) {
      addIds(reference._table, [reference._id as string]);
    }
    for (const referenceArray of pendingReferenceArrays) {
      addIds(referenceArray._table, referenceArray._ids);
    }

    const rowsByTable = new Map<string, Map<string, any>>();
    await Promise.all(
      Array.from(idsByTable.entries()).map(async ([tableName, tableIds]) => {
        const table = this.getTable(tableName);
        const qb = new QueryBuilderFactory()
          .getQueryBuilder(table)
          .condition({ field: 'id', operator: 'IN', value: Array.from(tableIds) });
        const rows = await this.query(table, qb);
        rowsByTable.set(tableName, new Map(rows.map((row) => [row.id, row])));
      })
    );

    for (const reference of pendingReferences) {
      reference._object = rowsByTable.get(reference._table)?.get(reference._id as string);
    }
    for (const referenceArray of pendingReferenceArrays) {
      const rowsById = rowsByTable.get(referenceArray._table);
      referenceArray._objects = referenceArray._ids
        .map((id) => rowsById?.get(id))
        .filter((row): row is any => row !== undefined);
    }
  }

  async getRowCount<T extends R>(table: Table<T>, query?: Query<T>): Promise<number> {
    if (!this.runAsSystem) {
      this.auth.canQuery(table);
    }

    const qb = this.theCodesOwnBuilder(table, query) ?? (await this.builderFor(table, query));
    qb.aggregate({ function: 'COUNT', resultProp: 'count' });
    await this.addColumnQueries(table, qb);
    const generateQuery = (config: DbDriverQueryStatementConfig) =>
      qb.toSql(this.statementConfigFactory.getStatementConfig(config));
    const result = await this.dbDriver.runQuery(generateQuery, this.readerForDriver());
    return result[0]['count'];
  }

  /**
   * Run a grouped-aggregation query and return the RAW result rows — one object per group,
   * carrying the selected group fields (keyed by their DRIVER COLUMN names), any
   * `timeBucket` dimension (keyed by its `resultProp`), and the aggregate values (keyed by
   * their `resultProp`s). This is the scalable read for reporting rollups (SUM/COUNT per
   * model/day/owner AT the database) — the alternative, `query()` + summing in memory, loads
   * every underlying row and does not survive real data volumes.
   *
   * Rides the same authority as `query()`: table read auth unless run as system, and column
   * queries (e.g. scope pre-filtering) are applied — a scoped caller aggregates only rows it
   * could read. No record deserialization happens: aggregate rows are not records.
   */
  async queryAggregates<T extends R>(table: Table<T>, qb: QueryBuilder<T>): Promise<{ [key: string]: unknown }[]> {
    if (!this.runAsSystem) {
      this.auth.canQuery(table);
    }

    // Its caller is the running code and so is its builder: nothing is added to one that was read from a text.
    if (!QueryBuilder.isTheCodesOwn(qb)) {
      throw new Error(
        `An aggregates read takes a builder the running code made: nothing was read on table: ${table.name}`
      );
    }

    await this.addColumnQueries(table, qb);
    const generateQuery = (config: DbDriverQueryStatementConfig) =>
      qb.toSql(this.statementConfigFactory.getStatementConfig(config));
    return await this.dbDriver.runQuery(generateQuery, this.readerForDriver());
  }

  /**
   * The builder of a query the running code made (its own builder, or a query written as an object),
   * taken as it is and AT ONCE: nothing is waited for, so the table's first column query is asked in
   * the turn the query was made in, as it always was. A column query that reads who is asking (a
   * session's user, the caller's stack) reads it there. Undefined for a builder that was read from a
   * text: {@link builderFor} builds this Db's own from it, and waits to do so.
   */
  private theCodesOwnBuilder<T extends R>(table: Table<T>, query?: Query<T>): QueryBuilder<T> | undefined {
    return !isInstanceOf(query, QueryBuilder) || QueryBuilder.isTheCodesOwn(query)
      ? new QueryBuilderFactory().getQueryBuilder(table, query)
      : undefined;
  }

  /**
   * The builder a call is run with. A caller's own builder, or a query written as an object, is taken
   * as it is. A builder that was read from a text is a description of a query: the Db builds its own
   * builder from it ({@link QueryBuilder.rebuiltFrom}) before anything is added to it or written from
   * it, so the column queries this Db adds land in a builder this Db made. A query inside the
   * description is a query of a table of its own: that table's door is asked and that table's column
   * queries are added to it, as they are to a query of that table made alone.
   *
   * The description of an update or a delete (`forAWrite`) says which rows and nothing else
   * ({@link QueryBuilder.saysOnlyWhichRows}): the rows a write reaches, the rows its watchers are told of
   * and the rows a delete reads first are then the same rows of this table, under its column queries.
   */
  private async builderFor<T extends R>(
    table: Table<T>,
    query?: Query<T>,
    forAWrite: boolean = false
  ): Promise<QueryBuilder<T>> {
    const theCodesOwn = this.theCodesOwnBuilder(table, query);
    if (theCodesOwn) {
      return theCodesOwn;
    }

    const queriesWithin: QueryBuilder<any>[] = [];
    const rebuilt = QueryBuilder.rebuiltFrom(query as QueryBuilder<T>, (within) => queriesWithin.push(within));
    if (forAWrite && !rebuilt.saysOnlyWhichRows()) {
      throw new Error(
        `An update's or a delete's query says which rows and nothing else: nothing was written on table: ${table.name}`
      );
    }

    const qb = new QueryBuilderFactory().getQueryBuilder(table, rebuilt);
    for (const within of queriesWithin) {
      const tableWithin = this.getTable(within.tableName);
      if (!this.runAsSystem) {
        this.auth.canQuery(tableWithin);
      }
      await this.addColumnQueries(tableWithin, within);
    }

    return qb;
  }

  private async addColumnQueries<T extends R>(
    table: Table<T>,
    qb: QueryBuilder<T>,
    operation: 'read' | 'write' | 'delete' = 'read'
  ) {
    for (const columnPropertyName in table.columns) {
      const column = (table.columns as any)[columnPropertyName] as Column<any, any>;
      if (column.options?.addToQuery) {
        await column.options.addToQuery(qb, this.runAsSystem, operation);
      }
    }

    // The column-transform phase of the query model (`QueryBuilder.applyColumnTransforms`):
    // each column's own query contract (`Column.queryTransform` — e.g. an encrypted
    // column's condition/sort translation) is applied by the builder, with this
    // operation's runtime — or rejected loudly at query-build time. Runs on every
    // query/update/delete/count, so callers keep writing exactly what they write today.
    // Imported at call time (module-graph discipline — see Db.init).
    const { TableQueryTransformProvider } = await import('./TableQueryTransformProvider');
    await qb.applyColumnTransforms(
      new TableQueryTransformProvider(this.getTable, {
        runAsSystem: this.runAsSystem,
        query: (verifyTable, verifyQb) => this.query(verifyTable, verifyQb as any),
        systemQuery: (derivedTable, derivedQb) => this.newSystemDb().query(derivedTable, derivedQb as any),
      })
    );
  }

  private async addColumnInsertHooks(table: Table<any>, record: any) {
    for (const columnPropertyName in table.columns) {
      const column = (table.columns as any)[columnPropertyName] as Column<any, any>;
      if (column.options?.onBeforeInsert) {
        await column.options.onBeforeInsert(table, record, this.runAsSystem);
      }
    }
  }

  /** Post-DML mirror of {@link addColumnInsertHooks} — see `ColumnOptions.onAfterInsert`. */
  private async runColumnAfterInsertHooks(table: Table<any>, record: any) {
    for (const columnPropertyName in table.columns) {
      const column = (table.columns as any)[columnPropertyName] as Column<any, any>;
      if (column.options?.onAfterInsert) {
        await column.options.onAfterInsert(table, record, this.runAsSystem);
      }
    }
  }

  /** Update-side twin of {@link addColumnInsertHooks} — see `ColumnOptions.onBeforeUpdate`. */
  private async runColumnBeforeUpdateHooks(table: Table<any>, record: any, rows: UpdateRows) {
    for (const columnPropertyName in table.columns) {
      const column = (table.columns as any)[columnPropertyName] as Column<any, any>;
      if (column.options?.onBeforeUpdate) {
        await column.options.onBeforeUpdate(table, record, this.runAsSystem, rows);
      }
    }
  }

  /**
   * The single-row id a filtered write targets, or undefined when the write is not a single-row
   * id target. Only these qualify for the `onZeroRowFilteredWrite` hook, so a multi-row filtered
   * write that matches nothing is never mistaken for a capability denial. An arbitrary
   * `QueryBuilder` is deliberately NOT introspected (returns undefined) — the id-target paths that
   * matter (`update(table, { id, ... })` and `delete(table, { id })`) come through `record.id` or
   * an `ObjectQuery`.
   */
  private singleRowIdTarget<T extends R>(record?: Partial<T>, query?: Query<T>): string | undefined {
    if (!query) {
      return typeof record?.id === 'string' ? record.id : undefined;
    }
    if (isInstanceOf(query, QueryBuilder)) {
      return undefined;
    }
    const objectQuery = query as ObjectQuery<T>;
    const isAConditionOfTheQuery = Object.prototype.propertyIsEnumerable.call(objectQuery, 'id');
    return isAConditionOfTheQuery && typeof objectQuery.id === 'string' ? objectQuery.id : undefined;
  }

  private async runZeroRowFilteredWriteHooks(
    table: Table<any>,
    id: string,
    operation: 'write' | 'delete',
    record?: any
  ) {
    for (const columnPropertyName in table.columns) {
      const column = (table.columns as any)[columnPropertyName] as Column<any, any>;
      if (column.options?.onZeroRowFilteredWrite) {
        await column.options.onZeroRowFilteredWrite(table, id, operation, this.runAsSystem, record);
      }
    }
  }

  /**
   * Run a transaction.
   *
   * Db instances are STATELESS with respect to transactions: every operation resolves the
   * ambient transaction (AsyncLocalStorage) at call time, so any Db instance used inside the
   * transaction body — whenever it was constructed — rides the transaction. There is no way
   * to issue an operation outside a transaction from inside its body, and no second session
   * is ever acquired inside one (the historical pool-wedge class is unrepresentable —
   * plans/DB_PERF_PLAN.md P2, in the consumer repo).
   *
   * Note: Nested transactions are not supported; will throw.
   *
   * `options.retry` names how the driver re-runs the whole body when the database aborts the
   * transaction (`TransactionRetryPolicy`: the driver's own road when omitted; a bounded policy
   * for best-effort work, past which this throws `TransactionRetryExhaustedError`). Every write
   * inside the body rides this policy; none may name one of its own.
   *
   * Note: work spawned inside the body but NOT awaited by it escapes the transaction's
   * lifetime while still holding its context — such work fails loudly on its next db
   * operation (see TransactionContextData.ended). Await everything inside the body, or run
   * it outside the transaction.
   *
   * Example:
   *
   * ```
   * const db = getDb();
   * const results = await db.runTransaction(async () => {
   *   const emp1 = await db.insert(emplyeeTable, testEmployee1);
   *   const emp2 = await db.insert(emplyeeTable, testEmployee2);
   *   await db.update(emplyeeTable, { department: 'R&D' }, { id: emp1.id });
   *   await someFunctionThatDoesDbOps(db);
   *   return { emp1, emp2 };
   * });
   * ```
   */
  async runTransaction<T>(fn: () => Promise<T>, options?: TransactionOptions): Promise<T> {
    if (this.transactionContextFactory.getTransactionContext().currentTransaction) {
      throw new Error(`Nested transactions are not supported. A transaction is already running in this context.`);
    }

    // Reassigned fresh per driver attempt: drivers may retry `fn` on transient aborts (Spanner's
    // runTransactionAsync does), and hooks queued by a discarded attempt must not survive into
    // the attempt that actually commits. Only the committed attempt's queue is drained below.
    let postCommitHooks: PostCommitHook[] = [];
    const result = await this.dbDriver.runTransaction(async (transaction) => {
      // A fresh ambient store per attempt: the transaction, the attempt's post-commit hook
      // queue (shared by every Db instance created inside — see runAfterCommit), and the
      // ended-tombstone below.
      postCommitHooks = [];
      const contextData: TransactionContextData = { currentTransaction: transaction, postCommitHooks };
      try {
        return await this.transactionContextFactory.runInContext(contextData, fn);
      } finally {
        // Tombstone the store: detached work spawned inside the body still holds it by
        // reference — the flag turns its next db operation into a loud error instead of a
        // silent op on a finished transaction (see transactionForDriver).
        contextData.ended = true;
      }
    }, options);

    // COMMIT BOUNDARY: the driver resolves only after the transaction is durably committed (and
    // rejects on rollback, in which case the queue above is never drained). Hook failures are
    // logged, not thrown — the write already committed, and surfacing a hook error as a
    // transaction failure would report a durable write as failed.
    for (const postCommitHook of postCommitHooks) {
      try {
        await postCommitHook();
      } catch (error: any) {
        this.logger.error({ message: `Post-commit hook failed`, error });
      }
    }

    return result;
  }

  /**
   * Run `hook` once the write unit currently executing is durably committed.
   *
   * - Inside a `runTransaction` scope: the hook is queued on the ambient transaction context and
   *   runs after the transaction COMMITS. Hooks never run on rollback.
   * - Outside a transaction: every DML statement auto-commits when it resolves, so the hook runs
   *   (awaited) immediately. Callers are responsible for invoking this only from points where
   *   the triggering statement has already executed — e.g. `after*` table watchers, never
   *   `before*` ones.
   *
   * For side effects that must observe committed truth — e.g. socket notifications that trigger
   * client refetches: a pre-commit emission lets a client refetch read pre-commit rows and
   * "resurrect" state the transaction is deleting.
   */
  async runAfterCommit(hook: PostCommitHook): Promise<void> {
    const transactionContext = this.transactionContextFactory.getTransactionContext();
    if (transactionContext.currentTransaction) {
      if (!transactionContext.postCommitHooks) {
        // runTransaction is the only opener of transaction scopes and always seeds the queue —
        // an active transaction without one means a second scope owner appeared. Fail loudly
        // rather than run the hook at (wrong) pre-commit time.
        throw new Error(
          `Active transaction context has no post-commit hook queue. Transaction scopes must be opened via Db.runTransaction.`
        );
      }
      transactionContext.postCommitHooks.push(hook);
      return;
    }

    await hook();
  }

  /**
   * The encryption context of a write, when the payload touches encrypted columns: the key
   * owner (the row's permission-source scope owner) whose data key the values encrypt
   * under. Undefined for writes that touch no encrypted column — the serializer then runs
   * exactly as before.
   */
  private async encryptionWriteContext(table: Table<any>, record: any): Promise<{ keyOwner: string } | undefined> {
    const { EncryptedColumns } = await import('./encryption/EncryptedColumns');
    const encryptedColumns = new EncryptedColumns();
    encryptedColumns.ensureSchema(table);
    if (!encryptedColumns.recordTouchesEncryptedColumns(table, record)) {
      return undefined;
    }

    const { EncryptionRecordHooks } = await import('./encryption/EncryptionRecordHooks');
    return { keyOwner: await new EncryptionRecordHooks().resolveKeyOwnerForWrite(table, record) };
  }

  /**
   * What an insert statement's failure becomes for the caller: the typed `DuplicateKeyError` when
   * the driver classifies the backend's refusal as a row already there; any other failure as it
   * came.
   */
  private insertFailure(table: Table<any>, error: unknown): unknown {
    return this.dbDriver.isDuplicateKeyError?.(error) ? new DuplicateKeyError(table.name, error) : error;
  }

  private async updateTouchesEncryptedColumns(table: Table<any>, record: any): Promise<boolean> {
    const { EncryptedColumns } = await import('./encryption/EncryptedColumns');
    const encryptedColumns = new EncryptedColumns();
    encryptedColumns.ensureSchema(table);
    return encryptedColumns.recordTouchesEncryptedColumns(table, record);
  }

  /**
   * Update path for payloads touching encrypted columns. Ciphertext is keyed per row OWNER
   * (the row's scope owner), so one UPDATE statement cannot serve target rows of different
   * owners: the target set is snapshotted (through the caller's own filtered query — the
   * same query-then-act shape `delete` uses), grouped by owner, and updated one DML per
   * owner group with that owner's ciphertext, companions, and search tokens.
   */
  private async updateEncrypted<T extends R>(
    table: Table<T>,
    recordCopy: Partial<T>,
    qb: QueryBuilder<T>,
    options?: TransactionOptions
  ): Promise<number> {
    const targetRows = await this._query(table, qb);
    if (targetRows.length === 0) {
      return 0;
    }

    const { EncryptionRecordHooks } = await import('./encryption/EncryptionRecordHooks');
    const { EncryptionTokenMaintenance } = await import('./encryption/EncryptionTokenMaintenance');
    const hooks = new EncryptionRecordHooks();
    const idsByOwner = new Map<string, string[]>();
    for (const row of targetRows) {
      const owner = await hooks.resolveKeyOwnerForWrite(table, row);
      const ids = idsByOwner.get(owner) ?? [];
      ids.push(row.id);
      idsByOwner.set(owner, ids);
    }

    let recordUpdateCount = 0;
    const tokenMaintenance = new EncryptionTokenMaintenance();
    for (const [owner, ids] of Array.from(idsByOwner.entries())) {
      const recordSerializer = new RecordSerializer<T>(table, { keyOwner: owner });
      const serializedRecord = await recordSerializer.serialize(recordCopy);
      delete serializedRecord['id'];
      const groupQb = new QueryBuilderFactory()
        .getQueryBuilder(table)
        .condition({ field: 'id', operator: 'IN', value: ids as T[keyof T][] });
      const generateUpdate = (config: DbDriverDmlStatementConfig) =>
        new StatementFactory<T>().update(
          table.name,
          serializedRecord as Partial<T>,
          groupQb,
          this.statementConfigFactory.getStatementConfig(config)
        );
      recordUpdateCount += await this.dbDriver.runDml(generateUpdate, this.transactionForDriver(), options);
      await tokenMaintenance.afterUpdate(table, ids, recordCopy, owner, this.newSystemDb());
    }

    return recordUpdateCount;
  }

  /** Deleted rows take their search-token rows with them (no-op for tables without contains columns). */
  private async deleteEncryptionTokenRows(table: Table<any>, deletedIds: string[]): Promise<void> {
    const { EncryptionTokenMaintenance } = await import('./encryption/EncryptionTokenMaintenance');
    await new EncryptionTokenMaintenance().afterDelete(table, deletedIds, this.newSystemDb());
  }

  /**
   * A system instance riding THIS instance's driver and transaction context — for framework
   * machinery beside a caller's operation (search-token upkeep, token-table reads): the
   * derived tables are default-deny for callers, and the ops must ride the caller's ambient
   * transaction.
   */
  private newSystemDb(): Db<any> {
    const systemDb = new Db<any>(this.dbDriver, this.getTable, this.transactionContextFactory, true);
    // The statements of one read see one moment: the system's among them ride this instance's snapshot.
    systemDb.readSnapshot = this.readSnapshot;
    return systemDb;
  }

  /**
   * The Db a hook is handed — a column's `beforeDelete`, a table watcher's hooks: an instance
   * riding THIS instance's driver, tables and transaction context AND its system mode, so the hook
   * runs with the authority of the write that fired it. A hook that opened a Db of its own
   * (`getDb()`, a session-scoped Db) ran as whoever the session held: a system write's follow-on
   * narrowed to that user's rows inside a request, and refused outright in a background context
   * (an account purge, a sweep, a deploy gate), where a scoped table finds no user to scope the
   * query to — the cascade left orphans, the watcher left its rows (a message's topic links, a
   * media row's file) and either swallowed or raised the "No user in scope context" error.
   * Transaction state is instance state ({@link newSelfWrapDb}), so the hook rides the ambient
   * transaction through the shared context and never this instance's own.
   */
  private newHookDb(): Db<any> {
    return new Db<any>(this.dbDriver, this.getTable, this.transactionContextFactory, this.runAsSystem);
  }

  /**
   * A fresh instance for self-wrapping RMW verbs (`updateArrayMembership`, `updatePreserving`)
   * in a transaction. `runTransaction` carries the open transaction as INSTANCE state, and these
   * verbs also serve the `DbService` RPC path, where one long-lived Db instance handles
   * concurrent requests — self-wrapping on `this` would leak one request's transaction into
   * another's ops (or spuriously reject it as a nested transaction). Same driver/tables/system
   * mode; only the transaction state is isolated.
   */
  private newSelfWrapDb(): Db<R> {
    return new Db<R>(this.dbDriver, this.getTable, this.transactionContextFactory, this.runAsSystem);
  }

  /**
   * Runs a row's own statement and the upkeep of its index rows (`ColumnOptions.propertyIndex`,
   * `PropertyIndexMaintenance`) as ONE commit: `body` holds both, and nothing else. A delete of
   * rows that are kinds runs the same way with the properties indexed for those kinds.
   *
   * Inside a transaction the body rides it. Outside one, and for a write its index rows are
   * `indexed` by, a transaction is opened around the body alone, through a fresh instance as the
   * verbs that wrap themselves do ({@link newSelfWrapDb}); the write's own retry policy
   * ({@link ownTransactionOptions}), which governs it only outside a transaction, is handed to that
   * transaction, and `body` is told its statement no longer carries one. The body holds only
   * database work, so a body the database runs again repeats nothing outside the database.
   *
   * A write that is not `indexed` runs its body as it is: the statement is sent exactly as before
   * and no transaction is opened. Every hook before the write has run when this is entered, and
   * every hook after it runs after it returned, which outside a caller's transaction is after its
   * commit, where those hooks ran before.
   */
  private async withRowAndItsIndexRows<V>(
    indexed: boolean,
    options: TransactionOptions | undefined,
    body: (statementOptions: TransactionOptions | undefined) => Promise<V>
  ): Promise<V> {
    if (!indexed || this.transactionContextFactory.getTransactionContext().currentTransaction) {
      return await body(options);
    }

    return await this.newSelfWrapDb().runTransaction(async () => await body(undefined), options);
  }

  /**
   * Whether a column of `table` declares a property index: read from its column options in
   * memory. It is the one thing asked of a table that declares none, on its way to a write.
   */
  private declaresPropertyIndex(table: Table<any>): boolean {
    for (const columnPropertyName in table.columns) {
      if (((table.columns as any)[columnPropertyName] as Column<any, any>)?.options?.propertyIndex) {
        return true;
      }
    }

    return false;
  }

  /**
   * The transaction every driver call rides, resolved from the ambient context AT CALL TIME
   * (statelessness is the safety property: operations inside a transaction body always ride
   * it; operations outside always use the pool). The one remaining failure shape — work that
   * escaped a finished transaction's body while holding its context — throws here by name;
   * handing the driver an ended transaction would fail anyway, with a far worse error.
   */
  private transactionForDriver(): any {
    const context = this.transactionContextFactory.getTransactionContext();
    if (context.ended) {
      throw new Error(
        `Db operation issued in the context of a transaction that already ended: work spawned inside a runTransaction body (and not awaited by it) survived the transaction. Await the work inside the body, or run it outside the transaction.`
      );
    }

    return context.currentTransaction;
  }

  /**
   * What a read hands the driver as its transaction: the ambient transaction, as every driver call
   * does ({@link transactionForDriver}); outside one, this instance's read-only snapshot, where it
   * was made for the statements of one read ({@link inOneReadSnapshot}); else nothing, and the
   * driver reads on the database's own handle.
   */
  private readerForDriver(): any {
    return this.transactionForDriver() ?? this.readSnapshot;
  }

  /**
   * A write's transaction options as the driver takes them: its own, when the write runs outside
   * any transaction and so is a transaction of its own. Inside a transaction the write rides the
   * transaction, whose policy was named on `runTransaction`; a policy named on the write would be
   * one nothing honours — refused by name, never dropped.
   */
  private ownTransactionOptions(options?: TransactionOptions): TransactionOptions | undefined {
    if (options?.retry !== undefined && this.transactionContextFactory.getTransactionContext().currentTransaction) {
      throw new Error(
        `A write inside a transaction cannot name a retry policy of its own: the transaction's policy (runTransaction's options) governs every write in it`
      );
    }

    return options;
  }

  /**
   * The rows of one multi-row insert split into the fewest statements the driver's statement
   * parameter bound admits (`insertMany`): each statement binds `columns × rows` parameters,
   * the columns being the union over the whole batch (what `StatementFactory.insertMany` lists),
   * so the split follows the batch's widest shape rather than the first statement's. One
   * statement when the driver declares no bound.
   */
  private chunkByParameterLimit(rows: SerializedRecord[]): SerializedRecord[][] {
    const limit = this.dbDriver.getStatementParameterLimit?.();
    if (limit === undefined) {
      return [rows];
    }

    const columns = new Set<string>();
    for (const row of rows) {
      for (const column of Object.keys(row)) {
        columns.add(column);
      }
    }
    const rowsPerStatement = Math.max(1, Math.floor(limit / Math.max(1, columns.size)));
    return this.chunk(rows, rowsPerStatement);
  }

  // Utility: simple chunker
  private chunk<T>(arr: T[], size: number): T[][] {
    if (size <= 0) {
      return [arr];
    }
    const out: T[][] = [];
    for (let i = 0; i < arr.length; i += size) {
      out.push(arr.slice(i, i + size));
    }
    return out;
  }
}
