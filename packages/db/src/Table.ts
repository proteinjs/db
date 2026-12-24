import { Loadable, SourceRepository } from '@proteinjs/reflection';
import { CustomSerializableObject } from '@proteinjs/serializer';
import { isRecordColumn, Record } from './Record';
import { TableSerializerId } from './serializers/TableSerializer';
import { ColumnQueryTransform, QueryBuilder, SortCriteria } from '@proteinjs/db-query';
import { Identity, TableOperationsAuth } from './auth/TableAuth';
import { Db } from './Db';
import { EncryptionDerivedTableRegistry } from './encryption/EncryptionDerivedTableRegistry';
import type { PropertyIndexDeclaration } from './propertyIndex/PropertyIndexDeclaration';

export const isTable = (obj: any) => obj.__serializerId === TableSerializerId;

export const getTables = <T extends Record = any>() => SourceRepository.get().objects<Table<T>>('@proteinjs/db/Table');

export const tableByName = (name: string) => {
  const tables = getTables();
  for (const table of tables) {
    if (table.name == name) {
      return ensureDerivedSchema(table);
    }
  }

  // Framework-DERIVED tables (search-token tables beside encrypted columns, the two tables of a
  // property index) are synthesized from column config rather than declared in source, so the
  // reflection registry never sees them (see EncryptionDerivedTableRegistry — a
  // runtime-cycle-free, type-only import).
  const derivedTable = EncryptionDerivedTableRegistry.get(name);
  if (derivedTable) {
    return derivedTable;
  }

  throw new Error(`Unable to find table: ${name}`);
};

/**
 * Every table the library makes from a declaration of a table declared in source: the
 * search-token tables beside encrypted columns and the two tables of each property index. They
 * are no part of `getTables()`, so code that must reach every table of a kind (an account's
 * erasure of its scoped rows, for one) adds these to it.
 *
 * Each declared table is run through its derivations first, so the answer is whole in a process
 * that has not used every table yet, whether or not that process ran the schema sync.
 */
export const getDerivedTables = (): Table<any>[] => {
  for (const table of getTables()) {
    ensureDerivedSchema(table);
  }

  return EncryptionDerivedTableRegistry.list();
};

/**
 * Table instances are constructed ad hoc all over consumer code, and the encryption-derived
 * physical schema (companion columns — see `EncryptedColumns.ensureSchema`) is injected
 * per-instance at the seams that use an instance. Name-based resolution is one of those
 * seams: statement generation and driver column-type lookups resolve the REGISTRY's
 * instance through here, which must carry the same derived columns as the instance the
 * caller handed the Db. A property index's two tables are made and registered at the same
 * place (`PropertyIndexSchema.ensureSchema`). Idempotent (marker-checked); a call-time require
 * keeps the module graph acyclic at load time.
 */
const ensureDerivedSchema = (table: Table<any>): Table<any> => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { EncryptedColumns } =
    require('./encryption/EncryptedColumns') as typeof import('./encryption/EncryptedColumns');
  new EncryptedColumns().ensureSchema(table);
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { PropertyIndexSchema } =
    require('./propertyIndex/PropertyIndexSchema') as typeof import('./propertyIndex/PropertyIndexSchema');
  new PropertyIndexSchema().ensureSchema(table);
  return table;
};

export const getColumnPropertyName = (table: Table<any>, columnName: string) => {
  for (const columnPropertyName in table.columns) {
    const column = table.columns[columnPropertyName];
    if (column.name == columnName) {
      return columnPropertyName;
    }
  }

  return null;
};

export const getColumnByName = (table: Table<any>, columnName: string) => {
  for (const columnPropertyName in table.columns) {
    const column = table.columns[columnPropertyName];
    if (column.name == columnName) {
      return column;
    }
  }

  return null;
};

export const addDefaultFieldValues = async (table: Table<any>, record: any, runAsSystem: boolean) => {
  // Get defaultFieldValue for Record columns first
  const columns = Object.keys(table.columns).sort((a, b) => +!isRecordColumn(a) - +!isRecordColumn(b));

  for (const columnPropertyName of columns) {
    const column = (table.columns as any)[columnPropertyName] as Column<any, any>;
    if (
      column.options?.defaultValue &&
      (typeof record[columnPropertyName] === 'undefined' ||
        column.options?.forceDefaultValue === true ||
        (typeof column.options?.forceDefaultValue === 'function' && column.options.forceDefaultValue(runAsSystem)))
    ) {
      record[columnPropertyName] = await column.options.defaultValue(table, record);
    }
  }
};

