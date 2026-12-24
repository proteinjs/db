import moment from 'moment';
import { SourceRepository } from '@proteinjs/reflection';
import {
  CursorAnchor,
  CursorWindowPager,
  DateTimeColumn,
  Db,
  DynamicReferenceColumn,
  DynamicReferenceTableNameColumn,
  IndexedProperty,
  PropertyIndex,
  PropertyIndexRow,
  PropertyIndexSchema,
  PropertyIndexType,
  QueryBuilder,
  Record,
  Reference,
  ReferenceColumn,
  StringColumn,
  Table,
  TableWatcher,
  getTables,
  tableByName,
  withRecordColumns,
} from '@proteinjs/db';
import { registerTestUser, clearTestUser } from '@proteinjs/db/test';
import { SpannerDriver } from '@proteinjs/db-driver-spanner';
import { JsonColumn } from '@proteinjs/db-spanner-common';
import { TransactionContext } from '@proteinjs/db-transaction-context';
import { getDropTestTable } from './util/getDropTestTable';
import { SpannerEmulatorProvisioner } from './util/SpannerEmulatorProvisioner';

/**
 * A table whose JSON column declares `ColumnOptions.propertyIndex`, on real Spanner: what the
 * library keeps in its index table at every insert, update and delete of a row, and what
 * `PropertyIndex.add` and `remove` leave there, judged by the rows a reader of that table would
 * find.
 *
 * The entries table is a table of a stand-in kind (one column that says whose a row is, with its
 * read rule), and its index table is made through that kind's own function. The books table is a
 * table of a second stand-in kind, whose rows belong to a record that several people may read.
 *
 * The suite's tables and watchers are declared here and exported from nowhere, on purpose: the
 * reflection build registers every exported table and watcher of this folder for every suite, and
 * no other suite is to meet a declaring table or these watchers in its roster. The suite resolves
 * its tables by name itself and stands its watchers in by hand.
 */

/** Whoever the suite says is acting: what the stand-in kind's column asks, as a scoped kind asks the session. */
let acting: string | undefined;

/** Say who is acting from here on; `undefined` for nobody (a background context). */
const actAs = (who: string | undefined): void => {
  acting = who;
};

const whoeverActs = (doing: string): string => {
  if (!acting) {
    throw new Error(`Nobody is acting for an owned ${doing}`);
  }

  return acting;
};

interface OwnedRecord extends Record {
  owner: string;
}

/**
 * A stand-in for a kind's function, in the form of a scoped table's: one column that says whose a
 * row is, filled from whoever is acting unless the system names it, never rewritten by a caller,
 * with a read rule that narrows a caller to their own rows.
 */
const withOwnedRecordColumns = (columns: any): any =>
  Object.assign(
    {
      owner: new StringColumn(
        'owner',
        {
          defaultValue: async () => whoeverActs('write'),
          forceDefaultValue: (runAsSystem: boolean) => !runAsSystem,
          immutable: (runAsSystem: boolean) => !runAsSystem,
          addToQuery: async (qb: QueryBuilder, runAsSystem: boolean) => {
            if (!runAsSystem) {
              qb.condition({ field: 'owner', operator: 'IN', value: [whoeverActs('query')] });
            }
          },
        },
        36
      ),
    },
    withRecordColumns<any>(columns)
  );

interface Binder extends Record {
  title: string;
}

/** A binder's delete takes its entries along. */
class PropertyBinderTable extends Table<Binder> {
  name = 'db_test_property_binder';
  columns = withRecordColumns<Binder>({
    title: new StringColumn('title'),
  });
  cascadeDeleteReferences = () => [{ table: 'db_test_property_entry', referenceColumn: 'binder' }];
}

interface Entry extends OwnedRecord {
  /** Says which properties `fields` holds: the declaration's kind. */
  form?: string | null;
  /** Copied onto each index row. */
  folder?: string | null;
  /** Copied onto each index row; stored as `filed_at`, so a stored name is told from a property. */
  filedAt?: moment.Moment | null;
  /** No part of the declaration: an update that names it alone is none of the index's. */
  note?: string | null;
  binder?: Reference<Binder> | null;
  fields?: { [property: string]: unknown } | null;
}

class PropertyEntryTable extends Table<Entry> {
  /** A note whose rows the suite's before-delete watcher keeps from a delete, when it is told to. */
  static readonly NOTE_OF_A_KEPT_ROW = 'kept from the delete';
  name = 'db_test_property_entry';
  columns: Table<Entry>['columns'] = withOwnedRecordColumns({
    form: new StringColumn('form', {}, 36),
    folder: new StringColumn('folder'),
    filedAt: new DateTimeColumn('filed_at'),
    note: new StringColumn('note', {
      // A rule of the table's own that its index table does not have: when a case says so, a
      // caller's read leaves out the rows that carry a note.
      addToQuery: async (qb: QueryBuilder, runAsSystem: boolean) => {
        if (!runAsSystem && scene.hideNoted) {
          qb.condition({ field: 'note', operator: 'IS NULL' });
        }
        // The table's rule is asked as a caller's read of its rows is made: in a read by a
        // property, after the index rows were read and before the rows are.
        const act = runAsSystem ? undefined : scene.beforeTheRowsAreRead;
        if (act) {
          scene.beforeTheRowsAreRead = undefined;
          await act();
        }
      },
    }),
    binder: new ReferenceColumn<Binder>('binder', 'db_test_property_binder', false),
    fields: new JsonColumn<Entry['fields']>('fields', {
      propertyIndex: {
        kind: 'form',
        columns: withOwnedRecordColumns,
        include: [{ column: 'filedAt', desc: true }, 'folder'],
      },
    }),
  });
  indexes: Table<Entry>['indexes'] = [{ columns: ['form'], name: 'db_test_property_entry_form' }];
}

const SHELVES = 'db_test_property_shelf';
const SHELF_GRANTS = 'db_test_property_shelf_grant';
const GENRES = 'db_test_property_genre';

/** A record: what a book belongs to. */
interface Shelf extends Record {
  title: string;
}

class PropertyShelfTable extends Table<Shelf> {
  name = SHELVES;
  columns = withRecordColumns<Shelf>({
    title: new StringColumn('title'),
  });
}

/** Who may read the rows of a shelf: one row for each reader. */
interface ShelfGrant extends Record {
  shelf: string;
  reader: string;
}

class PropertyShelfGrantTable extends Table<ShelfGrant> {
  name = SHELF_GRANTS;
  columns = withRecordColumns<ShelfGrant>({
    shelf: new StringColumn('shelf', {}, 36),
    reader: new StringColumn('reader', {}, 36),
  });
}

/** A kind of book: its rows are what the books table's kind column refers to. */
interface Genre extends Record {
  name: string;
}

class PropertyGenreTable extends Table<Genre> {
  name = GENRES;
  columns = withRecordColumns<Genre>({
    name: new StringColumn('name'),
  });
}

/** Each person's own shelf: where a writer who names no shelf writes. Set by the cases of the kind. */
const ownShelves: { [person: string]: Reference<Shelf> } = {};

/**
 * A stand-in for the function of a kind whose rows belong to a record: a reference that keeps its
 * table's name beside it, the name forced for every writer, and a read rule that narrows a caller
 * to the records a grant names them on, by a query of the grants inside the read.
 */
const withShelvedRecordColumns = (columns: any): any =>
  Object.assign(
    {
      shelf: new DynamicReferenceColumn<Shelf>('shelf', 'shelf_table', false, {
        defaultValue: async () => ownShelves[whoeverActs('write')],
        addToQuery: async (qb: QueryBuilder, runAsSystem: boolean) => {
          if (!runAsSystem) {
            qb.condition({
              field: 'shelf',
              operator: 'IN',
              value: new QueryBuilder<ShelfGrant>(SHELF_GRANTS)
                .select({ fields: ['shelf'] })
                .condition({ field: 'reader', operator: '=', value: whoeverActs('query') }),
            });
          }
        },
      }),
      shelfTable: new DynamicReferenceTableNameColumn('shelf_table', 'shelf', {
        defaultValue: async () => SHELVES,
        forceDefaultValue: true,
      }),
    },
    withRecordColumns<any>(columns)
  );

