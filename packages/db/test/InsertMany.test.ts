import { SourceRepository } from '@proteinjs/reflection';
import { Condition, QueryBuilder, Statement } from '@proteinjs/db-query';
import { CursorWindowPager } from '../src/CursorWindowPager';
import { Db, DbDriver, DbDriverDmlStatementConfig, DbDriverQueryStatementConfig } from '../src/Db';
import {
  PropertyIndexNotStandingError,
  PropertyIndexRead,
  PropertyNotIndexedError,
} from '../src/propertyIndex/PropertyIndexRead';
import { PropertyIndex } from '../src/propertyIndex/PropertyIndex';
import { Table, tableByName } from '../src/Table';
import { Record, RecordSerializer, withRecordColumns } from '../src/Record';
import { BooleanColumn, ObjectColumn, ReferenceArrayColumn, StringColumn } from '../src/Columns';
import { ReferenceArray } from '../src/reference/ReferenceArray';
import { TableWatcher } from '../src/TableWatcher';
import { TableWatcherRunner } from '../src/TableWatcherRunner';
import { DefaultTransactionContextFactory, TransactionContextData } from '../src/transaction/TransactionContextFactory';

/**
 * `Db.insertMany`'s contract against a recording driver (no database): N rows issue ONE statement
 * carrying every row with its defaults; each per-row hook — the before-insert table watcher, the
 * columns' before/after-insert hooks, the after-insert table watcher — fires once per row, in
 * the order given, and sees the row exactly as the single `insert` road shows it; a batch wider
 * than the driver's statement parameter bound splits into the fewest statements that fit; the
 * batch is one transaction (the ambient one, else its own); a refused statement runs no
 * after-phase. What the database does with the statement — every row landing, the rollback of a
 * refused batch — is the drivers' emulator suites' (the reusable CRUD and transaction tests).
 */

interface Doc extends Record {
  title: string;
  note?: string | null;
  flagged?: boolean;
}

type HookEvent = [phase: string, title: string, idPresent: boolean];
const log: HookEvent[] = [];

class DocTable extends Table<Doc> {
  public name = 'insert_many_doc';
  public columns = withRecordColumns<Doc>({
    title: new StringColumn('title', {
      onBeforeInsert: async (_table, record) => {
        log.push(['column.before', record.title, typeof record.id === 'string']);
        record.title = `${record.title}!`;
      },
      onAfterInsert: async (_table, record) => {
        log.push(['column.after', record.title, typeof record.id === 'string']);
      },
    }),
    note: new StringColumn('note'),
    flagged: new BooleanColumn('flagged', { defaultValue: async () => false }),
  });
}

const docTable = new DocTable() as Table<Doc>;

class RecordingWatcher implements TableWatcher<Doc> {
  name(): string {
    return 'RecordingWatcher';
  }

  table(): Table<Doc> {
    return docTable;
  }

  async beforeInsert<T extends Doc>(record: Omit<T, keyof Doc>): Promise<Omit<T, keyof Doc>> {
    const doc = record as unknown as Doc;
    log.push(['watcher.before', doc.title, typeof doc.id === 'string']);
    return { ...record, note: `seen ${doc.title}` };
  }

  async afterInsert<T extends Doc>(record: T): Promise<void> {
    log.push(['watcher.after', record.title, typeof record.id === 'string']);
  }
}

class TestTransactionContextFactory implements DefaultTransactionContextFactory {
  private context: TransactionContextData = {};

  getTransactionContext(): TransactionContextData {
    return this.context;
  }

  async runInContext<T>(context: TransactionContextData, fn: () => Promise<T>): Promise<T> {
    const previous = this.context;
    this.context = context;
    try {
      return await fn();
    } finally {
      this.context = previous;
    }
  }
}

/** Records every DML statement the Db hands it, as the Spanner driver would generate it. */
class RecordingDriver implements DbDriver {
  dml: { sql: string; params: { [name: string]: unknown }; transaction: unknown }[] = [];
  transactions = 0;
  refuse?: (sql: string) => boolean;

  getDbName(): string {
    return 'test';
  }

  async createDbIfNotExists(): Promise<void> {}

  async createDb(): Promise<void> {}

  async dropDb(): Promise<void> {}

  getTableManager(): never {
    throw new Error('not used by these tests');
  }

  async runQuery(): Promise<never[]> {
    return [];
  }

  async runDml(generateStatement: (config: DbDriverDmlStatementConfig) => Statement, transaction?: unknown) {
    const statement = generateStatement({
      useParams: true,
      useNamedParams: true,
      prefixTablesWithDb: false,
      getDriverColumnType: () => 'STRING(MAX)',
    });
    this.dml.push({ sql: statement.sql, params: statement.namedParams?.params ?? {}, transaction });
    if (this.refuse?.(statement.sql)) {
      throw new Error(`refused: ${statement.sql}`);
    }
    return tuplesOf(statement.sql);
  }

  async runTransaction<T>(fn: (transaction: unknown) => Promise<T>): Promise<T> {
    this.transactions += 1;
    return await fn({ id: `transaction-${this.transactions}` });
  }

  getOperationDeadlineMs(): number {
    return 1000;
  }
}

class BoundedDriver extends RecordingDriver {
  constructor(private readonly limit: number) {
    super();
  }

  getStatementParameterLimit(): number {
    return this.limit;
  }
}