export const addUpdateFieldValues = async (table: Table<any>, record: any) => {
  for (const columnPropertyName in table.columns) {
    const column = (table.columns as any)[columnPropertyName] as Column<any, any>;
    if (column.options?.updateValue) {
      const value = await column.options.updateValue(table, record);
      if (value !== undefined) {
        record[columnPropertyName] = value;
      }
    }
  }
};

/**
 * primary key is `id`
 */
/**
 * One act of a record table's LIST ACTIONS — the acts the table's title-row seat carries, on every
 * form factor (the seat's create act is the `+` that opens the new-record form; its delete act
 * removes the selected rows and shows once rows are selected). The framework performs the act by
 * `kind`; the table declares who may see it and what it is called.
 */
export type RecordTableAction = {
  /** Which seat act this declaration configures. */
  kind: 'create' | 'delete';
  /**
   * Who may see the act — the `Table.auth` Identity vocabulary. Undeclared → the act keeps the
   * doors' verdict (`create` from the insert doors, `delete` from the delete doors). Declare when
   * the act is a DOMAIN act rather than the generic operation: an invite is minted by its own
   * service, so the generic insert doors stay closed by design and the create act names the
   * identity the send act serves instead. The act itself stays gated where it runs (the form,
   * the service); this door is the affordance's.
   */
  door?: Identity;
  /**
   * The act's name — tooltip and accessible label — when the generic verb is not what the act
   * IS (an invite is SENT). Undeclared → "Create <table>" / "Delete selected rows".
   */
  label?: string;
};