interface Book extends Record {
  shelf?: Reference<Shelf> | null;
  shelfTable?: string;
  /** Says which properties `facts` holds: the declaration's kind, a row of the genres table. */
  genre?: Reference<Genre> | null;
  facts?: { [property: string]: unknown } | null;
}

class PropertyBookTable extends Table<Book> {
  name = 'db_test_property_book';
  columns: Table<Book>['columns'] = withShelvedRecordColumns({
    genre: new ReferenceColumn<Genre>('genre', GENRES, false),
    facts: new JsonColumn<Book['facts']>('facts', {
      propertyIndex: { kind: 'genre', columns: withShelvedRecordColumns },
    }),
  });
  indexes: Table<Book>['indexes'] = [{ columns: ['genre'], name: 'db_test_property_book_genre' }];
}

/** What the suite's watchers do, switched by each case; everything off is a table with no watcher. */
type PropertyIndexScene = {
  /** The before-delete watcher keeps rows whose note is `NOTE_OF_A_KEPT_ROW` out of the delete. */
  keepRows: boolean;
  /** A write of an index row is refused: the keeper's own step fails. */
  refuseIndexRows: boolean;
  /** The entries table's own read rule leaves the rows that carry a note out of a caller's read. */
  hideNoted: boolean;
  /** Run once, as the entries table's rule is next asked for a caller's read of its rows. */
  beforeTheRowsAreRead?: () => Promise<void>;
  /** What the watcher on the properties table was told after an update: the row's id and the state written. */
  told: [id: string | undefined, state: string | undefined][];
};

/** Hears every update of the properties table, the way a server that wants to know a fill's end declares itself. */
class ToldOfPropertiesWatcher implements TableWatcher<IndexedProperty> {
  constructor(
    private propertiesTable: Table<IndexedProperty>,
    private watched: PropertyIndexScene
  ) {}

  name(): string {
    return 'ToldOfPropertiesWatcher';
  }

  table(): Table<IndexedProperty> {
    return this.propertiesTable;
  }

  async afterUpdate<T extends IndexedProperty>(_recordUpdateCount: number, record: Partial<T>): Promise<void> {
    this.watched.told.push([record.id, record.state]);
  }
}

/**
 * Takes the entries the scene names out of a delete, the way a before-delete hook does it: out of
 * the delete's statement and out of its list of rows.
 */
class KeepingEntryWatcher implements TableWatcher<Entry> {
  constructor(
    private entryTable: Table<Entry>,
    private watched: PropertyIndexScene
  ) {}

  name(): string {
    return 'KeepingEntryWatcher';
  }

  table(): Table<Entry> {
    return this.entryTable;
  }

  async beforeDelete<T extends Entry>(
    recordsToDelete: T[],
    _initialQb: QueryBuilder<T>,
    deleteQb: QueryBuilder<T>
  ): Promise<void> {
    if (!this.watched.keepRows) {
      return;
    }

    const kept = recordsToDelete
      .filter((row) => row.note === PropertyEntryTable.NOTE_OF_A_KEPT_ROW)
      .map((row) => row.id);
    if (kept.length === 0) {
      return;
    }

    deleteQb.condition({ field: 'id', operator: 'NOT IN', value: kept as T[keyof T][] });
    for (let i = recordsToDelete.length - 1; i >= 0; i--) {
      if (kept.includes(recordsToDelete[i].id)) {
        recordsToDelete.splice(i, 1);
      }
    }
  }
}

/** Refuses the insert of an index row when the scene says so: the keeper's step then throws, after the row's own statement has run. */
class RefusingIndexRowsWatcher implements TableWatcher<PropertyIndexRow> {
  constructor(
    private indexTable: Table<PropertyIndexRow>,
    private watched: PropertyIndexScene
  ) {}

  name(): string {
    return 'RefusingIndexRowsWatcher';
  }

  table(): Table<PropertyIndexRow> {
    return this.indexTable;
  }

  async beforeInsert<T extends PropertyIndexRow>(
    record: Omit<T, keyof PropertyIndexRow>
  ): Promise<Omit<T, keyof PropertyIndexRow>> {
    if (this.watched.refuseIndexRows) {
      throw new Error('the index rows are refused');
    }

    return record;
  }
}

const spannerConfig = {
  projectId: 'proteinjs-test',
  instanceName: 'proteinjs-test',
  databaseName: 'test',
};

const entries = new PropertyEntryTable() as Table<Entry>;
const binders = new PropertyBinderTable() as Table<Binder>;
const shelves = new PropertyShelfTable() as Table<Shelf>;
const shelfGrants = new PropertyShelfGrantTable() as Table<ShelfGrant>;
const genres = new PropertyGenreTable() as Table<Genre>;
const books = new PropertyBookTable() as Table<Book>;
/** The suite's own tables by name; any other name is the library's to find (its derived tables among them). */
const getTable = (tableName: string): Table<any> =>
  [entries, binders, shelves, shelfGrants, genres, books].find((table) => table.name === tableName) ??
  tableByName(tableName);
const spannerDriver = new SpannerDriver(spannerConfig, getTable);
/**
 * The sessions the driver's database has out of its pool, once the event loop has turned: an ended
 * snapshot gives its session back on the turn after its end, and one that was never ended keeps it.
 */
const sessionsBorrowed = async (): Promise<number> => {
  await new Promise<void>((resolve) => setImmediate(resolve));
  return (spannerDriver as unknown as { getSpannerDb(): { pool_: { borrowed: number } } }).getSpannerDb().pool_
    .borrowed;
};

const shape = new PropertyIndexSchema().shapeOf(entries, 'fields');
/** The index's two tables, typed loosely: the index rows also hold the kind's own column and the copies. */
const index = shape.indexTable as Table<any>;
const properties = shape.propertiesTable as Table<any>;
const folderCopy = shape.included.find((included) => included.base === 'folder')!.copy;

const bookShape = new PropertyIndexSchema().shapeOf(books, 'facts');
const bookIndex = bookShape.indexTable as Table<any>;
const bookProperties = bookShape.propertiesTable as Table<any>;

const scene: PropertyIndexScene = { keepRows: false, refuseIndexRows: false, hideNoted: false, told: [] };

/** House-style access to a property index's own steps: a typed cast on the instance, never a public method. */
type PropertyIndexInternals = {
  windowRows: number;
  start(work: () => Promise<void>, failure: string, property: IndexedProperty): void;
  window(propertyId: string, state: 'building' | 'removing', after: string | undefined): Promise<string[] | undefined>;
  fillBatch(propertyId: string, rowIds: string[]): Promise<boolean>;
  removeBatch(propertyId: string, rowIds: string[]): Promise<boolean>;
};

type SourceRepositoryInternals = { objectCache: { [qualifiedName: string]: unknown[] } };
const objectCache = () => (SourceRepository.get() as unknown as SourceRepositoryInternals).objectCache;
// The books table joins the tables declared in source for this suite alone: a delete of a genre
// finds the declaring columns whose rows' kinds are genres among the declared tables.
const tablesBefore = SourceRepository.get().objects('@proteinjs/db/Table');
objectCache()['@proteinjs/db/Table'] = [...tablesBefore, books];
// The suite's watchers join the roster BEFORE its Dbs are made: a Db's construction builds the
// runner's watcher map from the roster.
const watchersBefore = SourceRepository.get().objects('@proteinjs/db/TableWatcher');
objectCache()['@proteinjs/db/TableWatcher'] = [
  ...watchersBefore,
  new KeepingEntryWatcher(entries, scene),
  new RefusingIndexRowsWatcher(shape.indexTable, scene),
  new ToldOfPropertiesWatcher(shape.propertiesTable, scene),
];