const tuplesOf = (sql: string): number => (sql.match(/\(@param\d+/g) ?? []).length;

type SourceRepositoryInternals = { objectCache: { [qualifiedName: string]: unknown[] } };
type TableWatcherRunnerStatics = { tableWatcherMap?: unknown };
const objectCache = () => (SourceRepository.get() as unknown as SourceRepositoryInternals).objectCache;

/** A system Db over `driver`, its watcher map rebuilt from the recording watcher alone. */
const dbOver = (driver: DbDriver): Db<Doc> => {
  (TableWatcherRunner as unknown as TableWatcherRunnerStatics).tableWatcherMap = undefined;
  return new Db<Doc>(driver, () => docTable, new TestTransactionContextFactory(), true);
};

const rowsOf = (titles: string[]): Omit<Doc, keyof Record>[] => titles.map((title) => ({ title }));
const eventsFor = (title: string) => log.filter(([, t]) => t === title || t === `${title}!`);
const shapeOf = (doc: Doc) => ({ title: doc.title, note: doc.note, flagged: doc.flagged });

describe('Db.insertMany', () => {
  let originalWatchers: unknown[] | undefined;

  beforeAll(() => {
    originalWatchers = objectCache()['@proteinjs/db/TableWatcher'];
    objectCache()['@proteinjs/db/TableWatcher'] = [new RecordingWatcher()];
  });

  afterAll(() => {
    if (originalWatchers) {
      objectCache()['@proteinjs/db/TableWatcher'] = originalWatchers;
    } else {
      delete objectCache()['@proteinjs/db/TableWatcher'];
    }
    (TableWatcherRunner as unknown as TableWatcherRunnerStatics).tableWatcherMap = undefined;
  });

  beforeEach(() => {
    log.length = 0;
  });

  test('N rows issue exactly ONE statement, every row in it with its defaults, returned in order', async () => {
    const driver = new RecordingDriver();
    const db = dbOver(driver);

    const inserted = await db.insertMany(docTable, rowsOf(['a', 'b', 'c']));

    expect(driver.dml).toHaveLength(1);
    expect(tuplesOf(driver.dml[0].sql)).toBe(3);
    expect(driver.dml[0].sql).toMatch(/^INSERT INTO `insert_many_doc` \(.+\) VALUES \(.+\), \(.+\), \(.+\);$/);
    expect(inserted.map(shapeOf)).toEqual([
      { title: 'a!', note: 'seen a', flagged: false },
      { title: 'b!', note: 'seen b', flagged: false },
      { title: 'c!', note: 'seen c', flagged: false },
    ]);
    for (const doc of inserted) {
      expect(typeof doc.id).toBe('string');
      expect(doc.created).toBeDefined();
      expect(doc.updated).toBeDefined();
    }
    // The statement carries what the rows carry: the ids the defaults set and the watcher's note.
    const bound = Object.values(driver.dml[0].params);
    for (const doc of inserted) {
      expect(bound).toContain(doc.id);
      expect(bound).toContain(doc.note);
    }
  });

  test('every per-row hook fires once per row, in row order, and sees the row as the single insert shows it', async () => {
    const serial = dbOver(new RecordingDriver());
    for (const row of rowsOf(['a', 'b'])) {
      await serial.insert(docTable, row);
    }
    const serialLog = [...log];
    log.length = 0;

    const batched = dbOver(new RecordingDriver());
    await batched.insertMany(docTable, rowsOf(['a', 'b']));

    // Each row's own sequence — what fired, in what order, with the id already set — is the
    // serial road's exactly.
    for (const title of ['a', 'b']) {
      const serialEvents = serialLog.filter(([, t]) => t === title || t === `${title}!`);
      expect(eventsFor(title)).toEqual(serialEvents);
      expect(eventsFor(title).map(([phase]) => phase)).toEqual([
        'watcher.before',
        'column.before',
        'column.after',
        'watcher.after',
      ]);
    }
    // Across rows, each phase runs in row order; the before-phases of every row precede the
    // statement, the after-phases follow it.
    expect(log.map(([phase, title]) => `${phase}:${title}`)).toEqual([
      'watcher.before:a',
      'column.before:a',
      'watcher.before:b',
      'column.before:b',
      'column.after:a!',
      'watcher.after:a!',
      'column.after:b!',
      'watcher.after:b!',
    ]);
  });

  test("a batch wider than the driver's parameter bound goes as the fewest statements that fit, in order", async () => {
    // Six columns per row (id, created, updated, title, note, flagged); a bound of 13 admits two rows a statement.
    const driver = new BoundedDriver(13);
    const db = dbOver(driver);

    const inserted = await db.insertMany(docTable, rowsOf(['a', 'b', 'c', 'd', 'e']));

    expect(driver.dml.map((statement) => tuplesOf(statement.sql))).toEqual([2, 2, 1]);
    for (const statement of driver.dml) {
      expect(Object.keys(statement.params).length).toBeLessThanOrEqual(13);
    }
    expect(inserted.map((doc) => doc.title)).toEqual(['a!', 'b!', 'c!', 'd!', 'e!']);
    // One transaction around the whole batch: every statement rides the same one.
    expect(driver.transactions).toBe(1);
    expect(new Set(driver.dml.map((statement) => statement.transaction)).size).toBe(1);
  });

  test('the batch rides the ambient transaction when there is one, and opens its own when there is none', async () => {
    const ambient = new RecordingDriver();
    const db = dbOver(ambient);
    await db.runTransaction(async () => {
      await db.insertMany(docTable, rowsOf(['a', 'b']));
    });
    expect(ambient.transactions).toBe(1);
    expect(ambient.dml[0].transaction).toEqual({ id: 'transaction-1' });

    const own = new RecordingDriver();
    await dbOver(own).insertMany(docTable, rowsOf(['a', 'b']));
    expect(own.transactions).toBe(1);
    expect(own.dml[0].transaction).toEqual({ id: 'transaction-1' });
  });

  test('no rows: nothing issued, nothing opened, an empty result', async () => {
    const driver = new RecordingDriver();
    const inserted = await dbOver(driver).insertMany(docTable, []);

    expect(inserted).toEqual([]);
    expect(driver.dml).toHaveLength(0);
    expect(driver.transactions).toBe(0);
    expect(log).toHaveLength(0);
  });

  test('a refused statement fails the batch: the error surfaces and no after-phase runs for any row', async () => {
    const driver = new RecordingDriver();
    driver.refuse = () => true;

    await expect(dbOver(driver).insertMany(docTable, rowsOf(['a', 'b']))).rejects.toThrow('refused');

    expect(driver.dml).toHaveLength(1);
    expect(log.map(([phase]) => phase).filter((phase) => phase.endsWith('.after'))).toEqual([]);
  });
});

/**
 * `Db.update`'s contract for a column's own step before the write (`ColumnOptions.onBeforeUpdate`, the
 * update-side twin of the before-insert hook pinned above), against the same recording driver: the step runs
 * once an update, after the columns' update values and the before-update table watcher, with the payload as it
 * is written and the caller's authority, on every update of the table; it is told which rows the update writes
 * (the id of its one row when it names its row by id, and its own conditions, which a step may add to); a step
 * that throws refuses the update and its own statement is not issued; the two roads that end in `update` reach
 * it; and a write that matched nothing hands the column's own step the payload. Joined here: this file already
 * holds the recording driver and the transaction context these cases stand on.
 */

interface Page extends Record {
  title?: string;
  stamp?: string;
  locked?: string;
  body?: { text?: string; style?: string };
  parts?: ReferenceArray<Page>;
}

type StepEvent = {
  phase: 'watcher.before' | 'column.step' | 'column.matched-nothing' | 'watcher.after';
  /** The column whose step it is. */
  column?: 'title' | 'stamp';
  payload: Partial<Page>;
  asSystem?: boolean;
  /** The id of the one row the update names, as the step was told it: null when it was told none. */
  rowId?: string | null;
  /** The update's own conditions as the step found them: each as [field, operator, value], by field. */
  where?: [string, string, unknown][];
};
const steps: StepEvent[] = [];
/** The payloads the title column's step refuses: set by a case, cleared before each. */
let refused: (payload: Partial<Page>) => boolean = () => false;
/** A condition the title column's step adds to the update's own conditions: set by a case, cleared before each. */
let narrowedBy: Condition<Page> | undefined;
/** The conditions a builder holds, each as [field, operator, value], by field. */
const whereOf = (qb: QueryBuilder<any>): [string, string, unknown][] =>
  (qb.graph.nodes() as string[])
    .map((nodeId) => qb.graph.node(nodeId))
    .filter((node) => node?.type === 'CONDITION')
    .map((node): [string, string, unknown] => [node.field, node.operator, node.value])
    .sort(([a], [b]) => a.localeCompare(b));

class PageTable extends Table<Page> {
  public name = 'update_step_page';
  /** Every door open to everyone: a session Db reaches the write with no user to resolve. */
  public auth: Table<Page>['auth'] = { db: { all: 'public' } };
  public columns = withRecordColumns<Page>({
    title: new StringColumn('title', {
      onBeforeUpdate: async (table, updateObj, runAsSystem, rows) => {
        steps.push({
          phase: 'column.step',
          column: 'title',
          payload: { ...updateObj },
          asSystem: runAsSystem,
          rowId: rows.id ?? null,
          where: whereOf(rows.conditions),
        });
        if (narrowedBy) {
          rows.conditions.condition(narrowedBy);
        }
        if (refused(updateObj)) {
          throw new Error(`the title column refuses this update of ${table.name}`);
        }
      },
      // The step of a write that matched nothing: this suite's driver answers every update with no row.
      onZeroRowFilteredWrite: async (_table, id, operation, runAsSystem, record) => {
        steps.push({
          phase: 'column.matched-nothing',
          column: 'title',
          payload: { ...record },
          asSystem: runAsSystem,
          rowId: `${operation}:${id}`,
        });
      },
    }),
    stamp: new StringColumn('stamp', {
      updateValue: async () => 'stamped',
      // A second column with a step of its own: every declaring column's step runs, in the table's column order.
      // Declared with three arguments: a step that does not ask about the rows.
      onBeforeUpdate: async (_table, updateObj, runAsSystem) => {
        steps.push({ phase: 'column.step', column: 'stamp', payload: { ...updateObj }, asSystem: runAsSystem });
      },
    }),
    locked: new StringColumn('locked', {
      immutable: true,
      // The table's own rule for a person's write: it is among the conditions a step finds.
      addToQuery: async (qb, runAsSystem, operation) => {
        if (!runAsSystem && operation === 'write') {
          qb.condition({ field: 'locked', operator: 'IS NULL' });
        }
      },
    }),
    body: new ObjectColumn<Page['body']>('body'),
    parts: new ReferenceArrayColumn<Page>('parts', 'update_step_page', false),
  });
}

const pageTable = new PageTable() as Table<Page>;

class PageWatcher implements TableWatcher<Page> {
  name(): string {
    return 'PageWatcher';
  }

  table(): Table<Page> {
    return pageTable;
  }

  async beforeUpdate<T extends Page>(record: Partial<T>): Promise<Partial<T>> {
    steps.push({ phase: 'watcher.before', payload: { ...record } });
    return { ...record, stamp: `${record.stamp}+watched` };
  }

  async afterUpdate<T extends Page>(_recordUpdateCount: number, record: Partial<T>): Promise<void> {
    steps.push({ phase: 'watcher.after', payload: { ...record } });
  }
}

/** A recording driver whose reads answer the rows a case seats, as the table's own serializer stores them. */
class AnsweringDriver extends RecordingDriver {
  rows: unknown[] = [];

  async runQuery(): Promise<never[]> {
    return this.rows as never[];
  }
}

/** A Db over `driver` for a person (`asSystem` false) or the system, its watcher map rebuilt from the page watcher alone. */
const pageDbOver = (driver: DbDriver, asSystem: boolean): Db<Page> => {
  (TableWatcherRunner as unknown as TableWatcherRunnerStatics).tableWatcherMap = undefined;
  return new Db<Page>(driver, () => pageTable, new TestTransactionContextFactory(), asSystem);
};

/** The title column's steps: the column whose step a case makes refuse. */
const columnSteps = () => steps.filter((step) => step.phase === 'column.step' && step.column === 'title');

describe("Db.update: a column's own step before the write", () => {
  let originalWatchers: unknown[] | undefined;

  beforeAll(() => {
    originalWatchers = objectCache()['@proteinjs/db/TableWatcher'];
    objectCache()['@proteinjs/db/TableWatcher'] = [new PageWatcher()];
  });

  afterAll(() => {
    if (originalWatchers) {
      objectCache()['@proteinjs/db/TableWatcher'] = originalWatchers;
    } else {
      delete objectCache()['@proteinjs/db/TableWatcher'];
    }
    (TableWatcherRunner as unknown as TableWatcherRunnerStatics).tableWatcherMap = undefined;
  });

  beforeEach(() => {
    steps.length = 0;
    refused = () => false;
    narrowedBy = undefined;
  });

  test("an update runs each declaring column's step once, in column order, after the update values and the before-update watcher, with the payload as it is written, the caller's authority and the rows it writes, and then issues its statement", async () => {
    const driver = new RecordingDriver();

    await pageDbOver(driver, false).update(pageTable, { id: 'p1', title: 'new', locked: 'never written' });

    // Both declaring columns' steps, in the table's column order, between the watcher's two hooks. The write
    // matched no row (this suite's driver answers none), so the title column's step for that ran after it.
    expect(steps.map((step) => [step.phase, step.column])).toEqual([
      ['watcher.before', undefined],
      ['column.step', 'title'],
      ['column.step', 'stamp'],
      ['column.matched-nothing', 'title'],
      ['watcher.after', undefined],
    ]);
    const [step] = columnSteps();
    // As written: the value the stamp column set as the watcher left it, and nothing of the column no update writes.
    expect(step.payload).toMatchObject({ id: 'p1', title: 'new', stamp: 'stamped+watched' });
    expect(step.payload).not.toHaveProperty('locked');
    expect(step.asSystem).toBe(false);
    expect(driver.dml).toHaveLength(1);
    expect(driver.dml[0].sql).toMatch(/^UPDATE /);
    expect(driver.dml[0].sql).toContain('update_step_page');
    const bound = Object.values(driver.dml[0].params);
    expect(bound).toEqual(expect.arrayContaining(['new', 'stamped+watched']));
    expect(bound).not.toContain('never written');
    // The rows it writes, as the step is told them: the id of its one row, and its own conditions (the id and the
    // table's own rule for a person's write).
    expect([step.rowId, step.where]).toEqual([
      'p1',
      [
        ['id', '=', 'p1'],
        ['locked', 'IS NULL', null],
      ],
    ]);
    // The write that matched nothing hands the column's step for that the payload as it was to be written.
    const [matchedNothing] = steps.filter((each) => each.phase === 'column.matched-nothing');
    expect([matchedNothing.rowId, matchedNothing.asSystem]).toEqual(['write:p1', false]);
    expect(matchedNothing.payload).toMatchObject({ id: 'p1', title: 'new', stamp: 'stamped+watched' });
    expect(matchedNothing.payload).not.toHaveProperty('locked');

    // The system's update is told so; an update of the rows a query selects is one update and one step.
    steps.length = 0;
    await pageDbOver(new RecordingDriver(), true).update(pageTable, { title: 'every' }, { stamp: 'old' });
    expect(columnSteps().map((each) => [each.payload.title, each.asSystem, each.rowId, each.where])).toEqual([
      ['every', true, null, [['stamp', '=', 'old']]],
    ]);

    // An update names its one row by the record's id, or by a query written as an object that holds an id. Rows
    // named by a builder are named by conditions, whatever id the record holds beside it.
    const toldOf = async (update: (db: Db<Page>) => Promise<number>) => {
      steps.length = 0;
      await update(pageDbOver(new RecordingDriver(), false));
      return columnSteps().map((each) => each.rowId);
    };
    expect(await toldOf((db) => db.update(pageTable, { title: 'by a query that holds an id' }, { id: 'p2' }))).toEqual([
      'p2',
    ]);
    expect(
      await toldOf((db) => db.update(pageTable, { title: 'by a query that holds none' }, { title: 'old' }))
    ).toEqual([null]);
    expect(
      await toldOf((db) =>
        db.update(
          pageTable,
          { id: 'p1', title: 'by a builder' },
          new QueryBuilder<Page>(pageTable.name).condition({ field: 'id', operator: 'IN', value: ['p1'] })
        )
      )
    ).toEqual([null]);
    // An id is the row's when it is one of the query's own conditions: an object that only inherits one names
    // its rows by the conditions it does hold.
    const inheritsAnId = Object.assign(Object.create({ id: 'p3' }), { title: 'old' });
    expect(
      await toldOf((db) => db.update(pageTable, { title: 'by a query that inherits an id' }, inheritsAnId))
    ).toEqual([null]);
    // No query is no query, however it is said: the record's id names the row.
    expect(
      await toldOf((db) =>
        db.update(pageTable, { id: 'p4', title: 'with a query that is null' }, null as unknown as undefined)
      )
    ).toEqual(['p4']);

    // The conditions a step is handed are the update's own: what a step adds is in that update's statement.
    steps.length = 0;
    narrowedBy = { field: 'stamp', operator: '=', value: 'only this stamp' };
    const narrowed = new RecordingDriver();
    await pageDbOver(narrowed, false).update(pageTable, { id: 'p1', title: 'narrowed' });
    expect(narrowed.dml).toHaveLength(1);
    expect(narrowed.dml[0].sql).toMatch(/WHERE .*`stamp` = /);
    expect(Object.values(narrowed.dml[0].params)).toEqual(expect.arrayContaining(['narrowed', 'only this stamp']));
  });

  test("a step that throws refuses the update: the caller gets the step's own error, the update's own statement is not issued and nothing after the write runs", async () => {
    const driver = new RecordingDriver();
    refused = (payload) => payload.title === 'not this one';

    await expect(pageDbOver(driver, false).update(pageTable, { id: 'p1', title: 'not this one' })).rejects.toThrow(
      'the title column refuses this update of update_step_page'
    );

    expect(driver.dml).toHaveLength(0);
    // The first step's refusal ends the update there: no later column's step, no statement, nothing after.
    expect(steps.map((step) => [step.phase, step.column])).toEqual([
      ['watcher.before', undefined],
      ['column.step', 'title'],
    ]);
    // The system's update is refused the same way: the step is handed the authority and decides for itself.
    await expect(pageDbOver(driver, true).update(pageTable, { id: 'p1', title: 'not this one' })).rejects.toThrow(
      'the title column refuses this update of update_step_page'
    );
    expect(driver.dml).toHaveLength(0);
    // An update the step lets through is written.
    await pageDbOver(driver, false).update(pageTable, { id: 'p1', title: 'this one' });
    expect(driver.dml).toHaveLength(1);
  });

  test('a change of membership and a preserving update end in an update: each runs the step with what it writes, and a refusal there writes nothing', async () => {
    const driver = new AnsweringDriver();
    driver.rows = [
      await new RecordSerializer(pageTable).serialize({
        id: 'p1',
        body: { text: 'kept', style: 'old' },
        parts: new ReferenceArray<Page>('update_step_page', ['a']),
      }),
    ];
    const db = pageDbOver(driver, false);
    const addPart = (id: string) =>
      db.updateArrayMembership(pageTable, {
        recordId: 'p1',
        columnPropertyName: 'parts',
        ops: [{ op: 'add', id, afterId: 'a' }],
      });
    const typeOver = () =>
      db.updatePreserving(pageTable, { id: 'p1', body: { text: 'typed over', style: 'new' } }, [
        { columnPropertyName: 'body', paths: ['text'] },
      ]);

    await addPart('b');
    // The payload carries no title and the title column's step still runs: a step reads the payload it is handed.
    expect(columnSteps().map((step) => [step.payload.title, step.payload.parts?._ids])).toEqual([
      [undefined, ['a', 'b']],
    ]);

    steps.length = 0;
    await typeOver();
    expect(columnSteps().map((step) => step.payload.body)).toEqual([{ text: 'kept', style: 'new' }]);
    expect(driver.dml).toHaveLength(2);

    refused = () => true;
    await expect(addPart('c')).rejects.toThrow('the title column refuses this update of update_step_page');
    await expect(typeOver()).rejects.toThrow('the title column refuses this update of update_step_page');
    expect(driver.dml).toHaveLength(2);

    // A preserving update whose own read finds no row has made no payload: the step of a write that matched
    // nothing is told the row and handed none.
    steps.length = 0;
    refused = () => false;
    driver.rows = [];
    expect(await typeOver()).toBe(0);
    expect(
      steps.filter((each) => each.phase === 'column.matched-nothing').map((each) => [each.rowId, each.payload])
    ).toEqual([['write:p1', {}]]);
    expect(driver.dml).toHaveLength(2);
  });
});

/**
 * What an update of a table that declares a property index sends (`ColumnOptions.propertyIndex`),
 * by statements: one that names no column its index rows are made from is sent exactly as an
 * update of any table is. What the database then holds is the first driver's emulator suite's.
 */
describe('an update of a table that declares a property index', () => {
  interface Sheet extends Record {
    form?: string | null;
    title?: string | null;
    facts?: { [property: string]: unknown } | null;
  }

  const sheetTable = new (class extends Table<Sheet> {
    public name = 'update_indexed_sheet';
    public columns = withRecordColumns<Sheet>({
      form: new StringColumn('form'),
      title: new StringColumn('title'),
      facts: new ObjectColumn<Sheet['facts']>('facts', { propertyIndex: { kind: 'form' } }),
    });
    public indexes: Table<Sheet>['indexes'] = [{ columns: ['form'] }];
  })() as Table<Sheet>;

  /** Counts reads, and answers every write as having written one row. */
  class CountingDriver extends RecordingDriver {
    reads = 0;

    async runQuery(): Promise<never[]> {
      this.reads += 1;
      return [];
    }

    async runDml(generateStatement: (config: DbDriverDmlStatementConfig) => Statement, transaction?: unknown) {
      await super.runDml(generateStatement, transaction);
      return 1;
    }
  }

  const dbOn = (driver: DbDriver): Db<Sheet> =>
    new Db<Sheet>(
      driver,
      (tableName) => (tableName === sheetTable.name ? sheetTable : tableByName(tableName)),
      new TestTransactionContextFactory(),
      true
    );

  test('naming no column the index rows are made from: one statement, no transaction and no read; naming the JSON column: one transaction around the statement and the read of the row’s index rows', async () => {
    // The tables this start declares in source: the sheet table and nothing else.
    const objects = jest
      .spyOn(SourceRepository.get(), 'objects')
      .mockImplementation(((type: string) => (type === '@proteinjs/db/Table' ? [sheetTable] : [])) as any);
    try {
      const unconcerned = new CountingDriver();
      await dbOn(unconcerned).update(sheetTable, { id: 'sheet-1', title: 'renamed' });

      expect(unconcerned.dml).toHaveLength(1);
      expect(unconcerned.dml[0].transaction).toBeUndefined();
      expect(unconcerned.transactions).toBe(0);
      expect(unconcerned.reads).toBe(0);

      const concerned = new CountingDriver();
      await dbOn(concerned).update(sheetTable, { id: 'sheet-1', facts: { pages: 3 } });

      expect(concerned.transactions).toBe(1);
      expect(concerned.dml.map((statement) => statement.transaction)).toEqual([{ id: 'transaction-1' }]);
      expect(concerned.reads).toBe(1);
    } finally {
      objects.mockRestore();
    }
  });
});

/**
 * What a read by a property sends (`PropertyIndexRead`), by statements and in their order, and what
 * it refuses before it sends any. The rows a reader then gets are the first driver's emulator
 * suite's; these facts read none.
 */
describe('a read by a property, by what is sent', () => {
  interface Ledger extends Record {
    keeper?: string;
    form?: string | null;
    title?: string | null;
    facts?: { [property: string]: unknown } | null;
  }

  /** Whose rows the stand-in kind's rule lets a caller read: one keeper, as a scoped kind's rule does, unless a case says more. */
  let readable: string[] = ['ada'];

  /** A stand-in for a kind's function: one column that says whose a row is, with a rule that adds its values to a caller's read. */
  const withKeeperColumns = (columns: any): any =>
    Object.assign(
      {
        keeper: new StringColumn(
          'keeper',
          {
            addToQuery: async (qb: QueryBuilder, runAsSystem: boolean) => {
              if (!runAsSystem) {
                qb.condition({ field: 'keeper', operator: 'IN', value: readable });
              }
            },
          },
          36
        ),
      },
      withRecordColumns<any>(columns)
    );

  const ledgerTable = new (class extends Table<Ledger> {
    public name = 'read_indexed_ledger';
    public auth: Table<Ledger>['auth'] = { db: { all: 'public' } };
    public columns: Table<Ledger>['columns'] = withKeeperColumns({
      form: new StringColumn('form'),
      title: new StringColumn('title'),
      facts: new ObjectColumn<Ledger['facts']>('facts', {
        propertyIndex: { kind: 'form', columns: withKeeperColumns },
      }),
    });
    public indexes: Table<Ledger>['indexes'] = [{ columns: ['form'] }];
  })() as Table<Ledger>;

  /** What the second stand-in kind's rule adds to a caller's read: its query of who may read which cabinet, a group that holds that query, a question in two steps, or nothing. */
  type CabinetRule = 'a query' | 'a group that holds a query' | 'a question in two steps' | 'nothing';
  let cabinetRule: CabinetRule = 'a query';

  interface CabinetReader extends Record {
    cabinet: string;
    reader: string;
  }

  /** Who may read the rows of a cabinet: one row for each reader. The cabinet's column is stored under a name of its own. */
  const cabinetReaderTable = new (class extends Table<CabinetReader> {
    public name = 'read_indexed_cabinet_reader';
    public columns = withRecordColumns<CabinetReader>({
      cabinet: new StringColumn('cabinet_id', {}, 36),
      reader: new StringColumn('reader', {}, 36),
    });
  })() as Table<CabinetReader>;

  const cabinetsAdaReads = () =>
    new QueryBuilder<CabinetReader>(cabinetReaderTable.name)
      .select({ fields: ['cabinet'] })
      .condition({ field: 'reader', operator: '=', value: 'ada' });

  /**
   * A stand-in for the function of a kind whose rows belong to a record that several callers read:
   * one column that says which cabinet a row is in, with a rule that narrows a caller's read by a
   * query of the cabinets that caller reads.
   */
  const withCabinetColumns = (columns: any): any =>
    Object.assign(
      {
        cabinet: new StringColumn(
          'cabinet',
          {
            addToQuery: async (qb: QueryBuilder, runAsSystem: boolean) => {
              if (runAsSystem || cabinetRule === 'nothing') {
                return;
              }
              if (cabinetRule === 'a query') {
                qb.condition({ field: 'cabinet', operator: 'IN', value: cabinetsAdaReads() });
                return;
              }
              if (cabinetRule === 'a question in two steps') {
                qb.caseWhen({
                  when: { field: 'cabinet', operator: 'IN', value: ['c-1', 'c-2'] },
                  then: { field: 'cabinet', operator: '=', value: 'c-1' },
                  otherwise: false,
                });
                return;
              }
              qb.or([
                { field: 'cabinet', operator: 'IN', value: cabinetsAdaReads() },
                { field: 'cabinet', operator: '=', value: 'open to all' },
              ]);
            },
          },
          36
        ),
      },
      withRecordColumns<any>(columns)
    );

  interface Folder extends Record {
    cabinet?: string;
    form?: string | null;
    /** Copied onto each index row: an order a read can name. */
    shelved?: string | null;
    facts?: { [property: string]: unknown } | null;
  }

  const folderTable = new (class extends Table<Folder> {
    public name = 'read_indexed_folder';
    public auth: Table<Folder>['auth'] = { db: { all: 'public' } };
    public columns: Table<Folder>['columns'] = withCabinetColumns({
      form: new StringColumn('form'),
      shelved: new StringColumn('shelved'),
      facts: new ObjectColumn<Folder['facts']>('facts', {
        propertyIndex: { kind: 'form', columns: withCabinetColumns, include: ['shelved'] },
      }),
    });
    public indexes: Table<Folder>['indexes'] = [{ columns: ['form'] }];
  })() as Table<Folder>;

  /** Keeps every read it is handed, as the first driver would write it (its text, and the values it binds), and answers each from a script, in order. */
  class ScriptedReads extends RecordingDriver {
    read: string[] = [];
    bound: unknown[][] = [];
    answers: { [storedName: string]: unknown }[][] = [];

    async runQuery(generateStatement?: (config: DbDriverQueryStatementConfig) => Statement): Promise<never[]> {
      if (!generateStatement) {
        return [];
      }

      const { sql, namedParams } = generateStatement({
        useParams: true,
        useNamedParams: true,
        prefixTablesWithDb: false,
        getDriverColumnType: () => 'STRING(MAX)',
        // As the first driver sets case aside: the column is lowered where a condition asks for that.
        handleCaseSensitivity: (_tableName, columnName, caseSensitive) =>
          caseSensitive ? columnName : `LOWER(${columnName})`,
        forceIndexExpression: (indexName) => `@{FORCE_INDEX=${indexName}}`,
        oneReadOfEachSideExpression: () => '@{JOIN_METHOD=HASH_JOIN}',
      });
      this.read.push(sql);
      this.bound.push(Object.values(namedParams?.params ?? {}));
      return (this.answers.shift() ?? []) as never[];
    }

    /** The table each read was of, in the order sent. */
    tablesRead(): (string | undefined)[] {
      return this.read.map((sql) => /FROM `(\w+)`/.exec(sql)?.[1]);
    }
  }

  /** A scripted driver that gives a read-only snapshot, and keeps what each read was handed as its transaction. */
  class SnapshotReads extends ScriptedReads {
    handed: unknown[] = [];
    opened = 0;
    ended = 0;

    async runQuery(
      generateStatement?: (config: DbDriverQueryStatementConfig) => Statement,
      transaction?: unknown
    ): Promise<never[]> {
      this.handed.push(transaction);
      return await super.runQuery(generateStatement);
    }

    async runInReadSnapshot<T>(fn: (snapshot: unknown) => Promise<T>): Promise<T> {
      this.opened += 1;
      try {
        return await fn({ snapshot: this.opened });
      } finally {
        this.ended += 1;
      }
    }
  }

  const registered = (state: string) => ({
    id: 'property-1',
    kind: 'letter',
    property: 'pages',
    property_type: 'number',
    state,
  });
  const lettersByPages = () =>
    new QueryBuilder<Ledger>(ledgerTable.name)
      .condition({ field: 'form', operator: '=', value: 'letter' })
      .sort([{ field: 'facts', property: 'pages', desc: true }]);

  /** Folders of one form by their pages, the largest first, in the cabinets a read names, where it names any. */
  const foldersByPages = (cabinets?: string[]) => {
    const qb = new QueryBuilder<Folder>(folderTable.name).condition({ field: 'form', operator: '=', value: 'letter' });
    if (cabinets) {
      qb.condition({ field: 'cabinet', operator: 'IN', value: cabinets });
    }
    return qb.sort([{ field: 'facts', property: 'pages', desc: true }]).paginate({ start: 0, end: 2 });
  };
  const indexRowOf = (rowId: string, pages: number) => ({
    row_id: rowId,
    empty: false,
    text_value: '',
    number_value: pages,
    time_value: '0001-01-01T00:00:00.000Z',
  });
  const FOLDER_PROPERTIES = 'read_indexed_folder_facts_properties';
  const FOLDER_INDEX = 'read_indexed_folder_facts_index';

  /** The tables this start declares in source, for these cases alone. */
  const declared: Table<any>[] = [ledgerTable, folderTable, cabinetReaderTable];

  /** A Db over a scripted driver, a caller's unless the system's is asked for. */
  const asACaller = async <V>(driver: DbDriver, act: (db: Db<any>) => Promise<V>, asSystem = false): Promise<V> => {
    const objects = jest
      .spyOn(SourceRepository.get(), 'objects')
      .mockImplementation(((type: string) => (type === '@proteinjs/db/Table' ? declared : [])) as any);
    try {
      return await act(
        new Db<any>(
          driver,
          (tableName) => declared.find((table) => table.name === tableName) ?? tableByName(tableName),
          new TestTransactionContextFactory(),
          asSystem
        )
      );
    } finally {
      objects.mockRestore();
    }
  };
  const asTheSystem = <V>(driver: DbDriver, act: (db: Db<any>) => Promise<V>): Promise<V> =>
    asACaller(driver, act, true);

  /** The read's own steps, reached as these suites reach a private member: by a typed cast, never by a public method. */
  type PropertyIndexReadInternals = {
    askedFirst(plan: unknown, indexQb: QueryBuilder<any>, rule: unknown, send: unknown): Promise<boolean>;
  };

  beforeEach(() => {
    readable = ['ada'];
    cabinetRule = 'a query';
  });

  test('a window of a table whose kind’s rule adds a value: the properties named, then the index table’s rows through the read index it names with the rule’s value as an equals, then the rows by their ids as the caller', async () => {
    const driver = new ScriptedReads();
    driver.answers = [
      [registered('standing')],
      [
        { row_id: 'row-2', empty: false, number_value: 9 },
        { row_id: 'row-1', empty: false, number_value: 3 },
      ],
      [
        { id: 'row-1', form: 'letter', keeper: 'ada' },
        { id: 'row-2', form: 'letter', keeper: 'ada' },
      ],
    ];

    const rows = await asACaller(driver, (db) =>
      db.query(ledgerTable, lettersByPages().paginate({ start: 0, end: 2 }))
    );

    // the rows, in the order the index table answered them
    expect(rows.map((row) => row.id)).toEqual(['row-2', 'row-1']);
    expect(driver.read).toHaveLength(3);
    const [properties, indexRows, rowsById] = driver.read;
    expect(properties).toContain('FROM `read_indexed_ledger_facts_properties`');
    expect(indexRows).toContain(
      'FROM `read_indexed_ledger_facts_index`@{FORCE_INDEX=read_indexed_ledger_facts_index_down}'
    );
    // the rule's one value leads as an equals, and no query stands inside the statement
    expect(indexRows).toMatch(/`keeper` = @/);
    expect(indexRows).not.toMatch(/`keeper` IN|\(SELECT/);
    expect(indexRows).toMatch(/LIMIT 2 OFFSET 0;$/);
    // the rows are read by their ids under the table's own rule, as any read of the table is
    expect(rowsById).toMatch(/FROM `read_indexed_ledger` WHERE `id` IN UNNEST\(@\w+\) AND `keeper` IN UNNEST/);

    // A caller whose rule gives no value reads nobody's rows: nothing is sent.
    readable = [];
    const nobodys = new ScriptedReads();
    expect(
      await asACaller(nobodys, (db) => db.query(ledgerTable, lettersByPages().paginate({ start: 0, end: 2 })))
    ).toEqual([]);
    expect(nobodys.read).toEqual([]);
  });

  test.each<[string, () => QueryBuilder<Ledger>, { [storedName: string]: unknown }[][], RegExp, number]>([
    [
      'a property nobody added',
      () => lettersByPages().paginate({ start: 0, end: 2 }),
      [[]],
      /the property 'pages' is not indexed for the kind 'letter'/,
      1,
    ],
    [
      'a property whose index rows do not stand yet',
      () => lettersByPages().paginate({ start: 0, end: 2 }),
      [[registered('building')]],
      /the index rows of the property 'pages' of the kind 'letter' are still being written/,
      1,
    ],
    [
      'no kind at its root',
      () =>
        new QueryBuilder<Ledger>(ledgerTable.name)
          .sort([{ field: 'facts', property: 'pages' }])
          .paginate({ start: 0, end: 2 }),
      [],
      /it gives no kind/,
      0,
    ],
    ['no window', () => lettersByPages(), [], /it gives no window/, 0],
    [
      'a window that does not start at its first row',
      () => lettersByPages().paginate({ start: 2, end: 4 }),
      [],
      /its window does not start at its first row/,
      0,
    ],
    [
      'a condition on a column its index rows do not hold',
      () =>
        lettersByPages().condition({ field: 'title', operator: '=', value: 'a title' }).paginate({ start: 0, end: 2 }),
      [],
      /a condition on 'title', a column its index rows do not hold/,
      0,
    ],
    [
      'exact case asked of a text property',
      () =>
        new QueryBuilder<Ledger>(ledgerTable.name)
          .condition({ field: 'form', operator: '=', value: 'letter' })
          .condition({ field: 'facts', property: 'pages', operator: '=', value: 'Three' }, undefined, true)
          .paginate({ start: 0, end: 2 }),
      [[{ ...registered('standing'), property_type: 'text' }]],
      /exact case is asked of the property 'pages'/,
      1,
    ],
    [
      'a compared text that folds to the width of the column or more',
      () =>
        new QueryBuilder<Ledger>(ledgerTable.name)
          .condition({ field: 'form', operator: '=', value: 'letter' })
          .condition({ field: 'facts', property: 'pages', operator: '=', value: 'A'.repeat(255) })
          .paginate({ start: 0, end: 2 }),
      [[{ ...registered('standing'), property_type: 'text' }]],
      /folds to 255 characters or more/,
      1,
    ],
    [
      'a text that contains',
      () =>
        new QueryBuilder<Ledger>(ledgerTable.name)
          .condition({ field: 'form', operator: '=', value: 'letter' })
          .condition({ field: 'facts', property: 'pages', operator: 'LIKE', value: '%three%' })
          .paginate({ start: 0, end: 2 }),
      [[{ ...registered('standing'), property_type: 'text' }]],
      /a text that contains is not/,
      1,
    ],
    [
      'a second property nobody added',
      () =>
        lettersByPages()
          .condition({ field: 'facts', property: 'title', operator: '=', value: 'a title' })
          .paginate({ start: 0, end: 2 }),
      [[registered('standing')]],
      /the property 'title' is not indexed for the kind 'letter'/,
      1,
    ],
    [
      'a group of OR as its only narrowing by a property',
      () =>
        new QueryBuilder<Ledger>(ledgerTable.name)
          .condition({ field: 'form', operator: '=', value: 'letter' })
          .or([
            { field: 'facts', property: 'pages', operator: '=', value: 1 },
            { field: 'facts', property: 'pages', operator: '=', value: 2 },
          ])
          .paginate({ start: 0, end: 2 }),
      [],
      /a group of OR is its only narrowing by a property/,
      0,
    ],
    [
      'a branch of an OR that is itself a group',
      () =>
        lettersByPages()
          .or([
            {
              operator: 'AND',
              children: [
                { field: 'facts', property: 'pages', operator: '>', value: 1 },
                { field: 'facts', property: 'pages', operator: '<', value: 5 },
              ],
            },
            { field: 'facts', property: 'pages', operator: '=', value: 9 },
          ])
          .paginate({ start: 0, end: 2 }),
      [],
      /a branch of an OR that is itself a group/,
      0,
    ],
    [
      'an OR between a property and a column of the row',
      () =>
        lettersByPages()
          .or([
            { field: 'facts', property: 'pages', operator: '=', value: 1 },
            { field: 'keeper', operator: '=', value: 'ada' },
          ])
          .paginate({ start: 0, end: 2 }),
      [],
      /an OR between a property and 'keeper', a column of the row/,
      0,
    ],
    [
      'a sort by two properties that is not given values of one and then the order of another',
      () =>
        new QueryBuilder<Ledger>(ledgerTable.name)
          .condition({ field: 'form', operator: '=', value: 'letter' })
          .sort([
            { field: 'facts', property: 'pages', desc: true },
            { field: 'facts', property: 'title' },
          ])
          .paginate({ start: 0, end: 2 }),
      [],
      /a sort by 2 keys/,
      0,
    ],
    [
      'given values of a sort that hold no value',
      () =>
        new QueryBuilder<Ledger>(ledgerTable.name)
          .condition({ field: 'form', operator: '=', value: 'letter' })
          .sort([{ field: 'facts', property: 'pages', byValues: [3, null] }])
          .paginate({ start: 0, end: 2 }),
      [],
      /the rows with no value come last by themselves/,
      0,
    ],
    [
      'a question in two steps',
      () =>
        lettersByPages()
          .caseWhen({
            when: { field: 'keeper', operator: '=', value: 'ada' },
            then: { field: 'id', operator: '>', value: 'row-3' },
            otherwise: true,
          })
          .paginate({ start: 0, end: 2 }),
      [],
      /a question in two steps \(a CASE\) is not served/,
      0,
    ],
  ])(
    'refused by name before any statement of the index table: %s',
    async (_name, builder, answers, reason, statementsSent) => {
      const driver = new ScriptedReads();
      driver.answers = answers;

      await expect(asACaller(driver, (db) => db.query(ledgerTable, builder()))).rejects.toThrow(reason);

      expect(driver.read).toHaveLength(statementsSent);
      expect(driver.read.filter((sql) => sql.indexOf('read_indexed_ledger_facts_index') !== -1)).toEqual([]);
    }
  );

  test('the two refusals a caller takes by type, and several values that the rule adds at once, which is refused by name', async () => {
    const notAdded = new ScriptedReads();
    notAdded.answers = [[]];
    await expect(
      asACaller(notAdded, (db) => db.query(ledgerTable, lettersByPages().paginate({ start: 0, end: 2 })))
    ).rejects.toBeInstanceOf(PropertyNotIndexedError);

    const building = new ScriptedReads();
    building.answers = [[registered('building')]];
    await expect(
      asACaller(building, (db) => db.query(ledgerTable, lettersByPages().paginate({ start: 0, end: 2 })))
    ).rejects.toBeInstanceOf(PropertyIndexNotStandingError);

    // What the rule added is read before anything is sent, so this one sends nothing at all.
    readable = ['ada', 'everybody'];
    const severalScopes = new ScriptedReads();
    await expect(
      asACaller(severalScopes, (db) => db.query(ledgerTable, lettersByPages().paginate({ start: 0, end: 2 })))
    ).rejects.toThrow(/gives several values for 'keeper' at once/);
    expect(severalScopes.read).toEqual([]);
  });

  test('a window of a table whose kind’s rule adds a query: after the properties, the rule’s own query is sent alone, asking only about the cabinets the read names; what it answers then leads the index table’s statement as values, one as an equals and several as a list; and it is asked once, however many windows of index rows the read takes', async () => {
    const driver = new ScriptedReads();
    driver.answers = [
      [registered('standing')],
      // Two rows for one cabinet, as a reader named on it twice gives: each cabinet is kept once.
      [{ cabinet_id: 'c-1' }, { cabinet_id: 'c-3' }, { cabinet_id: 'c-1' }],
      [indexRowOf('row-9', 9), indexRowOf('row-7', 7)],
      // The caller's own read answers one of the two rows, so a second window of index rows is read.
      [{ id: 'row-7', form: 'letter', cabinet: 'c-1' }],
      [indexRowOf('row-5', 5)],
      [{ id: 'row-5', form: 'letter', cabinet: 'c-3' }],
    ];

    const rows = await asACaller(driver, (db) => db.query(folderTable, foldersByPages(['c-1', 'c-2', 'c-3'])));

    expect(rows.map((row) => row.id)).toEqual(['row-7', 'row-5']);
    expect(driver.tablesRead()).toEqual([
      FOLDER_PROPERTIES,
      cabinetReaderTable.name,
      FOLDER_INDEX,
      folderTable.name,
      FOLDER_INDEX,
      folderTable.name,
    ]);
    // the rule's own query, as the rule made it, with the read's cabinets on the column it selects
    const [, rulesQuery, indexRows] = driver.read;
    expect(rulesQuery).toContain('SELECT `cabinet_id` FROM `read_indexed_cabinet_reader`');
    expect(rulesQuery).toMatch(/`reader` = @\w+/);
    expect(rulesQuery).toMatch(/`cabinet_id` IN UNNEST\(@\w+\)/);
    expect(driver.bound[1]).toContainEqual(['c-1', 'c-2', 'c-3']);
    // the index table's statement, in each window: the cabinets answered, as values, and no query
    expect(indexRows).toMatch(/`cabinet` IN UNNEST\(@\w+\)/);
    for (const window of [2, 4]) {
      expect(driver.read[window]).not.toMatch(/\(SELECT/);
      expect(driver.bound[window]).toContainEqual(['c-1', 'c-3']);
      expect(driver.bound[window]).not.toContainEqual(['c-1', 'c-2', 'c-3']);
    }

    const oneAnswered = new ScriptedReads();
    oneAnswered.answers = [[registered('standing')], [{ cabinet_id: 'c-2' }]];
    await asACaller(oneAnswered, (db) => db.query(folderTable, foldersByPages(['c-1', 'c-2'])));

    expect(oneAnswered.tablesRead()).toEqual([FOLDER_PROPERTIES, cabinetReaderTable.name, FOLDER_INDEX]);
    expect(oneAnswered.read[2]).toMatch(/`cabinet` = @\w+/);
    expect(oneAnswered.read[2]).not.toMatch(/`cabinet` IN|\(SELECT/);
    expect(oneAnswered.bound[2]).toContain('c-2');
    expect(oneAnswered.bound[2]).not.toContain('c-1');
  });

  test('a second property and a group of OR are tests inside the index table’s one statement: it names its own index and, in each query inside it, the index by the row; each query inside holds the cabinets the rule’s query answered, as values; every property named is read from the properties table in one statement; and the index table’s text is compared folded, on the column as it is stored', async () => {
    const driver = new ScriptedReads();
    const alsoRegistered = (id: string, property: string, type: string) => ({
      ...registered('standing'),
      id,
      property,
      property_type: type,
    });
    driver.answers = [
      [
        registered('standing'),
        alsoRegistered('property-2', 'title', 'text'),
        alsoRegistered('property-3', 'due', 'time'),
      ],
      [{ cabinet_id: 'c-1' }, { cabinet_id: 'c-3' }],
    ];

    await asACaller(driver, (db) =>
      db.query(
        folderTable,
        foldersByPages(['c-1', 'c-2', 'c-3'])
          .condition({ field: 'facts', property: 'title', operator: '=', value: 'A Title' })
          .or([
            { field: 'facts', property: 'title', operator: 'LIKE', value: 'B%' },
            { field: 'facts', property: 'due', operator: '>=', value: '2026-12-10' },
          ])
      )
    );

    expect(driver.tablesRead()).toEqual([FOLDER_PROPERTIES, cabinetReaderTable.name, FOLDER_INDEX]);
    expect(driver.bound[0]).toContainEqual(['pages', 'title', 'due']);
    const indexRows = driver.read[2];
    expect(indexRows).toContain(`FROM \`${FOLDER_INDEX}\`@{FORCE_INDEX=${FOLDER_INDEX}_down}`);
    // a walk that is no walk of turns says nothing at its statement's start
    expect(indexRows.startsWith('SELECT ')).toBe(true);
    // two queries inside, each through the index by the row: the second property's, and the group's with its OR
    const inside = indexRows.split(`(SELECT \`row_id\` FROM \`${FOLDER_INDEX}\`@{FORCE_INDEX=${FOLDER_INDEX}_row}`);
    expect(inside).toHaveLength(3);
    expect(inside[1]).not.toMatch(/ OR /);
    expect(inside[2]).toMatch(/\(`property` = @\w+ AND .+\) OR \(`property` = @\w+ AND .+\)/);
    // the cabinets answered lead the statement and each query inside it, as values; the read's own list is nowhere
    const answered = JSON.stringify(['c-1', 'c-3']);
    expect(driver.bound[2].filter((value) => JSON.stringify(value) === answered)).toHaveLength(3);
    expect(driver.bound[2]).not.toContainEqual(['c-1', 'c-2', 'c-3']);
    // a text is compared folded, and the column is not lowered for it
    expect(driver.bound[2]).toEqual(expect.arrayContaining(['a title', 'b', 'c']));
    expect(indexRows).not.toMatch(/LOWER\(/);
  });

  test('none of the cabinets a read names is answered: a condition that matches nothing stands on the index builder where the rule’s stood, and nothing is sent to the index table; a read that names an empty list of cabinets sends nothing at all', async () => {
    const askedFirst = jest.spyOn(PropertyIndexRead.prototype as unknown as PropertyIndexReadInternals, 'askedFirst');
    try {
      const driver = new ScriptedReads();
      driver.answers = [[registered('standing')], []];

      expect(await asACaller(driver, (db) => db.query(folderTable, foldersByPages(['c-1', 'c-2'])))).toEqual([]);

      expect(driver.tablesRead()).toEqual([FOLDER_PROPERTIES, cabinetReaderTable.name]);
      const indexQb = askedFirst.mock.calls[0][1];
      const where = indexQb.toWhereClause({ useParams: true, useNamedParams: true }).sql;
      expect(where).toContain('1=0');
      expect(where).not.toMatch(/\(SELECT|`cabinet`/);
    } finally {
      askedFirst.mockRestore();
    }

    // A list the caller gives that is empty, of cabinets or of a property's values: nothing is asked of anybody.
    for (const emptyList of [
      foldersByPages([]),
      foldersByPages(['c-1']).condition({ field: 'facts', property: 'pages', operator: 'IN', value: [] }),
    ]) {
      const nothingSent = new ScriptedReads();
      expect(await asACaller(nothingSent, (db) => db.query(folderTable, emptyList))).toEqual([]);
      expect(nothingSent.read).toEqual([]);
    }
  });

  test('where the rule adds nothing, for the system and with the rule switched off, no query of it is asked and the cabinets the read names lead as they came', async () => {
    const system = new ScriptedReads();
    system.answers = [[registered('standing')]];
    await asTheSystem(system, (db) => db.query(folderTable, foldersByPages(['c-1', 'c-2'])));

    expect(system.tablesRead()).toEqual([FOLDER_PROPERTIES, FOLDER_INDEX]);
    expect(system.bound[1]).toContainEqual(['c-1', 'c-2']);

    cabinetRule = 'nothing';
    const ruleOff = new ScriptedReads();
    ruleOff.answers = [[registered('standing')]];
    await asACaller(ruleOff, (db) => db.query(folderTable, foldersByPages(['c-1'])));

    expect(ruleOff.tablesRead()).toEqual([FOLDER_PROPERTIES, FOLDER_INDEX]);
    expect(ruleOff.read[1]).toMatch(/`cabinet` = @\w+/);
  });

  test.each<[string, CabinetRule, boolean, boolean, string[] | undefined, RegExp]>([
    [
      'a rule that adds a group that holds a query',
      'a group that holds a query',
      false,
      false,
      ['c-1'],
      /adds a query in a form that is not served/,
    ],
    [
      'a rule that adds a question in two steps',
      'a question in two steps',
      false,
      false,
      ['c-1'],
      /the rule of its index table adds a question in two steps \(a CASE\), which is not served/,
    ],
    [
      'a rule’s query whose selected column carries a query transform',
      'a query',
      true,
      false,
      ['c-1'],
      /adds a query in a form that is not served/,
    ],
    [
      'a read that names no cabinet, for a caller whose rule adds a query',
      'a query',
      false,
      false,
      undefined,
      /nothing says whose rows are read/,
    ],
    [
      'a read that names no cabinet, for the system',
      'a query',
      false,
      true,
      undefined,
      /nothing says whose rows are read/,
    ],
    [
      'a read that names no cabinet, with the rule switched off',
      'nothing',
      false,
      false,
      undefined,
      /nothing says whose rows are read/,
    ],
  ])(
    'refused by name before any statement at all: %s',
    async (_name, rule, selectedColumnTransformed, asSystem, cabinets, reason) => {
      cabinetRule = rule;
      const selectedColumn = cabinetReaderTable.columns.cabinet as { queryTransform?: unknown };
      if (selectedColumnTransformed) {
        selectedColumn.queryTransform = () => ({});
      }
      try {
        const driver = new ScriptedReads();

        await expect(
          asACaller(driver, (db) => db.query(folderTable, foldersByPages(cabinets)), asSystem)
        ).rejects.toThrow(reason);

        expect(driver.read).toEqual([]);
      } finally {
        delete selectedColumn.queryTransform;
      }
    }
  );

  test('the statements of one read ride one read-only snapshot, the system’s among them, and it is ended with the read, also when the read throws; a read that sends nothing opens none; inside a caller’s transaction they ride the transaction and none is opened', async () => {
    const oneWindow = () => [
      [registered('standing')],
      [{ cabinet_id: 'c-1' }],
      [indexRowOf('row-9', 9)],
      [{ id: 'row-9', form: 'letter', cabinet: 'c-1' }],
    ];
    const fourTables = [FOLDER_PROPERTIES, cabinetReaderTable.name, FOLDER_INDEX, folderTable.name];
    const driver = new SnapshotReads();
    driver.answers = oneWindow();

    await asACaller(driver, (db) => db.query(folderTable, foldersByPages(['c-1'])));

    expect(driver.tablesRead()).toEqual(fourTables);
    expect(driver.handed).toEqual([{ snapshot: 1 }, { snapshot: 1 }, { snapshot: 1 }, { snapshot: 1 }]);
    expect([driver.opened, driver.ended]).toEqual([1, 1]);

    // The properties table answers nothing: the read throws after its snapshot was opened.
    const thrown = new SnapshotReads();
    await expect(asACaller(thrown, (db) => db.query(folderTable, foldersByPages(['c-1'])))).rejects.toBeInstanceOf(
      PropertyNotIndexedError
    );
    expect([thrown.opened, thrown.ended]).toEqual([1, 1]);

    const nothingSent = new SnapshotReads();
    await asACaller(nothingSent, (db) => db.query(folderTable, foldersByPages([])));
    expect([nothingSent.opened, nothingSent.read]).toEqual([0, []]);

    const inATransaction = new SnapshotReads();
    inATransaction.answers = oneWindow();
    await asACaller(inATransaction, (db) => db.runTransaction(() => db.query(folderTable, foldersByPages(['c-1']))));
    expect(inATransaction.tablesRead()).toEqual(fourTables);
    expect(inATransaction.handed).toEqual(fourTables.map(() => ({ id: 'transaction-1' })));
    expect(inATransaction.opened).toBe(0);
  });

  /** A statement with the name of each bound value written as a bare `@`: what stands between the values then reads as one text. */
  const worded = (sql: string): string => sql.replace(/@\w+/g, '@');
  /**
   * What the index table's statement ends its conditions with to go on past a line that holds a value: one condition
   * its read starts by, the lines from that value on with the lines of no value beside them, and one question, the
   * rest of the place, asked only of a line that holds that same value. A line of no value passes it by its flag.
   */
  const pastAValue = (column: string, largestFirst: boolean, rest = '`row_id` > @'): string =>
    ` AND (\`empty\` = @ OR (\`empty\` = @ AND \`${column}\` ${largestFirst ? '<=' : '>='} @))` +
    ` AND CASE WHEN \`${column}\` = @ THEN (\`empty\` = @ OR ${rest}) ELSE TRUE END ORDER BY `;
  const lettersOfTheLedger = () =>
    new QueryBuilder<any>(ledgerTable.name).condition({ field: 'form', operator: '=', value: 'letter' });

  test('a later window of the pager by a property: the index table’s statement goes on past the place the window before ended at, by one condition its read starts by and one question asked of a line of the place’s own value; a window whose index rows are read a second time goes on from the last one read, in the place of its own place; and a group of OR on columns the index rows hold stands on the statement itself, on their copies', async () => {
    const ledgerRow = (id: string, pages: number) => ({
      id,
      form: 'letter',
      keeper: 'ada',
      facts: JSON.stringify({ pages }),
    });
    const driver = new ScriptedReads();
    driver.answers = [
      [registered('standing')],
      [indexRowOf('row-9', 9), indexRowOf('row-7', 7)],
      [ledgerRow('row-9', 9), ledgerRow('row-7', 7)],
      [registered('standing')],
      [indexRowOf('row-5', 5), indexRowOf('row-4', 4)],
      // The caller's own read answers one of the two rows, so the later window reads index rows a second time.
      [ledgerRow('row-5', 5)],
      [indexRowOf('row-3', 3)],
      [ledgerRow('row-3', 3)],
    ];

    const [first, second] = await asACaller(driver, async (db) => {
      const pager = new CursorWindowPager<any>(
        ledgerTable,
        lettersOfTheLedger,
        [{ field: 'facts', property: 'pages', desc: true }],
        { db }
      );
      const firstWindow = await pager.loadWindow(null, 2);
      return [firstWindow, await pager.loadWindow(firstWindow.nextAnchor, 2)];
    });

    expect(first.rows.map((row) => row.id)).toEqual(['row-9', 'row-7']);
    expect(first.nextAnchor).toEqual({ values: [7, 'row-7'] });
    expect(second.rows.map((row) => row.id)).toEqual(['row-5', 'row-3']);
    const [, firstIndexRows, , , laterIndexRows, , readAgain] = driver.read;
    expect(firstIndexRows).not.toMatch(/`row_id` > @|CASE WHEN/);
    expect(worded(laterIndexRows)).toContain(pastAValue('number_value', true));
    expect(driver.bound[4].slice(-6)).toEqual([true, false, 7, 7, true, 'row-7']);
    // Read a second time: past the last index row read, and the window's own place is no longer on the statement.
    expect(worded(readAgain)).toContain(pastAValue('number_value', true));
    expect(readAgain.match(/CASE WHEN/g)).toHaveLength(1);
    expect(driver.bound[6].slice(-6)).toEqual([true, false, 4, 4, true, 'row-4']);
    expect(driver.bound[6]).not.toContain(7);

    const grouped = new ScriptedReads();
    grouped.answers = [[registered('standing')]];
    await asACaller(grouped, (db) =>
      db.query(
        ledgerTable,
        lettersByPages()
          .or([
            { field: 'id', operator: '>', value: 'row-3' },
            {
              operator: 'AND',
              children: [
                { field: 'id', operator: '=', value: 'row-3' },
                { field: 'keeper', operator: '=', value: 'ada' },
              ],
            },
          ])
          .paginate({ start: 0, end: 2 })
      )
    );
    expect(grouped.read[1]).toMatch(/\(`row_id` > @\w+ OR \(`row_id` = @\w+ AND `keeper` = @\w+\)\)/);
    expect(grouped.read[1]).not.toMatch(/\(SELECT/);
  });

  test.each<[string, string, boolean, unknown, unknown, string]>([
    ['a number, the largest first', 'number', true, 7, 7, 'number_value'],
    // The number 0 is also what a line of no value holds in that column: the question keeps such a line by its flag.
    ['a number, the smallest first, from a place whose value is 0', 'number', false, 0, 0, 'number_value'],
    ['a text, the last first', 'text', true, 'Gamma', 'gamma', 'text_value'],
    ['a text, the first first', 'text', false, 'Gamma', 'gamma', 'text_value'],
    ['a day, the latest first', 'time', true, '2026-12-24', new Date('2026-12-24T00:00:00.000Z'), 'time_value'],
    [
      'an instant, the earliest first',
      'time',
      false,
      '2026-12-24T08:30:00Z',
      new Date('2026-12-24T08:30:00.000Z'),
      'time_value',
    ],
  ])('a later window, by what is sent: %s', async (_name, type, largestFirst, held, stored, column) => {
    const driver = new ScriptedReads();
    driver.answers = [[{ ...registered('standing'), property_type: type }]];

    await asACaller(driver, (db) =>
      new CursorWindowPager<any>(
        ledgerTable,
        lettersOfTheLedger,
        [{ field: 'facts', property: 'pages', desc: largestFirst }],
        { db }
      ).loadWindow({ values: [held, 'row-7'] }, 2)
    );

    expect(driver.tablesRead()).toEqual(['read_indexed_ledger_facts_properties', 'read_indexed_ledger_facts_index']);
    expect(worded(driver.read[1])).toContain(pastAValue(column, largestFirst));
    expect(driver.bound[1].slice(-6)).toEqual([true, false, stored, stored, true, 'row-7']);
  });

  test('a later window from a line of no value goes on among the lines of none alone; where the index rows hold a copy of an included column, the rest of a place is that copy and then the row’s id; and behind given values of another property, the turn a window starts in carries the place and the turns after it carry none', async () => {
    const byPages = [{ field: 'facts', property: 'pages', desc: true }];
    const fromNoValue = new ScriptedReads();
    fromNoValue.answers = [[registered('standing')]];
    await asACaller(fromNoValue, (db) =>
      new CursorWindowPager<any>(ledgerTable, lettersOfTheLedger, byPages, { db }).loadWindow(
        { values: [null, 'row-7'] },
        2
      )
    );
    expect(worded(fromNoValue.read[1])).toContain(' AND `empty` = @ AND `row_id` > @ ORDER BY ');
    expect(fromNoValue.bound[1].slice(-2)).toEqual([true, 'row-7']);
    expect(fromNoValue.read[1]).not.toMatch(/CASE WHEN| OR /);

    // The folders' index rows hold a copy of the shelf, read smallest first: it stands before the row's id.
    const foldersOfACabinet = () =>
      new QueryBuilder<any>(folderTable.name)
        .condition({ field: 'form', operator: '=', value: 'letter' })
        .condition({ field: 'cabinet', operator: 'IN', value: ['c-1'] });
    const laterFolders = async (place: unknown[]): Promise<ScriptedReads> => {
      const driver = new ScriptedReads();
      driver.answers = [[registered('standing')], [{ cabinet_id: 'c-1' }]];
      await asACaller(driver, (db) =>
        new CursorWindowPager<any>(folderTable, foldersOfACabinet, byPages, { db }).loadWindow({ values: place }, 2)
      );
      return driver;
    };
    const withACopy = await laterFolders([7, 'shelf 2', 'row-7']);
    expect(worded(withACopy.read[2])).toContain(
      pastAValue('number_value', true, '`row_shelved` > @ OR (`row_shelved` = @ AND `row_id` > @)')
    );
    expect(withACopy.bound[2].slice(-8)).toEqual([true, false, 7, 7, true, 'shelf 2', 'shelf 2', 'row-7']);
    const noValueWithACopy = await laterFolders([null, 'shelf 2', 'row-7']);
    expect(worded(noValueWithACopy.read[2])).toContain(
      ' AND `empty` = @ AND `row_shelved` >= @ AND CASE WHEN `row_shelved` = @ THEN (`row_id` > @) ELSE TRUE END ORDER BY '
    );
    expect(noValueWithACopy.bound[2].slice(-4)).toEqual([true, 'shelf 2', 'shelf 2', 'row-7']);

    // Given values of a status, then the pages: the window starts in the turn of its tail row's status.
    const statusToo = { ...registered('standing'), id: 'property-2', property: 'status', property_type: 'text' };
    const inTurns = new ScriptedReads();
    inTurns.answers = [[registered('standing'), statusToo]];
    await asACaller(inTurns, (db) =>
      new CursorWindowPager<any>(
        ledgerTable,
        lettersOfTheLedger,
        [{ field: 'facts', property: 'status', byValues: ['To Do', 'done'] }, ...byPages],
        { db }
      ).loadWindow({ values: ['done', 7, 'row-7'] }, 2)
    );
    // the properties, then the turn of that status, the turn of any other status and the turn of none
    expect(inTurns.read).toHaveLength(4);
    expect(worded(inTurns.read[1])).toContain(pastAValue('number_value', true));
    expect(inTurns.bound[1]).toContain('done');
    for (const turnAfter of [2, 3]) {
      expect(inTurns.read[turnAfter]).not.toMatch(/CASE WHEN/);
    }
  });

  test('a group of OR as a read’s only narrowing by a property, in the order of an included column: the rule’s query once, then one statement of the index table for each branch, each an equals in that order with the cabinets answered; the rows of the branches come back merged in that order, each once; several values of one property, the same; a branch that is a range is refused by name', async () => {
    const titleToo = { ...registered('standing'), id: 'property-2', property: 'title', property_type: 'text' };
    const shelvedAt = (rowId: string, shelved: string) => ({ row_id: rowId, row_shelved: shelved });
    const folderRow = (id: string) => ({ id, form: 'letter', cabinet: 'c-1' });
    const byShelf = (cabinets: string[]) =>
      new QueryBuilder<Folder>(folderTable.name)
        .condition({ field: 'form', operator: '=', value: 'letter' })
        .condition({ field: 'cabinet', operator: 'IN', value: cabinets })
        .sort([{ field: 'shelved' }])
        .paginate({ start: 0, end: 4 });
    const driver = new ScriptedReads();
    driver.answers = [
      [registered('standing'), titleToo],
      [{ cabinet_id: 'c-1' }],
      // the folders of three pages, then the folders titled so: one folder is both
      [shelvedAt('row-a', 'shelf 1'), shelvedAt('row-c', 'shelf 3')],
      [shelvedAt('row-b', 'shelf 2'), shelvedAt('row-c', 'shelf 3')],
      [folderRow('row-c'), folderRow('row-a'), folderRow('row-b')],
    ];

    const rows = await asACaller(driver, (db) =>
      db.query(
        folderTable,
        byShelf(['c-1', 'c-2']).or([
          { field: 'facts', property: 'pages', operator: '=', value: 3 },
          { field: 'facts', property: 'title', operator: '=', value: 'So Titled' },
        ])
      )
    );

    expect(rows.map((row) => row.id)).toEqual(['row-a', 'row-b', 'row-c']);
    expect(driver.tablesRead()).toEqual([
      FOLDER_PROPERTIES,
      cabinetReaderTable.name,
      FOLDER_INDEX,
      FOLDER_INDEX,
      folderTable.name,
    ]);
    const [, , ofThreePages, soTitled] = driver.read;
    expect(ofThreePages).toMatch(/`number_value` = @\w+/);
    expect(soTitled).toMatch(/`text_value` = @\w+/);
    expect(driver.bound[3]).toContain('so titled');
    for (const range of [2, 3]) {
      expect(driver.read[range]).toMatch(/`cabinet` = @\w+/);
      expect(driver.read[range]).not.toMatch(/\(SELECT| OR /);
      expect(driver.read[range]).toMatch(/ORDER BY `row_shelved`/);
      expect(driver.bound[range]).toContain('c-1');
    }
    expect(driver.bound[4]).toContainEqual(['row-a', 'row-b', 'row-c']);

    const severalValues = new ScriptedReads();
    severalValues.answers = [[registered('standing')], [{ cabinet_id: 'c-1' }]];
    await asACaller(severalValues, (db) =>
      db.query(
        folderTable,
        byShelf(['c-1']).condition({ field: 'facts', property: 'pages', operator: 'IN', value: [3, 5] })
      )
    );
    expect(severalValues.tablesRead()).toEqual([
      FOLDER_PROPERTIES,
      cabinetReaderTable.name,
      FOLDER_INDEX,
      FOLDER_INDEX,
    ]);
    expect(severalValues.bound[2]).toContain(3);
    expect(severalValues.bound[3]).toContain(5);
    expect(severalValues.read[2]).not.toMatch(/ IN UNNEST/);

    const aRange = new ScriptedReads();
    await expect(
      asACaller(aRange, (db) =>
        db.query(
          folderTable,
          byShelf(['c-1']).or([
            { field: 'facts', property: 'pages', operator: '>', value: 3 },
            { field: 'facts', property: 'title', operator: '=', value: 'So Titled' },
          ])
        )
      )
    ).rejects.toThrow(/a branch that is a range has no ordered range to merge/);
    expect(aRange.read).toEqual([]);
  });

  test('given values of one property, then the order of another: one statement of the index table for each turn the window reaches, each with that turn’s value as a test that is read once, through the read index, the statement saying at its start that each side is read once, at a first screen and at a later window, and a test of a third property beside it read the same way; a window the first value fills sends what any read sends', async () => {
    const statusToo = { ...registered('standing'), id: 'property-2', property: 'status', property_type: 'text' };
    const ledgerRow = (id: string) => ({ id, form: 'letter', keeper: 'ada' });
    const byStatusThenPages = () =>
      new QueryBuilder<Ledger>(ledgerTable.name)
        .condition({ field: 'form', operator: '=', value: 'letter' })
        .sort([
          { field: 'facts', property: 'status', byValues: ['To Do', 'done'] },
          { field: 'facts', property: 'pages', desc: true },
        ])
        .paginate({ start: 0, end: 2 });
    const ledgerIndex = 'read_indexed_ledger_facts_index';
    const ledgerProperties = 'read_indexed_ledger_facts_properties';

    const filled = new ScriptedReads();
    filled.answers = [
      [registered('standing'), statusToo],
      [indexRowOf('row-9', 9), indexRowOf('row-7', 7)],
      [ledgerRow('row-9'), ledgerRow('row-7')],
    ];
    const first = await asACaller(filled, (db) => db.query(ledgerTable, byStatusThenPages()));

    expect(first.map((row) => row.id)).toEqual(['row-9', 'row-7']);
    expect(filled.tablesRead()).toEqual([ledgerProperties, ledgerIndex, ledgerTable.name]);
    // the walked property is the second key; the first key's value is a test of the row's id
    expect(filled.bound[1]).toEqual(expect.arrayContaining(['pages', 'status', 'to do']));
    expect(filled.bound[1]).not.toContain('done');

    // A later window of the same order, and a first screen with a test of a third property beside the turn's.
    const titleToo = { ...registered('standing'), id: 'property-3', property: 'title', property_type: 'text' };
    const later = new ScriptedReads();
    later.answers = [[registered('standing'), statusToo]];
    await asACaller(later, (db) =>
      new CursorWindowPager<any>(
        ledgerTable,
        lettersOfTheLedger,
        [
          { field: 'facts', property: 'status', byValues: ['To Do', 'done'] },
          { field: 'facts', property: 'pages', desc: true },
        ],
        { db }
      ).loadWindow({ values: ['To Do', 7, 'row-7'] }, 2)
    );
    const titled = new ScriptedReads();
    titled.answers = [[registered('standing'), statusToo, titleToo]];
    await asACaller(titled, (db) =>
      db.query(
        ledgerTable,
        byStatusThenPages().condition({ field: 'facts', property: 'title', operator: '=', value: 'A Title' })
      )
    );
    // The turn's test reads its property's lines ONCE, through the read index, whose first columns its conditions are;
    // and the statement says, in the first driver's words and at its start, that each side is read once. Never the
    // one without the other: read through the read index and asked again for every index row, it reads them all each time.
    const readOnce = `\`row_id\` IN (SELECT \`row_id\` FROM \`${ledgerIndex}\`@{FORCE_INDEX=${ledgerIndex}_down} WHERE \`keeper\` = @ AND \`kind\` = @ AND \`property\` = @ AND `;
    for (const sent of [filled.read[1], later.read[1], titled.read[1]]) {
      expect(sent.startsWith('@{JOIN_METHOD=HASH_JOIN} SELECT ')).toBe(true);
      expect(worded(sent)).toContain(readOnce);
      expect(sent).not.toContain(`@{FORCE_INDEX=${ledgerIndex}_row}`);
    }
    expect(worded(later.read[1])).toContain(`)${pastAValue('number_value', true)}`);
    expect(worded(titled.read[1]).split(readOnce)).toHaveLength(3);

    const reached = new ScriptedReads();
    reached.answers = [
      [registered('standing'), statusToo],
      [indexRowOf('row-9', 9)],
      [ledgerRow('row-9')],
      [indexRowOf('row-3', 3)],
      [ledgerRow('row-3')],
    ];
    const second = await asACaller(reached, (db) => db.query(ledgerTable, byStatusThenPages()));

    expect(second.map((row) => row.id)).toEqual(['row-9', 'row-3']);
    expect(reached.tablesRead()).toEqual([
      ledgerProperties,
      ledgerIndex,
      ledgerTable.name,
      ledgerIndex,
      ledgerTable.name,
    ]);
    expect(reached.bound[3]).toContain('done');
    expect(reached.bound[3]).not.toContain('to do');
  });

  test('a window of a fill, and of a removal, reads one kind’s ids in the order of the id through the table’s own index of the kind alone, which it names as the drivers spell it; where the only index led by the kind holds another column, and where the declaration names no kind, it names none', async () => {
    /** The walk's own window, reached as these suites reach a private member: by a typed cast, never by a public method. */
    type PropertyIndexInternals = {
      window(
        propertyId: string,
        state: 'building' | 'removing',
        after: string | undefined
      ): Promise<string[] | undefined>;
    };
    const ledgerWhere = (name: string, kind: 'form' | undefined, indexes: Table<Ledger>['indexes']) =>
      new (class extends Table<Ledger> {
        public name = name;
        public columns: Table<Ledger>['columns'] = withKeeperColumns({
          form: new StringColumn('form'),
          title: new StringColumn('title'),
          facts: new ObjectColumn<Ledger['facts']>('facts', {
            propertyIndex: kind ? { kind, columns: withKeeperColumns } : { columns: withKeeperColumns },
          }),
        });
        public indexes = indexes;
      })() as Table<Ledger>;
    const ofANamedIndex = ledgerWhere('read_indexed_ledger_named', 'form', [
      { columns: ['form'], name: 'ledger_by_its_form' },
    ]);
    const byFormThenTitle = ledgerWhere('read_indexed_ledger_by_title', 'form', [{ columns: ['form', 'title'] }]);
    const ofNoKind = ledgerWhere('read_indexed_ledger_of_no_kind', undefined, []);
    const local = [ofANamedIndex, byFormThenTitle, ofNoKind];

    const driver = new ScriptedReads();
    // Each window reads the property's own row first, then the ids.
    driver.answers = [
      [registered('building')],
      [{ id: 'row-1' }, { id: 'row-2' }],
      [registered('removing')],
      [],
      [registered('building')],
      [],
      [registered('building')],
      [],
      [{ ...registered('building'), kind: '' }],
      [],
    ];
    declared.push(...local);
    try {
      const windows = await asTheSystem(driver, async (db) => {
        const walkOf = (table: Table<any>) =>
          new PropertyIndex(table, 'facts', db) as unknown as PropertyIndexInternals;
        return [
          await walkOf(ledgerTable).window('property-1', 'building', undefined),
          await walkOf(ledgerTable).window('property-1', 'removing', 'row-2'),
          await walkOf(ofANamedIndex).window('property-1', 'building', undefined),
          await walkOf(byFormThenTitle).window('property-1', 'building', undefined),
          await walkOf(ofNoKind).window('property-1', 'building', undefined),
        ];
      });

      expect(windows).toEqual([['row-1', 'row-2'], [], [], [], []]);
    } finally {
      declared.splice(declared.indexOf(ofANamedIndex), local.length);
    }

    expect(driver.read.filter((sql) => !sql.includes('_facts_properties`'))).toEqual([
      'SELECT `id` FROM `read_indexed_ledger`@{FORCE_INDEX=read_indexed_ledger_form} WHERE `form` = @param0 ORDER BY `id` ASC LIMIT 200 OFFSET 0;',
      'SELECT `id` FROM `read_indexed_ledger`@{FORCE_INDEX=read_indexed_ledger_form} WHERE `form` = @param0 AND `id` > @param1 ORDER BY `id` ASC LIMIT 200 OFFSET 0;',
      'SELECT `id` FROM `read_indexed_ledger_named`@{FORCE_INDEX=ledger_by_its_form} WHERE `form` = @param0 ORDER BY `id` ASC LIMIT 200 OFFSET 0;',
      'SELECT `id` FROM `read_indexed_ledger_by_title` WHERE `form` = @param0 ORDER BY `id` ASC LIMIT 200 OFFSET 0;',
      'SELECT `id` FROM `read_indexed_ledger_of_no_kind` ORDER BY `id` ASC LIMIT 200 OFFSET 0;',
    ]);
  });
});