export abstract class Table<T extends Record> implements Loadable, CustomSerializableObject {
  public __serializerId = TableSerializerId;
  abstract name: string;
  abstract columns: Columns<T>;
  /**
   * `unique: true` creates a UNIQUE index (composite uniqueness lives here; single-column
   * uniqueness can also use `ColumnOptions.unique`). Name unique indexes with a `_unique`
   * suffix — schema metadata classifies unique indexes by that suffix.
   */
  public indexes: { columns: (keyof T)[]; name?: string; unique?: boolean }[] = [];
  /**
   * The names of indexes this table once declared and has since RETIRED. The schema sync drops a
   * physical index of this table by one of these names wherever it finds one — unique or not,
   * whatever the name's suffix — and leaves every other index it does not own alone (an index an
   * operator made by hand is never the sync's to drop). Declaring the name here, beside the index
   * that replaced it, is what makes the drop durable: a migration runs once by its ledger, and an
   * older build whose declaration still carried the name (a rollback) re-creates the index after
   * it, leaving it standing for good. Idempotent — a database without the index is a no-op and a
   * second sync finds nothing. A name here that `indexes` also declares is a contradiction, refused
   * at table load.
   */
  public retiredIndexes: string[] = [];
  /**
   * ROWS THAT LEAVE BY AGE. The database itself deletes a row of this table once the time in `column`
   * is more than `days` days old (Spanner: the table's row deletion policy,
   * `OLDER_THAN(column, INTERVAL days DAY)`). Declare it on a table of temporary rows that nothing
   * else would ever remove, and that may go the moment they are that old.
   *
   * - `column` is a declared time column of the table (`created` is every record's own); `days` is
   *   a whole number of days, 1 or more. A row leaves at `days` days at the earliest and usually
   *   within about three days after; a row whose `column` is null never leaves.
   * - THE SCHEMA SYNC ONLY EVER ADDS IT: with the table at create, and to a live table that carries
   *   none (a table that stood before its declaration; a database restored from a backup, which
   *   comes back without any). An age-out that STANDS is never changed or removed by a start: where
   *   the live one is not the declared one the sync names both and leaves it as it stands, so a build
   *   rolled back to never changes the column or the days of an age-out that stands.
   * - CHANGING THE DAYS OR THE COLUMN is one statement in a migration, shipped with the declaration
   *   it matches (Spanner: `ALTER TABLE t REPLACE ROW DELETION POLICY (OLDER_THAN(column, INTERVAL
   *   days DAY))`). The migration reads first whether one stands: a restored database carries none,
   *   refuses that statement, and gets the declared one from the sync's ADD.
   * - STOPPING ONE TAKES TWO RELEASES. Any build that still declares it ADDS it back at its start to
   *   a table that carries none: a rollback, or an older build's server starting during a rolling
   *   deploy. So the first release removes the declaration, and a later one's migration drops the
   *   age-out (Spanner: `ALTER TABLE t DROP ROW DELETION POLICY`) only once no build that declares
   *   it can start again. Nothing in the database tells an older build that an age-out was stopped
   *   on purpose.
   * - Undeclared (the default): the sync neither reads nor changes the table's age-out. Removing a
   *   declaration therefore leaves the database deleting as before.
   *
   * THE DATABASE DELETES THE ROW, not this library: no cascade, no column `beforeDelete`, no table
   * watcher runs for it. A table whose own declaration gives a delete such work
   * (`cascadeDeleteReferences`, a column with `beforeDelete`, a searchable encrypted column) is
   * refused at table load, and so is a declaration on a driver whose database has no age-out of its
   * own (MariaDB through knex): its rows would never leave. A table that another table's reference
   * column points at cannot carry one either: there the database itself refuses the statement.
   */
  public deleteRowsOlderThan?: { column: keyof T & string; days: number };
  /** When records are deleted, delete records having references pointing to deleted records */
  public cascadeDeleteReferences: () => { table: string; referenceColumn: string }[] = () => [];
  /** Options for configuring SourceRecords (see {@link SourceRecordOptions}) */
  public sourceRecordOptions: SourceRecordOptions<T> = {};
  /**
   * A DURABLE table keeps its rows: no caller deletes them. The delete door is closed on both apis
   * for everyone — break-glass included, whatever `auth` declares — and refuses with a 403
   * `ServiceRefusal` naming the table (`TableAuth.canDelete`). The generic record surfaces derive
   * the same verdict: the record table's seat carries no delete act (a declared `delete` action
   * included), the record form no Delete.
   *
   * Declare it on ledgers — tables whose rows are the record of what happened (the migration
   * ledger's runs, audit and usage events), where a deleted row is history lost. The platform's
   * own system-context code (`getDbAsSystem`) is outside the doors here as everywhere: a durable
   * table's rows leave only by a lifecycle the platform itself declares, or by hand in the
   * database's own console.
   */
  public durable = false;
  /**
   * Presentation the table declares for the GENERIC record surfaces (@proteinjs/db-ui) — the
   * framework renders what tables declare; per-table display choices never hard-code into the
   * generic components. Distinct from `auth.ui`, which gates WHO may see those surfaces.
   */
  public ui?: {
    recordTable?: {
      /**
       * The columns rendered as the record table's row columns, in this order. `created` and
       * `updated` are appended automatically (the record family's shared face) unless already
       * listed. Undeclared tables get the meaningful-data default pick
       * (db-ui `defaultRecordTableColumns`). Declare when the default pick misses a column a
       * human scans for (e.g. the migration ledger's `duration`) or surfaces one that has no
       * business in a row scan (e.g. an invite's redeemable `token` — row hygiene; the record
       * form still carries the full record).
       */
      columns?: (keyof T & string)[];
      /**
       * The record table's default ordering (the sort its default loader applies before any
       * user interaction). Undeclared tables keep the generic `updated` descending. Declare
       * when the rows have a natural reading order the shared face can't know — e.g. the
       * migration ledger reads most-recently-run first, never-run rows last.
       */
      sort?: SortCriteria<T>[];
      /**
       * A table whose rows have their OWN page instead of the generic record form: the record table
       * links each row here (replacing the generic form link), draws no New button and no selection
       * Delete button, and the generic form page replace-navigates stale
       * `/record/form?table=<name>&record=<id>` URLs to this link. Built from the id alone so the
       * redirect never needs a row load.
       */
      recordLink?: (row: Pick<T, 'id'>) => string;
      /**
       * The list actions the record table's title-row seat carries (see `RecordTableAction`).
       * Undeclared, the seat derives the generic pair from the auth doors — create from the
       * insert doors, delete-on-selection from the delete doors — exactly as every table did
       * before this declaration existed. A declared entry CONFIGURES the act of its kind (door
       * and/or label); kinds left undeclared keep the derivation. The seat, not the table, owns
       * placement: every declared act renders in the same seat on desktop and phone. A
       * {@link Table.durable} table's seat carries no delete act, declared or derived.
       */
      actions?: RecordTableAction[];
    };
  };
  public auth?: {
    db?: TableOperationsAuth;
    service?: TableOperationsAuth;
    /**
     * Columns that can never be WRITTEN through the generic `DbService` RPC path: a service-path
     * insert/update that sets one of these to a non-null value is rejected with a clean
     * `ServiceError` before the operation runs (see `TableServiceAuth`). Server-side code using
     * `Db` directly is unaffected. Use when a table must stay client-writable overall but a
     * column's writes are reserved to server logic — e.g. `chat.parent`, which only
     * `FlowConversation.createConversation` may set.
     */
    serviceProtectedColumns?: (keyof T & string)[];
    ui?: {
      recordTable?: Identity;
      recordForm?: Identity;
    };
  };
}