const transactionContext = new TransactionContext();
/** A caller's Db: whoever the suite says is acting. */
const db = new Db<any>(spannerDriver, getTable, transactionContext);
/** The system's Db. */
const systemDb = new Db<any>(spannerDriver, getTable, transactionContext, true);

// Two people, and two forms an entry can be of.
const ada = 'ada';
const ben = 'ben';
const letter = 'letter';
const receipt = 'receipt';

describe('a table whose JSON column declares a property index', () => {
  const dropTable = getDropTestTable(spannerDriver);
  const entryTables = [index, properties, entries, binders];
  const bookTables = [bookIndex, bookProperties, books, genres, shelves, shelfGrants];
  const suiteTables = [...entryTables, ...bookTables];

  /** A property that is indexed for a form's entries and stands, written as the library's own code writes it. */
  const standing = async (form: string, property: string, propertyType: PropertyIndexType) =>
    await systemDb.insert(properties, { kind: form, property, propertyType, state: 'standing' });

  /** What one index row holds: its value in its own type, `null` where the row has none. */
  const valueOf = (indexRow: any): unknown => {
    if (indexRow.empty) {
      return null;
    }
    if (indexRow.propertyType === 'text') {
      return indexRow.textValue;
    }
    if (indexRow.propertyType === 'number') {
      return indexRow.numberValue;
    }

    return moment(indexRow.timeValue).toISOString();
  };

  /** What a row's index rows hold, as the system reads them: each property with its value, by the property's name. */
  const heldBy = async (rowId: string): Promise<[property: string, value: unknown][]> =>
    (await systemDb.query(index, { rowId }))
      .map((indexRow: any): [string, unknown] => [indexRow.property, valueOf(indexRow)])
      .sort(([a], [b]) => a.localeCompare(b));

  beforeAll(async () => {
    registerTestUser();
    await SpannerEmulatorProvisioner.ensureProvisioned(spannerConfig);
    for (const table of suiteTables) {
      await dropTable(table);
    }
    for (const table of [binders, shelves, shelfGrants, genres]) {
      await spannerDriver.getTableManager().loadTable(table);
    }
    // With a declaring table, the schema sync makes its index's two tables.
    await spannerDriver.getTableManager().loadTable(entries);
    await spannerDriver.getTableManager().loadTable(books);
    // A delete reads every table that can hold a reference to the deleted rows: any registered
    // dynamic reference column can point at any table. Those tables must exist.
    const holdsDynamicReference = (table: Table<any>) =>
      Object.values(table.columns).some((column: any) => typeof column?.dynamicRefTableColName === 'string');
    for (const table of getTables().filter(holdsDynamicReference)) {
      await spannerDriver.getTableManager().loadTable(table);
    }
  }, 120000);

  afterAll(async () => {
    clearTestUser();
    actAs(undefined);
    for (const table of suiteTables) {
      await dropTable(table);
    }
    objectCache()['@proteinjs/db/TableWatcher'] = watchersBefore;
    objectCache()['@proteinjs/db/Table'] = tablesBefore;
    await SpannerEmulatorProvisioner.release();
  }, 60000);

  const emptied = async (tables: Table<any>[]) => {
    for (const table of tables) {
      await spannerDriver.runDml(() => ({ sql: `DELETE FROM \`${table.name}\` WHERE TRUE` }));
    }
  };

  beforeEach(async () => {
    scene.keepRows = false;
    scene.refuseIndexRows = false;
    scene.hideNoted = false;
    scene.beforeTheRowsAreRead = undefined;
    scene.told.length = 0;
    actAs(ada);
    await emptied(entryTables);
  });

  test('a row and its index rows are one commit: when the write of its index rows fails, the insert fails and no row is stored', async () => {
    await standing(letter, 'pages', 'number');
    scene.refuseIndexRows = true;

    await expect(db.insert(entries, { form: letter, note: 'refused', fields: { pages: 3 } })).rejects.toThrow(
      'the index rows are refused'
    );

    expect(await systemDb.query(entries, { note: 'refused' })).toEqual([]);
  });

  test('an update by id writes the new value on the index row of its row; a row whose form has no indexed property holds none', async () => {
    await standing(letter, 'pages', 'number');
    const ofAnIndexedForm = await db.insert(entries, { form: letter, fields: { pages: 3 } });
    const ofAnotherForm = await db.insert(entries, { form: receipt, fields: { pages: 3 } });
    expect(await heldBy(ofAnIndexedForm.id)).toEqual([['pages', 3]]);
    expect(await heldBy(ofAnotherForm.id)).toEqual([]);

    expect(await db.update(entries, { id: ofAnIndexedForm.id, fields: { pages: 4 } })).toBe(1);
    expect(await db.update(entries, { id: ofAnotherForm.id, fields: { pages: 4 } })).toBe(1);

    expect(await heldBy(ofAnIndexedForm.id)).toEqual([['pages', 4]]);
    expect(await heldBy(ofAnotherForm.id)).toEqual([]);
  });

  test('an update by a query changes the index rows of exactly the rows it wrote; an update by id that the rule of its caller kept from its row changes none', async () => {
    await standing(letter, 'pages', 'number');
    const adas = await db.insert(entries, { form: letter, folder: 'in', fields: { pages: 1 } });
    actAs(ben);
    const bens = await db.insert(entries, { form: letter, folder: 'in', fields: { pages: 1 } });

    // Ada's update names its rows by a condition both rows pass: her own rule narrows it to her row.
    actAs(ada);
    expect(await db.update(entries, { fields: { pages: 2 } }, { folder: 'in' })).toBe(1);
    expect(await heldBy(adas.id)).toEqual([['pages', 2]]);
    expect(await heldBy(bens.id)).toEqual([['pages', 1]]);

    // Her update of Ben's row by its id writes no row, and no index row.
    expect(await db.update(entries, { id: bens.id, fields: { pages: 9 } })).toBe(0);
    expect(await heldBy(bens.id)).toEqual([['pages', 1]]);
  });

  test('a delete by id, a delete by a query and a cascade leave no index row; a row a before-delete watcher kept from the delete keeps its index rows', async () => {
    await standing(letter, 'pages', 'number');
    const binder = await systemDb.insert(binders, { title: 'a binder' });
    const byId = await db.insert(entries, { form: letter, fields: { pages: 1 } });
    await db.insert(entries, { form: letter, folder: 'out', fields: { pages: 2 } });
    await db.insert(entries, {
      form: letter,
      binder: new Reference<Binder>(binders.name, binder.id),
      fields: { pages: 3 },
    });
    const kept = await db.insert(entries, {
      form: letter,
      note: PropertyEntryTable.NOTE_OF_A_KEPT_ROW,
      fields: { pages: 4 },
    });
    expect(await systemDb.query(index, {})).toHaveLength(4);

    expect(await db.delete(entries, { id: byId.id })).toBe(1);
    expect(await db.delete(entries, { folder: 'out' })).toBe(1);
    await systemDb.delete(binders, { id: binder.id });
    scene.keepRows = true;
    expect(await db.delete(entries, { id: kept.id })).toBe(0);

    expect((await systemDb.query(entries, {})).map((row: Entry) => row.id)).toEqual([kept.id]);
    expect((await systemDb.query(index, {})).map((indexRow: any) => indexRow.rowId)).toEqual([kept.id]);
    expect(await heldBy(kept.id)).toEqual([['pages', 4]]);
  });

  test('a rolled-back transaction leaves neither the row nor an index row', async () => {
    await standing(letter, 'pages', 'number');

    await expect(
      db.runTransaction(async () => {
        await db.insert(entries, { form: letter, note: 'turned back', fields: { pages: 5 } });
        throw new Error('the caller turns back');
      })
    ).rejects.toThrow('the caller turns back');

    expect(await systemDb.query(entries, { note: 'turned back' })).toEqual([]);
    expect(await systemDb.query(index, {})).toEqual([]);
  });

  test('a row the system writes for a person carries that person on its index rows, whoever is acting', async () => {
    await standing(letter, 'pages', 'number');
    actAs(ada);

    const bens = await systemDb.insert(entries, { owner: ben, form: letter, fields: { pages: 6 } });

    expect((await systemDb.query(index, { rowId: bens.id })).map((indexRow: any) => indexRow.owner)).toEqual([ben]);
  });

  test('what an index row holds: a text folded and cut, a number, a day as its midnight, and no value for what does not fit its type', async () => {
    await standing(letter, 'title', 'text');
    await standing(letter, 'pages', 'number');
    await standing(letter, 'due', 'time');
    const heldFor = async (fields: { [property: string]: unknown }) =>
      await heldBy((await db.insert(entries, { form: letter, fields })).id);

    // Capital omicron, delta, omicron, sigma. Lowered, its last letter is the final sigma (U+03C2),
    // which is written as the plain small sigma (U+03C3).
    const endsInASigma = String.fromCodePoint(0x39f, 0x394, 0x39f, 0x3a3);
    const foldedWithAPlainSigma = String.fromCodePoint(0x3bf, 0x3b4, 0x3bf, 0x3c3);
    expect(await heldFor({ title: endsInASigma, pages: 12.5, due: '2026-12-20' })).toEqual([
      ['due', '2026-12-20T00:00:00.000Z'],
      ['pages', 12.5],
      ['title', foldedWithAPlainSigma],
    ]);
    expect(await heldFor({ title: 'A'.repeat(300), due: '2026-12-20T07:10:00+02:00' })).toEqual([
      ['due', '2026-12-20T05:10:00.000Z'],
      ['pages', null],
      ['title', 'a'.repeat(255)],
    ]);
    // A dotted capital I (U+0130) lowers to two code points: the cut is made after the fold, by code points.
    const dottedCapitalI = String.fromCodePoint(0x130);
    const grown = await heldFor({ title: dottedCapitalI.repeat(200), pages: 'twelve', due: 'next week' });
    expect(
      grown.map(([property, value]) => [property, typeof value === 'string' ? Array.from(value).length : value])
    ).toEqual([
      ['due', null],
      ['pages', null],
      ['title', 255],
    ]);
    expect(await heldFor({ title: '', pages: null })).toEqual([
      ['due', null],
      ['pages', null],
      ['title', null],
    ]);
  });

  test('an update that names an included column rewrites its copy; one that names the form makes the index rows of the row those of its new form', async () => {
    await standing(letter, 'pages', 'number');
    await standing(receipt, 'total', 'number');
    const row = await db.insert(entries, { form: letter, folder: 'in', fields: { pages: 1, total: 20 } });

    await db.update(entries, { id: row.id, folder: 'out' });
    expect((await systemDb.query(index, { rowId: row.id })).map((indexRow: any) => indexRow[folderCopy])).toEqual([
      'out',
    ]);

    await db.update(entries, { id: row.id, form: receipt });
    expect(await heldBy(row.id)).toEqual([['total', 20]]);
    expect(
      (await systemDb.query(index, { rowId: row.id })).map((indexRow: any) => [indexRow.kind, indexRow[folderCopy]])
    ).toEqual([[receipt, 'out']]);
  });

  describe('add, remove and the fill', () => {
    /** A property index whose fills and removals wait in `held` until a case runs them, so a case can step between their batches. */
    const heldIndex = () => {
      const propertyIndex = new PropertyIndex(entries, 'fields', systemDb);
      const internals = propertyIndex as unknown as PropertyIndexInternals;
      const held: (() => Promise<void>)[] = [];
      internals.start = (work) => {
        held.push(work);
      };
      return { propertyIndex, internals, held };
    };

    /** Entries of Ada's letters, one for each number of pages, as they stand before a property is added. */
    const lettersOf = async (pages: number[]): Promise<Entry[]> => {
      const rows: Entry[] = [];
      for (const count of pages) {
        rows.push(await db.insert(entries, { form: letter, fields: { pages: count } }));
      }

      return rows;
    };

    /** Every entry holds exactly one index row, with the number of pages its row holds now. */
    const expectEachRowItsIndexRow = async () => {
      const rows: Entry[] = await systemDb.query(entries, {});
      for (const row of rows) {
        expect(await heldBy(row.id)).toEqual([['pages', row.fields!.pages]]);
      }
      expect(await systemDb.query(index, {})).toHaveLength(rows.length);
    };

    const states = async () =>
      (await systemDb.query(properties, {}))
        .map((property: any) => [property.kind, property.property, property.state])
        .sort();

    test('add names no owner and asks nobody: with nobody acting, one add indexes the property for every person’s rows of the kind, each index row carrying its own row’s person', async () => {
      const adas = await db.insert(entries, { form: letter, fields: { pages: 1 } });
      actAs(ben);
      const bens = await db.insert(entries, { form: letter, fields: { pages: 2 } });

      actAs(undefined);
      const propertyIndex = new PropertyIndex(entries, 'fields', systemDb);
      await propertyIndex.add({ kind: letter, property: 'pages', type: 'number' });
      await propertyIndex.settled();

      expect(await states()).toEqual([[letter, 'pages', 'standing']]);
      expect(await heldBy(adas.id)).toEqual([['pages', 1]]);
      expect(await heldBy(bens.id)).toEqual([['pages', 2]]);
      const whose = (await systemDb.query(index, {})).map((indexRow: any) => [indexRow.rowId, indexRow.owner]);
      expect(whose.sort()).toEqual(
        [
          [adas.id, ada],
          [bens.id, ben],
        ].sort()
      );
    });

    test('the same property added again is nothing new; with another type it is refused by name; removed, it leaves no index row and no row of its own', async () => {
      const propertyIndex = new PropertyIndex(entries, 'fields', systemDb);
      const [row] = await lettersOf([3]);
      await propertyIndex.add({ kind: letter, property: 'pages', type: 'number' });
      await propertyIndex.add({ kind: letter, property: 'pages', type: 'number' });
      await propertyIndex.settled();
      expect(await states()).toEqual([[letter, 'pages', 'standing']]);
      expect(await heldBy(row.id)).toEqual([['pages', 3]]);

      await expect(propertyIndex.add({ kind: letter, property: 'pages', type: 'text' })).rejects.toThrow(
        "is indexed as 'number' and cannot be added as 'text'"
      );
      await expect(
        propertyIndex.add({ kind: letter, property: 'pages', type: 'money' as PropertyIndexType })
      ).rejects.toThrow('a property is a text, a number or a time');

      await propertyIndex.remove({ kind: letter, property: 'pages' });
      await propertyIndex.settled();
      expect(await systemDb.query(index, {})).toEqual([]);
      expect(await systemDb.query(properties, {})).toEqual([]);
    });

    test('a fill over rows that stand, with saves made between its batches, leaves each row exactly its index row and its last value; a row deleted after its window was read gets none', async () => {
      const rows = await lettersOf([1, 2, 3, 4, 5]);
      const { propertyIndex, internals, held } = heldIndex();
      internals.windowRows = 2;
      await propertyIndex.add({ kind: letter, property: 'pages', type: 'number' });
      const [property] = await systemDb.query(properties, {});
      expect(held).toHaveLength(1);
      expect(await systemDb.query(index, {})).toEqual([]);

      // The fill's first window and its batch.
      const first = (await internals.window(property.id, 'building', undefined))!;
      expect(first).toHaveLength(2);
      expect(await internals.fillBatch(property.id, first)).toBe(true);

      // Saves made while the fill is under way: of a row it has reached, of one it has not, and a new row.
      const notReached = rows.map((row) => row.id).filter((id) => !first.includes(id));
      await db.update(entries, { id: first[0], fields: { pages: 10 } });
      await db.update(entries, { id: notReached[0], fields: { pages: 20 } });
      expect(await heldBy(first[0])).toEqual([['pages', 10]]);
      expect(await heldBy(notReached[0])).toEqual([]);
      const added = await db.insert(entries, { form: letter, fields: { pages: 30 } });
      expect(await heldBy(added.id)).toEqual([['pages', 30]]);

      // A row deleted after the next window was read and before its batch runs.
      const second = (await internals.window(property.id, 'building', first[first.length - 1]))!;
      expect(second.length).toBeGreaterThan(0);
      await db.delete(entries, { id: second[0] });
      expect(await internals.fillBatch(property.id, second)).toBe(true);
      expect(await systemDb.query(index, { rowId: second[0] })).toEqual([]);

      // The fill itself, whole, as it would have run.
      await held[0]();
      expect(await states()).toEqual([[letter, 'pages', 'standing']]);
      await expectEachRowItsIndexRow();
    });

    test('an add during a removal leaves each row exactly its index row: the removal it overtook stops at its next window and at its next batch', async () => {
      await lettersOf([1, 2, 3]);
      const { propertyIndex, internals, held } = heldIndex();
      internals.windowRows = 1;
      await propertyIndex.add({ kind: letter, property: 'pages', type: 'number' });
      await held.shift()!();
      const [property] = await systemDb.query(properties, {});
      await expectEachRowItsIndexRow();

      // The removal waits in `held`; its first window and batch, as they would have run, remove one row's index row.
      await propertyIndex.remove({ kind: letter, property: 'pages' });
      const first = (await internals.window(property.id, 'removing', undefined))!;
      expect(first).toHaveLength(1);
      expect(await internals.removeBatch(property.id, first)).toBe(true);
      expect(await systemDb.query(index, {})).toHaveLength(2);

      // The add overtakes it, and its fill runs whole.
      await propertyIndex.add({ kind: letter, property: 'pages', type: 'number' });
      await held.pop()!();

      // The removal reads the property's row at its next window and stops; so does a batch whose
      // window it had read already, and the removal itself.
      expect(await internals.window(property.id, 'removing', first[0])).toBeUndefined();
      expect(await internals.removeBatch(property.id, first)).toBe(false);
      await held.shift()!();
      expect(await states()).toEqual([[letter, 'pages', 'standing']]);
      await expectEachRowItsIndexRow();
    });

    test('a fill stopped and started again by resume leaves each row exactly its index row and the property standing; a watcher on the properties table is told once, at the end of the fill', async () => {
      await lettersOf([1, 2, 3, 4, 5]);
      const stopped = heldIndex();
      stopped.internals.windowRows = 2;
      await stopped.propertyIndex.add({ kind: letter, property: 'pages', type: 'number' });
      const [property] = await systemDb.query(properties, {});
      const first = (await stopped.internals.window(property.id, 'building', undefined))!;
      await stopped.internals.fillBatch(property.id, first);
      // The server stops here: the rest of this fill never runs.
      expect(await systemDb.query(index, {})).toHaveLength(2);
      scene.told.length = 0;

      // A server starts: what `Db.init` runs for each declaring column.
      const started = new PropertyIndex(entries, 'fields', systemDb);
      await started.resume();
      await started.settled();

      expect(await states()).toEqual([[letter, 'pages', 'standing']]);
      await expectEachRowItsIndexRow();
      expect(scene.told).toEqual([[property.id, 'standing']]);
    });
  });

  describe('a read by a property', () => {
    /** Ada's letters, a caller's builder with the kind at its root. */
    const letters = () =>
      new QueryBuilder<Entry>(entries.name).condition({ field: 'form', operator: '=', value: letter });
    const pagesOf = (rows: Entry[]) => rows.map((row) => row.fields?.pages ?? null);

    test('ordered by a property: the rows in its order, both ways, those with no value last, cut to the window; and one row through get', async () => {
      await standing(letter, 'pages', 'number');
      for (const pages of [3, 1, null, 2]) {
        await db.insert(entries, { form: letter, fields: pages === null ? { title: 'no pages' } : { pages } });
      }
      // Another person's letter, and Ada's entry of another form: neither is hers to find here.
      await systemDb.insert(entries, { owner: ben, form: letter, fields: { pages: 9 } });
      await db.insert(entries, { form: receipt, fields: { pages: 8 } });
      const byPages = (desc: boolean) => letters().sort([{ field: 'fields', property: 'pages', desc }]);

      expect(pagesOf(await db.query(entries, byPages(true).paginate({ start: 0, end: 10 })))).toEqual([3, 2, 1, null]);
      expect(pagesOf(await db.query(entries, byPages(false).paginate({ start: 0, end: 10 })))).toEqual([1, 2, 3, null]);
      expect(pagesOf(await db.query(entries, byPages(true).paginate({ start: 0, end: 2 })))).toEqual([3, 2]);
      expect(pagesOf([await db.get(entries, byPages(false))])).toEqual([1]);
    });

    test('a row the table’s own rule keeps from its caller is not answered, and the window fills from the rows after it', async () => {
      await standing(letter, 'pages', 'number');
      for (const [pages, note] of [
        [5, 'put away'],
        [4, null],
        [3, 'put away'],
        [2, 'put away'],
        [1, null],
      ] as [number, string | null][]) {
        await db.insert(entries, { form: letter, note, fields: { pages } });
      }
      scene.hideNoted = true;

      const rows = await db.query(
        entries,
        letters()
          .sort([{ field: 'fields', property: 'pages', desc: true }])
          .paginate({ start: 0, end: 2 })
      );

      expect(pagesOf(rows)).toEqual([4, 1]);
    });

    test('the statements of one read see the table at one moment: a row deleted after its index rows were read and before the rows are is answered as it stood, and the snapshot is ended with the read, also when the read throws', async () => {
      await standing(letter, 'pages', 'number');
      const written: Entry[] = [];
      for (const pages of [3, 2, 1]) {
        written.push(await db.insert(entries, { form: letter, fields: { pages } }));
      }
      const byPages = () =>
        letters()
          .sort([{ field: 'fields', property: 'pages', desc: true }])
          .paginate({ start: 0, end: 10 });
      scene.beforeTheRowsAreRead = async () => {
        await systemDb.delete(entries, { id: written[1].id });
      };

      expect(pagesOf(await db.query(entries, byPages()))).toEqual([3, 2, 1]);
      // The row is gone for the read after it.
      expect(pagesOf(await db.query(entries, byPages()))).toEqual([3, 1]);
      expect(await sessionsBorrowed()).toBe(0);

      // A read that throws after its snapshot was opened: a property nobody added.
      await expect(
        db.query(
          entries,
          letters()
            .sort([{ field: 'fields', property: 'never added' }])
            .paginate({ start: 0, end: 10 })
        )
      ).rejects.toThrow(/is not indexed for the kind/);
      expect(await sessionsBorrowed()).toBe(0);
    });

    /** Seven of Ada's letters, with a number, a text and a time indexed: some hold all three, some one, one none. */
    const sevenLetters = async (): Promise<Entry[]> => {
      await standing(letter, 'pages', 'number');
      await standing(letter, 'title', 'text');
      await standing(letter, 'due', 'time');
      const rows: Entry[] = [];
      for (const fields of [
        { pages: 1, title: 'Alpha', due: '2026-12-01' },
        { pages: 2, title: 'alto', due: '2026-12-10' },
        { pages: 3, title: 'BETA', due: '2026-12-20T07:10:00Z' },
        { pages: 4, title: 'beta max', due: '2027-01-05' },
        { title: 'Gamma' },
        { pages: 6 },
        {},
      ]) {
        rows.push(await db.insert(entries, { form: letter, fields }));
      }
      return rows;
    };
    // The same tests in memory, over a row's fields: a text without regard to case, a time by its instant.
    const has = (value: unknown) => value !== undefined && value !== null;
    const text = (fields: any) => (has(fields.title) ? String(fields.title).toLowerCase() : undefined);
    const time = (fields: any) => (has(fields.due) ? new Date(fields.due).getTime() : undefined);
    const on = (day: string) => new Date(day).getTime();

    test('each comparison on a property answers the rows the same test answers over the same rows in memory: a number, a text without regard to case, a time', async () => {
      const rows = await sevenLetters();
      const comparisons: [property: string, operator: string, value: unknown, holds: (fields: any) => boolean][] = [
        ['pages', '=', 2, (fields) => fields.pages === 2],
        ['pages', '<>', 2, (fields) => has(fields.pages) && fields.pages !== 2],
        ['pages', '<', 3, (fields) => has(fields.pages) && fields.pages < 3],
        ['pages', '>=', 3, (fields) => has(fields.pages) && fields.pages >= 3],
        ['pages', 'BETWEEN', [2, 4], (fields) => has(fields.pages) && fields.pages >= 2 && fields.pages <= 4],
        ['pages', 'IN', [1, 6, 7], (fields) => [1, 6, 7].includes(fields.pages)],
        ['pages', 'NOT IN', [1, 6], (fields) => has(fields.pages) && ![1, 6].includes(fields.pages)],
        ['pages', 'IS NULL', undefined, (fields) => !has(fields.pages)],
        ['pages', 'IS NOT NULL', undefined, (fields) => has(fields.pages)],
        ['title', '=', 'beta', (fields) => text(fields) === 'beta'],
        ['title', '!=', 'ALPHA', (fields) => has(fields.title) && text(fields) !== 'alpha'],
        ['title', '>', 'b', (fields) => has(fields.title) && (text(fields) as string) > 'b'],
        ['title', 'IN', ['ALTO', 'gamma'], (fields) => ['alto', 'gamma'].includes(text(fields) as string)],
        ['title', 'LIKE', 'Al%', (fields) => has(fields.title) && (text(fields) as string).indexOf('al') === 0],
        ['title', 'NOT LIKE', 'al%', (fields) => has(fields.title) && (text(fields) as string).indexOf('al') !== 0],
        ['title', 'LIKE', 'beta', (fields) => text(fields) === 'beta'],
        ['due', '>=', '2026-12-10', (fields) => has(fields.due) && (time(fields) as number) >= on('2026-12-10')],
        [
          'due',
          '<',
          new Date('2026-12-20T07:10:00Z'),
          (fields) => has(fields.due) && (time(fields) as number) < on('2026-12-20T07:10:00Z'),
        ],
        ['due', '=', '2026-12-01', (fields) => time(fields) === on('2026-12-01')],
        [
          'due',
          'BETWEEN',
          ['2026-12-05', '2026-12-31'],
          (fields) =>
            has(fields.due) &&
            (time(fields) as number) >= on('2026-12-05') &&
            (time(fields) as number) <= on('2026-12-31'),
        ],
      ];

      for (const [property, operator, value, holds] of comparisons) {
        const condition: any =
          value === undefined
            ? { field: 'fields', property, operator }
            : { field: 'fields', property, operator, value };
        const answered: Entry[] = await db.query(
          entries,
          letters().condition(condition).paginate({ start: 0, end: 20 })
        );
        const expected = rows.filter((row) => holds(row.fields)).map((row) => row.id);
        expect([`${property} ${operator}`, answered.map((row) => row.id).sort()]).toEqual([
          `${property} ${operator}`,
          expected.sort(),
        ]);
      }
    });

    test('several properties at once, and a group of OR beside the property a read walks, answer the rows the same tests answer over the same rows in memory, in the walked property’s order', async () => {
      const rows = await sevenLetters();
      const title = (fields: any) => String(text(fields));
      const due = (fields: any) => Number(time(fields));
      const of = (property: string, operator: string, value?: unknown): any =>
        value === undefined ? { field: 'fields', property, operator } : { field: 'fields', property, operator, value };
      const byPages = (qb: QueryBuilder<Entry>) => qb.sort([{ field: 'fields', property: 'pages', desc: true }]);
      const reads: [
        what: string,
        ask: (qb: QueryBuilder<Entry>) => QueryBuilder<Entry>,
        holds: (fields: any) => boolean,
      ][] = [
        [
          'two properties',
          (qb) => qb.condition(of('pages', '>=', 2)).condition(of('title', 'LIKE', 'b%')),
          (fields) => has(fields.pages) && fields.pages >= 2 && has(fields.title) && title(fields).indexOf('b') === 0,
        ],
        [
          'three properties',
          (qb) =>
            qb
              .condition(of('pages', '<=', 4))
              .condition(of('title', '>', 'a'))
              .condition(of('due', '>=', '2026-12-10')),
          (fields) =>
            has(fields.pages) &&
            fields.pages <= 4 &&
            has(fields.title) &&
            title(fields) > 'a' &&
            has(fields.due) &&
            due(fields) >= on('2026-12-10'),
        ],
        [
          'two conditions on a second property',
          (qb) =>
            byPages(qb)
              .condition(of('title', '>=', 'ALTO'))
              .condition(of('title', '<', 'c')),
          (fields) => has(fields.title) && title(fields) >= 'alto' && title(fields) < 'c',
        ],
        [
          'a second property with no value',
          (qb) => qb.condition(of('pages', '>=', 1)).condition(of('title', 'IS NULL')),
          (fields) => has(fields.pages) && fields.pages >= 1 && !has(fields.title),
        ],
        [
          'a group of OR beside a sort',
          (qb) => byPages(qb).or([of('title', '=', 'ALPHA'), of('due', '>=', '2027-01-01')]),
          (fields) => text(fields) === 'alpha' || (has(fields.due) && due(fields) >= on('2027-01-01')),
        ],
        [
          'a group of OR that names the walked property too',
          (qb) => qb.condition(of('pages', 'IS NOT NULL')).or([of('title', '=', 'gamma'), of('pages', '=', 6)]),
          (fields) => has(fields.pages) && (text(fields) === 'gamma' || fields.pages === 6),
        ],
        [
          'a group of AND under the root',
          (qb) => qb.and([of('pages', '>', 1), of('title', 'IS NOT NULL')]),
          (fields) => has(fields.pages) && fields.pages > 1 && has(fields.title),
        ],
        [
          'a group of OR on one text, both ways of writing its letters',
          (qb) => byPages(qb).or([of('title', '=', 'BETA MAX'), of('title', 'LIKE', 'AL%')]),
          (fields) => text(fields) === 'beta max' || (has(fields.title) && title(fields).indexOf('al') === 0),
        ],
      ];

      for (const [what, ask, holds] of reads) {
        const answered: Entry[] = await db.query(entries, ask(letters()).paginate({ start: 0, end: 20 }));
        const expected = rows.filter((row) => holds(row.fields)).map((row) => row.id);
        expect([what, answered.map((row) => row.id).sort()]).toEqual([what, expected.sort()]);
        expect([what, expected.length > 0]).toEqual([what, true]);
      }

      const inOrder: Entry[] = await db.query(
        entries,
        byPages(letters())
          .or([of('title', '=', 'ALPHA'), of('due', '>=', '2026-12-10')])
          .paginate({ start: 0, end: 3 })
      );
      expect(pagesOf(inOrder)).toEqual([4, 3, 2]);
    });

    test('the pager by a property: windows of two neither skip nor repeat a row among rows of one value, go on into the rows with no value, and end, the largest first and the smallest first, also from a row of 0, which is what a row with no value holds in that column; by an included column behind a value of the property, the same', async () => {
      await standing(letter, 'pages', 'number');
      const filedOn = (day: number) => moment.utc(`2026-12-${day}T00:00:00Z`);
      // Three letters of three pages, filed on three days: among them the index's own order is the day filed, the latest first.
      // Two of 0 pages, filed before the two of no pages: by the day alone, those two would not stand past them.
      for (const [pages, day] of [
        [3, 10],
        [3, 12],
        [3, 11],
        [2, 15],
        [null, 17],
        [0, 13],
        [null, 19],
        [1, 21],
        [0, 14],
      ] as [number | null, number][]) {
        await db.insert(entries, { form: letter, filedAt: filedOn(day), fields: pages === null ? {} : { pages } });
      }
      const told = (rows: Entry[]) => rows.map((row) => [row.fields?.pages ?? null, moment(row.filedAt).utc().date()]);
      /** Every window of two of the pager in an order, to its end: the rows' ids as they came. */
      const pagedBy = async (sort: { field: 'fields'; property: string; desc?: boolean }[]): Promise<string[]> => {
        const pager = new CursorWindowPager<Entry>(entries, letters, sort, { db });
        const paged: string[] = [];
        let anchor: CursorAnchor | null = null;
        for (let windows = 0; windows < 10; windows++) {
          const window: { rows: Entry[]; nextAnchor: CursorAnchor | null } = await pager.loadWindow(anchor, 2);
          paged.push(...window.rows.map((row) => row.id));
          anchor = window.nextAnchor;
          if (anchor === null) {
            break;
          }
        }
        return paged;
      };

      const byPages = [{ field: 'fields' as const, property: 'pages', desc: true }];
      const whole: Entry[] = await db.query(entries, letters().sort(byPages).paginate({ start: 0, end: 20 }));
      expect(told(whole)).toEqual([
        [3, 12],
        [3, 11],
        [3, 10],
        [2, 15],
        [1, 21],
        [0, 14],
        [0, 13],
        [null, 19],
        [null, 17],
      ]);
      expect(await pagedBy(byPages)).toEqual(whole.map((row) => row.id));

      // The smallest first: its first window of two ends at a row of 0.
      const smallestFirst = [{ field: 'fields' as const, property: 'pages' }];
      const wholeUp: Entry[] = await db.query(entries, letters().sort(smallestFirst).paginate({ start: 0, end: 20 }));
      expect(told(wholeUp)).toEqual([
        [0, 14],
        [0, 13],
        [1, 21],
        [2, 15],
        [3, 12],
        [3, 11],
        [3, 10],
        [null, 19],
        [null, 17],
      ]);
      expect(await pagedBy(smallestFirst)).toEqual(wholeUp.map((row) => row.id));

      // By the day filed, behind a value of the property: the pager's own way on from an anchor, on the index rows' copies.
      const ofThreePages = new CursorWindowPager<Entry>(
        entries,
        () => letters().condition({ field: 'fields', property: 'pages', operator: '=', value: 3 }),
        [{ field: 'filedAt', desc: true }],
        { db }
      );
      const first = await ofThreePages.loadWindow(null, 2);
      const second = await ofThreePages.loadWindow(first.nextAnchor, 2);
      expect([...first.rows, ...second.rows].map((row) => moment(row.filedAt).utc().date())).toEqual([12, 11, 10]);
      expect(second.nextAnchor).toBeNull();
    });

    test('a group of OR as a read’s only narrowing by a property, and several values of one property, in the order of an included column: each row once, in that order, either way, cut to the window; the pager goes on from the last row', async () => {
      await standing(letter, 'pages', 'number');
      await standing(letter, 'title', 'text');
      const filedOn = (day: number) => moment.utc(`2026-12-${day}T00:00:00Z`);
      for (const [pages, title, day] of [
        [3, 'x', 10],
        [3, 'a', 12],
        [1, 'x', 11],
        [2, 'b', 15],
        [1, 'c', 19],
      ] as [number, string, number][]) {
        await db.insert(entries, { form: letter, filedAt: filedOn(day), fields: { pages, title } });
      }
      const daysOf = (rows: Entry[]) => rows.map((row) => moment(row.filedAt).utc().date());
      // One letter has three pages and is titled so: it stands in both branches.
      const ofThreePagesOrTitledX = () =>
        letters().or([
          { field: 'fields', property: 'pages', operator: '=', value: 3 },
          { field: 'fields', property: 'title', operator: '=', value: 'X' },
        ]);
      const newestFirst = [{ field: 'filedAt' as const, desc: true }];
      const read = async (qb: QueryBuilder<Entry>, window: number): Promise<number[]> =>
        daysOf(await db.query(entries, qb.paginate({ start: 0, end: window })));

      expect(await read(ofThreePagesOrTitledX().sort(newestFirst), 10)).toEqual([12, 11, 10]);
      expect(await read(ofThreePagesOrTitledX().sort([{ field: 'filedAt' }]), 10)).toEqual([10, 11, 12]);
      expect(await read(ofThreePagesOrTitledX().sort(newestFirst), 2)).toEqual([12, 11]);
      expect(
        await read(
          letters()
            .condition({ field: 'fields', property: 'pages', operator: 'IN', value: [3, 1] })
            .sort(newestFirst),
          10
        )
      ).toEqual([19, 12, 11, 10]);

      const pager = new CursorWindowPager<Entry>(entries, ofThreePagesOrTitledX, newestFirst, { db });
      const first = await pager.loadWindow(null, 2);
      const second = await pager.loadWindow(first.nextAnchor, 2);
      expect([daysOf(first.rows), daysOf(second.rows), second.nextAnchor]).toEqual([[12, 11], [10], null]);
    });

    test('given values of a property are taken in turn: the rows of each given value in the order given, then of any other value, then those with none, each turn in a second property’s order; the pager goes on from the turn a window ended in; given values alone, the same', async () => {
      await standing(letter, 'status', 'text');
      await standing(letter, 'pages', 'number');
      for (const [status, pages] of [
        ['done', 1],
        ['todo', 2],
        ['doing', 3],
        ['todo', 5],
        [null, 9],
        ['Done', 4],
        ['later', 6],
        ['todo', null],
      ] as [string | null, number | null][]) {
        const fields = { ...(status === null ? {} : { status }), ...(pages === null ? {} : { pages }) };
        await db.insert(entries, { form: letter, fields });
      }
      const told = (rows: Entry[]) => rows.map((row) => [row.fields?.status ?? null, row.fields?.pages ?? null]);
      const byStatusThenPages = [
        { field: 'fields' as const, property: 'status', byValues: ['todo', 'doing', 'done'] },
        { field: 'fields' as const, property: 'pages', desc: true },
      ];

      const whole: Entry[] = await db.query(entries, letters().sort(byStatusThenPages).paginate({ start: 0, end: 20 }));
      expect(told(whole)).toEqual([
        ['todo', 5],
        ['todo', 2],
        ['todo', null],
        ['doing', 3],
        ['Done', 4],
        ['done', 1],
        ['later', 6],
        [null, 9],
      ]);
      // A window that the first given value fills.
      expect(told(await db.query(entries, letters().sort(byStatusThenPages).paginate({ start: 0, end: 2 })))).toEqual([
        ['todo', 5],
        ['todo', 2],
      ]);

      const pager = new CursorWindowPager<Entry>(entries, letters, byStatusThenPages, { db });
      const paged: unknown[][] = [];
      let anchor: CursorAnchor | null = null;
      for (let windows = 0; windows < 10; windows++) {
        const window: { rows: Entry[]; nextAnchor: CursorAnchor | null } = await pager.loadWindow(anchor, 3);
        paged.push(...told(window.rows));
        anchor = window.nextAnchor;
        if (anchor === null) {
          break;
        }
      }
      expect(paged).toEqual(told(whole));

      // Given values alone: each turn in the property's own order, here smallest first among the other values.
      const byStatus = [{ field: 'fields' as const, property: 'status', byValues: ['doing', 'todo'] }];
      const statuses: Entry[] = await db.query(entries, letters().sort(byStatus).paginate({ start: 0, end: 20 }));
      expect(statuses.map((row) => (row.fields?.status ? String(row.fields.status).toLowerCase() : null))).toEqual([
        'doing',
        'todo',
        'todo',
        'todo',
        'done',
        'done',
        'later',
        null,
      ]);
    });
  });

  describe('a table whose rows belong to a record that several people read', () => {
    let adasShelf: Reference<Shelf>;
    let bensShelf: Reference<Shelf>;
    let novel: Reference<Genre>;
    let atlas: Reference<Genre>;

    /** A property that is indexed for a genre's books and stands, written as the library's own code writes it. */
    const standingFor = async (genre: Reference<Genre>, property: string, propertyType: PropertyIndexType) =>
      await systemDb.insert(bookProperties, { kind: genre._id, property, propertyType, state: 'standing' });

    /** Which properties are indexed, as the properties table holds them: the genre and the property. */
    const registered = async () =>
      (await systemDb.query(bookProperties, {})).map((property: any) => [property.kind, property.property]).sort();

    /** The books' index rows as the system reads them: the row, the property, and the record each is under. */
    const indexRows = async (): Promise<{ rowId: string; property: string; shelf: string; shelfTable: string }[]> =>
      (await systemDb.query(bookIndex, {})).map((indexRow: any) => ({
        rowId: indexRow.rowId,
        property: indexRow.property,
        shelf: indexRow.shelf?._id,
        shelfTable: indexRow.shelfTable,
      }));

    beforeEach(async () => {
      await emptied(bookTables);
      const shelfOf = async (person: string) => {
        const shelf = await systemDb.insert(shelves, { title: `the shelf of ${person}` });
        await systemDb.insert(shelfGrants, { shelf: shelf.id, reader: person });
        return new Reference<Shelf>(SHELVES, shelf.id);
      };
      const genreOf = async (name: string) =>
        new Reference<Genre>(GENRES, (await systemDb.insert(genres, { name })).id);
      adasShelf = ownShelves[ada] = await shelfOf(ada);
      bensShelf = ownShelves[ben] = await shelfOf(ben);
      novel = await genreOf('novel');
      atlas = await genreOf('atlas');
    });

    test('a row one person adds inside another’s record carries that record on its index rows, and never the one a default would give its writer', async () => {
      await standingFor(novel, 'pages', 'number');
      actAs(ben);

      const bensInAdas = await db.insert(books, { shelf: adasShelf, genre: novel, facts: { pages: 7 } });

      expect(await indexRows()).toEqual([
        { rowId: bensInAdas.id, property: 'pages', shelf: adasShelf._id, shelfTable: SHELVES },
      ]);
    });

    test('a row one person adds inside another’s record is found by a property by every reader of that record, in the order asked, and no longer by one who has stopped being its reader; the system finds the rows of the records it names', async () => {
      await standingFor(novel, 'pages', 'number');
      const bensReadingOfAdas = await systemDb.insert(shelfGrants, { shelf: adasShelf._id, reader: ben });
      actAs(ben);
      await db.insert(books, { shelf: adasShelf, genre: novel, facts: { pages: 7 } });
      await db.insert(books, { genre: novel, facts: { pages: 9 } });
      actAs(ada);
      await db.insert(books, { genre: novel, facts: { pages: 3 } });
      /** The novels of the shelves a read names, by their pages. */
      const novelsOf = (shelfIds: string[], desc = true) =>
        new QueryBuilder<Book>(books.name)
          .condition({ field: 'genre', operator: '=', value: novel._id })
          .condition({ field: 'shelf', operator: 'IN', value: shelfIds })
          .sort([{ field: 'facts', property: 'pages', desc }])
          .paginate({ start: 0, end: 10 });
      const pagesOf = (rows: Book[]) => rows.map((row) => row.facts?.pages);
      const adas = adasShelf._id as string;
      const bothShelves = [adas, bensShelf._id as string];

      // Ada reads her own shelf alone: the other shelf she names answers her nothing.
      expect(pagesOf(await db.query(books, novelsOf(bothShelves)))).toEqual([7, 3]);
      actAs(ben);
      expect(pagesOf(await db.query(books, novelsOf(bothShelves)))).toEqual([9, 7, 3]);
      // Smallest first, through the one read index of a table whose rows belong to records.
      expect(pagesOf(await db.query(books, novelsOf(bothShelves, false)))).toEqual([3, 7, 9]);
      expect(pagesOf(await db.query(books, novelsOf([adas])))).toEqual([7, 3]);
      expect(pagesOf(await systemDb.query(books, novelsOf(bothShelves)))).toEqual([9, 7, 3]);

      await systemDb.delete(shelfGrants, { id: bensReadingOfAdas.id });

      expect(pagesOf(await db.query(books, novelsOf(bothShelves)))).toEqual([9]);
      expect(pagesOf(await db.query(books, novelsOf([adas])))).toEqual([]);
    });

    test('a row moved to another record has its index rows under the new record and none under the old', async () => {
      await standingFor(novel, 'pages', 'number');
      await standingFor(novel, 'title', 'text');
      const book = await db.insert(books, { genre: novel, facts: { pages: 7, title: 'a title' } });
      expect((await indexRows()).map((indexRow) => indexRow.shelf)).toEqual([adasShelf._id, adasShelf._id]);

      // Ada reads her own shelf by its grant, so her update reaches the row.
      expect(await db.update(books, { id: book.id, shelf: bensShelf })).toBe(1);

      expect((await indexRows()).map((indexRow) => [indexRow.rowId, indexRow.shelf, indexRow.shelfTable])).toEqual([
        [book.id, bensShelf._id, SHELVES],
        [book.id, bensShelf._id, SHELVES],
      ]);
    });

    test('a kind’s row deleted takes the properties indexed for that kind with it, in the same commit, and nothing else: another kind’s stay, and so do the index rows of its rows', async () => {
      await standingFor(novel, 'pages', 'number');
      await standingFor(atlas, 'pages', 'number');
      const book = await systemDb.insert(books, { shelf: adasShelf, genre: novel, facts: { pages: 7 } });
      const bothKinds = [
        [atlas._id, 'pages'],
        [novel._id, 'pages'],
      ].sort();

      // Turned back with its caller's transaction, the kind and its properties both stand.
      await expect(
        systemDb.runTransaction(async () => {
          await systemDb.delete(genres, { id: novel._id });
          throw new Error('the caller turns back');
        })
      ).rejects.toThrow('the caller turns back');
      expect(await registered()).toEqual(bothKinds);

      expect(await systemDb.delete(genres, { id: novel._id })).toBe(1);

      expect(await registered()).toEqual([[atlas._id, 'pages']]);
      expect((await indexRows()).map((indexRow) => [indexRow.rowId, indexRow.property])).toEqual([[book.id, 'pages']]);
    });

    test('remove walks the kind’s rows a window at a time and leaves no index row of the property in any record, and no row of its own; the index rows of another property stay', async () => {
      const inShelf = async (shelf: Reference<Shelf>, pages: number) =>
        await systemDb.insert(books, { shelf, genre: novel, facts: { pages, title: `of ${pages} pages` } });
      for (const pages of [1, 2, 3]) {
        await inShelf(adasShelf, pages);
      }
      for (const pages of [4, 5]) {
        await inShelf(bensShelf, pages);
      }
      const propertyIndex = new PropertyIndex(books, 'facts', systemDb);
      (propertyIndex as unknown as PropertyIndexInternals).windowRows = 2;
      await propertyIndex.add({ kind: novel._id, property: 'pages', type: 'number' });
      await propertyIndex.settled();
      await propertyIndex.add({ kind: novel._id, property: 'title', type: 'text' });
      await propertyIndex.settled();
      // One add of each served both people's books: five rows, two index rows each.
      expect(await indexRows()).toHaveLength(10);

      await propertyIndex.remove({ kind: novel._id, property: 'pages' });
      await propertyIndex.settled();

      const left = await indexRows();
      expect(left.map((indexRow) => indexRow.property)).toEqual(['title', 'title', 'title', 'title', 'title']);
      expect(left.filter((indexRow) => indexRow.shelf === adasShelf._id)).toHaveLength(3);
      expect(left.filter((indexRow) => indexRow.shelf === bensShelf._id)).toHaveLength(2);
      expect(await registered()).toEqual([[novel._id, 'title']]);
    });
  });
});