/**
 * A record's data fields: its methods are not columns — a required one (`run`) and an OPTIONAL
 * one (`estimate?`, whose type is the function or `undefined`) alike.
 */
type ExcludeFunctions<T> = {
  [P in keyof T as NonNullable<T[P]> extends Function ? never : P]: T[P];
};

type RequiredProps<T> = {
  [P in keyof ExcludeFunctions<T>]: ExcludeFunctions<T>[P] extends undefined ? never : P;
}[keyof ExcludeFunctions<T>];

type OptionalProps<T> = {
  [P in keyof ExcludeFunctions<T>]: ExcludeFunctions<T>[P] extends undefined ? P : never;
}[keyof ExcludeFunctions<T>];

export type Columns<T> = {
  [P in RequiredProps<T>]: Column<T[P], any>;
} & {
  [P in OptionalProps<T>]?: Column<T[P] | undefined, any>;
};

/**
 * What a column's query transform runs WITH: the current operation's authority and its
 * driver/transaction-riding query runners. Supplied by `Db` per operation
 * (`Db.addColumnQueries`), so a transform's own reads behave like part of the query that
 * carried them.
 */
export interface ColumnQueryRuntime {
  runAsSystem: boolean;
  /** Query with the CALLER's authority (auth + column queries apply). */
  query: (table: Table<any>, qb: QueryBuilder<any>) => Promise<any[]>;
  /** System-authority query — for framework-derived tables that are default-deny to callers. */
  systemQuery: (table: Table<any>, qb: QueryBuilder<any>) => Promise<any[]>;
}

export type Column<T, Serialized> = {
  name: string;
  /**
   * Use to rename column, will find column with `oldName` and change it to `name`.
   *
   * Note: after name change has happened in prod, oldName can be removed.
   */
  oldName?: string;
  options?: ColumnOptions;
  serialize?: (fieldValue: T | null | undefined) => Promise<Serialized | null | undefined>;
  /**
   * The stored value → the field's value. Answers directly when building the value needs no
   * await (every column this package ships does), or with a promise when it does: record
   * hydration (`RecordSerializer.deserializeAll`) awaits only what comes back as a promise, so a
   * result set whose rows all answer directly hydrates synchronously — no promise per row, no
   * yield of the event loop between rows.
   */
  deserialize?: (
    serializedFieldValue: Serialized | null,
    serializedRecord: any
  ) => T | null | void | Promise<T | null | void>;
  /**
   * When true, a hydrated record builds this column's field on the FIRST READ of the field, not
   * at hydration: `deserialize` runs then, once, with the stored value alone (the row is not
   * kept), so a deserializer under this flag reads nothing but its value and answers directly,
   * never with a promise. For a pure, synchronous deserializer whose value costs more to build
   * than to store and is often never read on a row — a DateTime column's moment. The record's
   * shape is unchanged: the field is an own, enumerable property that reads as the deserialized
   * value and takes a write like any other; a stored null reads null, undeferred.
   */
  deserializeOnFirstRead?: boolean;
  /**
   * The column's QUERY-side contract, paralleling `serialize`/`deserialize` on the storage
   * side: how uses of this column in a query (conditions, ORDER BY, aggregation, GROUP BY)
   * translate into uses of what the database actually stores and indexes for it — see
   * `ColumnQueryTransform` (@proteinjs/db-query). Applied by
   * `QueryBuilder.applyColumnTransforms` on every query, through
   * `TableQueryTransformProvider`.
   *
   * A factory rather than a bare transform: translation may consult derived index state
   * (e.g. an encrypted column's token table), so a transform is built per operation with
   * the operation's `ColumnQueryRuntime` — its driver-riding query runners and authority.
   * Derived by the framework for encrypted columns (`EncryptedColumns.ensureSchema`);
   * any column may supply one.
   */
  queryTransform?: (runtime: ColumnQueryRuntime) => ColumnQueryTransform;
  beforeDelete?: (
    table: Table<any>,
    columnPropertyName: string,
    records: any[],
    getTable?: (tableName: string) => Table<any>,
    db?: Db
  ) => Promise<void>;
};

/**
 * Capabilities of an encrypted column. Nested INSIDE the `encrypted` declaration on purpose:
 * `searchable` and `sortKey` only mean anything on an encrypted column (a plaintext column
 * is inherently searchable and sortable through normal SQL), so the invalid state — a
 * search/sort capability declared without encryption — is unrepresentable.
 */
export type EncryptedColumnConfig = {
  /**
   * Index the value for native querying over ciphertext (derived automatically at the
   * database layer — see `EncryptedColumns`):
   * - `'contains'` — word + trigram search tokens, keyed-fingerprinted per owner, serving
   *   the LIKE contains/prefix family with exact results (candidate cover + decrypt-verify).
   * - `'equality'` — one whole-value fingerprint companion column serving `=` / `IN` /
   *   get-by-value as a single indexed lookup (and value uniqueness, per owner).
   * Encrypted columns that are never queried by value declare neither and carry no
   * derivatives — the default.
   */
  searchable?: 'contains' | 'equality';
  /**
   * Native ORDER BY at any scale through a DECLARED bounded reveal: an ordered
   * representation of the value's first `revealPrefix` characters (normalized) is stored
   * beside the ciphertext and the database sorts on it. The leak, stated plainly: raw
   * database access can see each value's first `revealPrefix` characters — nothing else.
   * A conscious, schema-author-declared tradeoff; never the default. Rows sharing a prefix
   * tie-break app-side within the returned page.
   */
  sortKey?: { revealPrefix: number };
};

/**
 * Which rows an update writes, as a column's step before the write is handed them
 * (`ColumnOptions.onBeforeUpdate`).
 */
export type UpdateRows = {
  /**
   * The id of the one row the update names, when it names its row by id: the record's own id, or a
   * query written as an object that holds a string id. An update that names its rows by a builder,
   * or by an object that holds no id, has none.
   */
  id?: string;
  /**
   * The update's own conditions: the caller's query, or the record's id, with the columns' queries
   * for a write as this Db's caller. It is the update's own builder, so what a step adds at its
   * root is ANDed into the conditions the update's rows are chosen by: a step narrows the rows an
   * update writes here. Where the update is one statement, that is the statement's own WHERE, and
   * the narrowing and the write are one. An update that writes an encrypted column chooses its rows
   * by a read under these conditions and writes the rows it read, by id (ciphertext is written per
   * row owner): there what a step adds rules the read. A condition a step adds is used as it is
   * written: the columns' own query transforms have run by then, so a condition on an encrypted
   * column would be compared with what is stored.
   */
  conditions: QueryBuilder<any>;
};

export type ColumnOptions = {
  unique?: { unique: boolean; indexName?: string };
  /**
   * Whether this column's values are stored encrypted (AES-256-GCM under per-owner data
   * keys wrapped by the deployment's master key — see `DbEncryptionConfig`). The value is
   * either `false` (plaintext — said out loud) or a config object:
   *
   * ```ts
   * encrypted: false                             // plaintext (explicit)
   * encrypted: {}                                // encrypted, never queried by value
   * encrypted: { searchable: 'contains' }        // + indexed contains/prefix search
   * encrypted: { searchable: 'equality' }        // + indexed exact-match lookup
   * encrypted: { sortKey: { revealPrefix: 3 } }  // + native ORDER BY via a declared bounded reveal
   * ```
   *
   * Everything downstream — the transparent encrypt/decrypt seam, companion index
   * derivation, query translation, loud contract rejections, lifecycle backfills — is
   * derived automatically at the database layer; callers never write an encrypt or decrypt
   * call. Query shapes outside the contract are rejected at query-build time
   * (`EncryptionQueryTranslator`).
   *
   * When `DbEncryptionConfig.requireEncryptedDeclarations` is on, every text-holding
   * column MUST carry this declaration — registration fails loudly otherwise.
   */
  encrypted?: false | EncryptedColumnConfig;
  /**
   * The column in the reference table `table` is the primary key of the table (`id` unless otherwise specified in the Table definition)
   *
   * Note: use a migration to drop or change an existing foreign key
   */
  references?: { table: string };
  nullable?: boolean;
  /** Value stored on insert */
  defaultValue?: (table: Table<any>, insertObj: any & Record) => Promise<any>;
  /** If true, the `defaultValue` function will always provide the value and override any existing value */
  forceDefaultValue?: boolean | ((runAsSystem: boolean) => boolean);
  /** Value stored on update */
  updateValue?: (table: Table<any>, updateObj: any) => Promise<any>;
  /**
   * When active, `Db.update` strips this column from update payloads — the stored value can never
   * be rewritten through an update (e.g. a ScopedRecord's `scope`: forced on insert, and without
   * this a client-path update could reassign a row into another user's scope).
   */
  immutable?: boolean | ((runAsSystem: boolean) => boolean);
  /**
   * This column says whose row it is (a scoped table's scope column). Where the table that holds a cascading
   * reference (`ReferenceColumn`, `ReferenceArrayColumn` or `DynamicReferenceColumn` with `cascadeDelete`) and
   * the table it names each have such a column, a delete made as the system removes, with each holder, only
   * the rows it names whose column holds that holder's own value; a holder whose value is null takes the rows
   * whose value is null. The option changes nothing else: a cascade made for a person is as it was (which rows
   * a person may delete in the referenced table is that table's own door and its columns' `addToQuery`), and
   * so is a cascade where either table has no such column.
   *
   * - One column per table: a table that marks two is refused when a cascade reads it.
   * - A plain stored value, the same kind in both tables (a string or a number, compared as it is read): a
   *   value that is an object is refused when a cascade reads it.
   * - The holder is read with this column: a delete made as the system whose query leaves it out is refused
   *   where the holder names a row of a table that has such a column too.
   * - Not the key owner of an encrypted column (`DbEncryptionConfig.resolveKeyOwner`: whose data key seals a
   *   cell). In a scoped table both come to the row's scope by default.
   */
  owner?: boolean;
  /** Add conditions to query; called on every query of this table */
  addToQuery?: (qb: QueryBuilder, runAsSystem: boolean, operation: 'read' | 'write' | 'delete') => Promise<void>;
  /**
   * Called before the row's insert DML runs, after defaults and before-insert table watchers.
   * Runs where inserts execute (`Db.insert` — the server; a browser only ever proxies or queues),
   * so guards here hold regardless of where column DEFAULTS were applied (the client `Transaction`
   * path applies them in the browser). Throw to refuse the insert.
   */
  onBeforeInsert?: (table: Table<any>, insertObj: any & Record, runAsSystem: boolean) => Promise<void>;
  /**
   * Called after the row's insert DML SUCCEEDS, before after-insert table watchers. The seam for
   * side-effect writes that are part of the row's birth (e.g. `SharedRecord`'s platform-conferred
   * owner grant): running server-side keeps column defaults pure enough for driverless client
   * contexts, and running after the DML means a failed insert (duplicate id, refused guard) can
   * never leave the side effect behind.
   */
  onAfterInsert?: (table: Table<any>, insertObj: any & Record, runAsSystem: boolean) => Promise<void>;
  /**
   * Called before an update's DML runs, after `updateValue`s and before-update table watchers, with
   * the payload as it will be written. The update-side twin of `onBeforeInsert`: it runs where
   * updates execute (`Db.update`, which `updateArrayMembership` and `updatePreserving` end in), once
   * per update whichever rows the update selects, and on every update of the table — a column reads
   * the payload to see whether the update concerns it (a field the payload leaves `undefined` is not
   * being written). Throw to refuse the update: its own statement is not issued. The before-update
   * table watchers have run by then, and what they wrote themselves stands outside a transaction.
   *
   * `rows` says which rows the update writes ({@link UpdateRows}): the id of its one row when it
   * names its row by id, and its own conditions, which a step may add to.
   */
  onBeforeUpdate?: (table: Table<any>, updateObj: any, runAsSystem: boolean, rows: UpdateRows) => Promise<void>;
  /**
   * Called after an id-targeted SINGLE-ROW filtered write (update or delete) on this table matched
   * ZERO rows in a NON-system context. A column that narrows row visibility by capability (e.g.
   * `SharedRecord`'s permission subquery) implements this to turn a silent 0 — which the caller
   * cannot distinguish from a genuine capability denial — into a typed error. Return normally to
   * leave the 0 as a legitimate no-op (row genuinely absent, or value unchanged for a caller who
   * DOES hold the capability); throw (a `RecordAccessError`) to surface the refusal.
   *
   * Scope is deliberately narrow: only single-row id targets fire it, so a legitimate multi-row
   * filtered write that matches nothing is never mis-flagged, and system-context maintenance
   * writes never reach it.
   *
   * `record` is the payload of the update that matched nothing, as it was to be written. A delete
   * has none, and neither has a write whose own read found no row before its payload was made (a
   * preserving update or a change of membership that finds no row to write).
   */
  onZeroRowFilteredWrite?: (
    table: Table<any>,
    id: string,
    operation: 'write' | 'delete',
    runAsSystem: boolean,
    record?: any
  ) => Promise<void>;
  /**
   * On a column that holds JSON: the library keeps an index table for the properties inside this
   * column, in one transaction with every insert, update and delete of the row, so rows can be
   * narrowed and ordered by a property that is no column. See {@link PropertyIndexDeclaration}
   * for its members and for what a declarer has to know; `PropertyIndex.add` says which
   * properties are indexed. A table that declares none is written exactly as before.
   */
  propertyIndex?: PropertyIndexDeclaration;
  ui?: {
    hidden?: boolean;
    /**
     * The column's display label on the generic record surfaces (table header, form field,
     * phone card label). Undeclared, the surfaces humanize the property name (`startTime` →
     * "Start time"); declare when the property name is not how a human reads the value
     * (the migration ledger's `startTime` reads as "Ran at"). One owner: both surfaces derive
     * from it, so a label can never differ between the table and the form.
     */
    label?: string;
    /**
     * Which section of the record form this column belongs to. The form derives a sane
     * section from the column's type and name (identity strings up top, long text and
     * structured values under Content, everything else under Details, server-managed meta
     * under System); this hint overrides the derivation. Known values map to the canonical
     * sections ('identity' | 'content' | 'details' | 'system'); any other string becomes its
     * own titled section, ordered after Details.
     */
    formGroup?: 'identity' | 'content' | 'details' | 'system' | (string & {});
  };
};

/**
 * The identity of one source-record declaration (a `SourceRecordLoader` in a build): the
 * package that owns it, the reflection qualified name, and the declaration's own name — the
 * loader's class name (or variable name), the part of the qualified name after the package.
 * See `SourceRecordLoaderDeclaration` for the identity paired with the loader itself.
 */
export type SourceRecordDeclarationIdentity = {
  source: string;
  qualifiedName: string;
  name: string;
};

export type SourceRecordOptions<T = any> = {
  /**
   * Fields the sync derives from the DECLARATION ITSELF rather than from its record — for
   * tables whose rows carry facts about their declaration: the migration ledger's `name` is
   * the declaring loader's class name, which no migration author should have to type twice.
   * Called once per declaration per boot; the result is merged over the declared record
   * BEFORE the drift comparison, so the derivation owns those fields (a value typed into the
   * record does not survive it), an existing row missing a derived field is backfilled by the
   * next boot exactly once, and an unchanged derivation never rewrites a row.
   */
  fromDeclaration?: (declaration: SourceRecordDeclarationIdentity) => Partial<T>;
  /**
   * What the source-record sync does with rows it previously loaded from source
   * (`is_loaded_from_source = true`) whose declaration no longer exists:
   * - `'delete'` (default): delete the rows.
   * - `'keep'`: leave the rows untouched (e.g. the migration ledger — run history outlives the
   *   migration class).
   * - `{ update }`: apply the patch to the removed rows — e.g. a machine-account table flagging
   *   removed accounts `{ update: { status: 'deactivated' } }` instead of deleting them. The
   *   patch is applied only to rows whose fields actually differ (idempotent boots), through
   *   `Db.update`, so table watchers observe the write. Re-declaring the record reverts the
   *   patch via normal drift reversion — removal is reversible in source.
   *
   * THE SOFT-REMOVAL CONTRACT: a source-record table that soft-removes (keeps rows on removal —
   * the `{ update }` policy) must adopt its soft-removed rows on re-declaration and re-derive
   * their state from the declaration. Under the default (delete) lifecycle, re-declaration is a
   * plain re-insert and naturally idempotent; a kept row instead still holds the declared id, so
   * a re-declaration whose natural key no longer matches it (renamed while removed) would INSERT
   * into a primary-key collision and fail the boot. The sync therefore widens adoption for these
   * tables: a declaration whose natural key matches nothing re-claims the soft-removed row
   * holding its declared id (same owning package only), reactivating it by re-deriving every
   * declared field — declaration is the source of truth, so no removed-era state (grants,
   * status, natural key) survives re-adoption, while runtime-owned fields the declaration never
   * emits are preserved. Any future soft-removal table inherits this requirement; machine
   * accounts (the `@proteinjs/user` user table) are the first implementer.
   *
   * Rows never loaded from source are structurally untouchable by every policy: the removed
   * reconcile only ever matches `is_loaded_from_source = true`.
   */
  onSourceRemoved?: 'delete' | 'keep' | { update: Partial<T> };
  /**
   * When set, the sync keys records on this column instead of `id` — matching and the removed
   * reconcile both use it. A row the sync already owns (`is_loaded_from_source = true`) matched
   * by natural key keeps its id (the declared id is used only for fresh inserts — an
   * environment's own ids may be referenced from other tables) and, while it is still as the
   * sync left it, has its declared fields brought to the declaration (see the authorship
   * precedence on `SourceRecord.declarationStamp`). Drift comparison excludes `id`, so the id
   * difference converges.
   *
   * A row the sync does NOT own that holds the key is never taken over: a natural key is an
   * identity the world shares (an email a person registered, say), unlike a declared id, which
   * only the declaration mints. The declaration is REFUSED for that boot — the row left exactly
   * as it is, the boot continuing, one warning naming the declaration and the key, counted
   * `refused` in the load summary — and lands as a fresh insert on the first boot after that row
   * is gone. A table whose key is its own world's to mint declares {@link claimRuntimeRows}
   * instead, and such a row is claimed as the product's.
   *
   * Preconditions, validated at boot by the loader (loud failures):
   * - the column is declared unique (`ColumnOptions.unique` or a single-column unique index in
   *   {@link Table.indexes}) — or, with {@link naturalKeyScope}, a unique index over exactly the
   *   scope column and this one;
   * - every declaration provides the natural key, and no two declarations share a value (within
   *   one scope value, when scoped).
   */
  naturalKey?: keyof T & string;
  /**
   * The column that SCOPES the natural key: the key is unique within one value of this column,
   * not across the table (a scoped table's rows keyed `(scope, name)` — a unique index over
   * exactly `[scope, naturalKey]` in {@link Table.indexes}). Two declarations may then share the
   * natural key under different scope values, and every declaration provides both. The sync
   * matches, refuses and reconciles on the pair; a declaration document carries the scope column
   * on every row (`SourceRecordDeclaration.scope` names it). Requires {@link naturalKey}.
   */
  naturalKeyScope?: keyof T & string;
  /**
   * With {@link naturalKey}: a declaration CLAIMS a runtime row holding its key instead of being
   * refused — for a key the table's own world mints and nobody else can hold (a provider's model
   * id, a kind's fixed id), never one a person registers (an email). The claimed row becomes the
   * sync's AS THE PRODUCT'S: it takes the ownership marks and the DECLARATION's stamp, and no
   * declared column is written — so from then on the authorship precedence reads it like any row
   * the sync owns (see `SourceRecord.declarationStamp`): equal to the declaration, it is the
   * declaration's (updated when the declaration moves, removed when it is gone); different, it
   * is kept exactly as it is until the declaration comes to equal it, then re-adopted. This is
   * how a table whose rows were runtime-authored for years closes the loop the day its rows are
   * first declared in a file (every row the file names is claimed, every edit the environment
   * made since stands), and how a file written FROM an environment takes a row that environment
   * added. Counted `adopted` in the load summary. Default false: refused (see {@link naturalKey}).
   */
  claimRuntimeRows?: boolean;
  /**
   * The columns a DECLARATION of this table covers — what the export door renders and what a
   * declaration file may carry (the sync key, and its scope, are always among them; `id` only
   * when it is the key). A column not listed is never exported (a secret stays in the database)
   * and is refused in a declaration file. Undeclared = the table cannot be exported and accepts
   * no declaration file; code-declared records are unaffected.
   */
  declarationColumns?: (keyof T & string)[];
  /**
   * The ROWS a declaration of this table covers, as an equality filter over declaration columns
   * (`{ scope: '<the one scope whose rows are source>' }`, say): the export door renders only the
   * rows that match every listed value, and a declaration file may carry only such rows — a row
   * outside the filter is refused by name at load, since it could never have been exported.
   * Every filter column must be a declaration column (or the key, or its scope). Unset = every
   * row of the table.
   */
  declarationFilter?: Partial<T>;
  /**
   * Declaration columns whose value lives in a SIBLING FILE beside the declaration document
   * rather than inside it — a long text column (an instruction in markdown, say) whose change a
   * reviewer reads as prose, never as a one-line escaped JSON diff. In the document the row
   * carries the sibling's path relative to the document (`<key>/<column>.md`, the scope value
   * before the key when scoped, each value url-encoded) or null; the export door returns each sibling's
   * text beside the document (`SourceRecordExportResult.files`), the pull command writes them,
   * and the loader reads them back byte-for-byte. String-valued columns only; every one must be
   * a declaration column.
   */
  externalColumns?: (keyof T & string)[];
  /**
   * The removal guard against a wrong or empty declaration: one load refuses (loudly, touching
   * nothing on the table) when the rows it would remove exceed this fraction of the
   * declaration-authored rows the build owns on the table — and more than one row, since a
   * single removal is never a wrong-file signal. Default 0.5 (more than half); 1 disables it.
   */
  maxRemovedFraction?: number;
  ui?: {
    hideColumns?: boolean;
  };
};
