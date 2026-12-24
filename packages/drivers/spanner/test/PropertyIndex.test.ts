import moment from 'moment';
import { SourceRepository } from '@proteinjs/reflection';
import {
  DateTimeColumn,
  Db,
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
 * read rule), and its index's two tables are made through that kind's own function.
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
    note: new StringColumn('note'),
    binder: new ReferenceColumn<Binder>('binder', 'db_test_property_binder', false),
    fields: new JsonColumn<Entry['fields']>('fields', {
      propertyIndex: {
        kind: 'form',
        columns: withOwnedRecordColumns,
        include: [{ column: 'filedAt', desc: true }, 'folder'],
      },
    }),
  });
  indexes: Table<Entry>['indexes'] = [{ columns: ['owner', 'form'], name: 'db_test_property_entry_owner_form' }];
}

/** What the suite's watchers do, switched by each case; everything off is a table with no watcher. */
type PropertyIndexScene = {
  /** The before-delete watcher keeps rows whose note is `NOTE_OF_A_KEPT_ROW` out of the delete. */
  keepRows: boolean;
  /** A write of an index row is refused: the keeper's own step fails. */
  refuseIndexRows: boolean;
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
/** The suite's own tables by name; any other name is the library's to find (its derived tables among them). */
const getTable = (tableName: string): Table<any> =>
  [entries, binders].find((table) => table.name === tableName) ?? tableByName(tableName);
const spannerDriver = new SpannerDriver(spannerConfig, getTable);

const shape = new PropertyIndexSchema().shapeOf(entries, 'fields');
/** The index's two tables, typed loosely: their rows also hold the kind's own column and the copies. */
const index = shape.indexTable as Table<any>;
const properties = shape.propertiesTable as Table<any>;
const folderCopy = shape.included.find((included) => included.base === 'folder')!.copy;

const scene: PropertyIndexScene = { keepRows: false, refuseIndexRows: false, told: [] };

/** House-style access to a property index's own steps: a typed cast on the instance, never a public method. */
type PropertyIndexInternals = {
  windowRows: number;
  start(work: () => Promise<void>, failure: string, property: IndexedProperty): void;
  fillWindow(propertyId: string, after: string | undefined): Promise<string[] | undefined>;
  fillBatch(propertyId: string, rowIds: string[]): Promise<boolean>;
  removeBatch(propertyId: string): Promise<boolean | undefined>;
};

type SourceRepositoryInternals = { objectCache: { [qualifiedName: string]: unknown[] } };
const objectCache = () => (SourceRepository.get() as unknown as SourceRepositoryInternals).objectCache;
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
  const suiteTables = [index, properties, entries, binders];

  /** A property that is indexed for a form's entries of one person and stands, written as the library's own code writes it. */
  const standing = async (form: string, owner: string, property: string, propertyType: PropertyIndexType) =>
    await systemDb.insert(properties, { kind: form, owner, property, propertyType, state: 'standing' });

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
    await spannerDriver.getTableManager().loadTable(binders);
    // With the entries table, the schema sync makes its index's two tables.
    await spannerDriver.getTableManager().loadTable(entries);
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
    await SpannerEmulatorProvisioner.release();
  }, 60000);

  beforeEach(async () => {
    scene.keepRows = false;
    scene.refuseIndexRows = false;
    scene.told.length = 0;
    actAs(ada);
    for (const table of suiteTables) {
      await spannerDriver.runDml(() => ({ sql: `DELETE FROM \`${table.name}\` WHERE TRUE` }));
    }
  });

  test('a row and its index rows are one commit: when the write of its index rows fails, the insert fails and no row is stored', async () => {
    await standing(letter, ada, 'pages', 'number');
    scene.refuseIndexRows = true;

    await expect(db.insert(entries, { form: letter, note: 'refused', fields: { pages: 3 } })).rejects.toThrow(
      'the index rows are refused'
    );

    expect(await systemDb.query(entries, { note: 'refused' })).toEqual([]);
  });

  test('an update by id writes the new value on the index row of its row; a row whose form has no indexed property holds none', async () => {
    await standing(letter, ada, 'pages', 'number');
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
    await standing(letter, ada, 'pages', 'number');
    await standing(letter, ben, 'pages', 'number');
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
    await standing(letter, ada, 'pages', 'number');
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
    await standing(letter, ada, 'pages', 'number');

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
    await standing(letter, ben, 'pages', 'number');
    actAs(ada);

    const bens = await systemDb.insert(entries, { owner: ben, form: letter, fields: { pages: 6 } });

    expect((await systemDb.query(index, { rowId: bens.id })).map((indexRow: any) => indexRow.owner)).toEqual([ben]);
  });

  test('what an index row holds: a text folded and cut, a number, a day as its midnight, and no value for what does not fit its type', async () => {
    await standing(letter, ada, 'title', 'text');
    await standing(letter, ada, 'pages', 'number');
    await standing(letter, ada, 'due', 'time');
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
    await standing(letter, ada, 'pages', 'number');
    await standing(receipt, ada, 'total', 'number');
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
        .map((property: any) => [property.owner, property.kind, property.property, property.state])
        .sort();

    test('add as a person indexes the property for that person; with nobody acting and no owner named it is refused in the words of the kind', async () => {
      const propertyIndex = new PropertyIndex(entries, 'fields', systemDb);
      actAs(ben);
      await propertyIndex.add({ kind: letter, property: 'pages', type: 'number' });
      await propertyIndex.settled();
      expect(await states()).toEqual([[ben, letter, 'pages', 'standing']]);

      actAs(undefined);
      await expect(propertyIndex.add({ kind: letter, property: 'due', type: 'time' })).rejects.toThrow(
        'Nobody is acting for an owned write'
      );
      await propertyIndex.add({ kind: letter, property: 'due', type: 'time', owner: { owner: ada } });
      await propertyIndex.settled();
      expect(await states()).toEqual([
        [ada, letter, 'due', 'standing'],
        [ben, letter, 'pages', 'standing'],
      ]);
    });

    test('the same property added again is nothing new; with another type it is refused by name; removed, it leaves no index row and no row of its own', async () => {
      const propertyIndex = new PropertyIndex(entries, 'fields', systemDb);
      const [row] = await lettersOf([3]);
      await propertyIndex.add({ kind: letter, property: 'pages', type: 'number' });
      await propertyIndex.add({ kind: letter, property: 'pages', type: 'number' });
      await propertyIndex.settled();
      expect(await states()).toEqual([[ada, letter, 'pages', 'standing']]);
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
      const first = (await internals.fillWindow(property.id, undefined))!;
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
      const second = (await internals.fillWindow(property.id, first[first.length - 1]))!;
      expect(second.length).toBeGreaterThan(0);
      await db.delete(entries, { id: second[0] });
      expect(await internals.fillBatch(property.id, second)).toBe(true);
      expect(await systemDb.query(index, { rowId: second[0] })).toEqual([]);

      // The fill itself, whole, as it would have run.
      await held[0]();
      expect(await states()).toEqual([[ada, letter, 'pages', 'standing']]);
      await expectEachRowItsIndexRow();
    });

    test('an add during a removal leaves each row exactly its index row: the removal it overtook stops at its next batch', async () => {
      await lettersOf([1, 2, 3]);
      const { propertyIndex, internals, held } = heldIndex();
      internals.windowRows = 1;
      await propertyIndex.add({ kind: letter, property: 'pages', type: 'number' });
      await held.shift()!();
      const [property] = await systemDb.query(properties, {});
      await expectEachRowItsIndexRow();

      // The removal waits in `held`; its first batch, as it would have run, removes one index row.
      await propertyIndex.remove({ kind: letter, property: 'pages' });
      expect(await internals.removeBatch(property.id)).toBe(true);
      expect(await systemDb.query(index, {})).toHaveLength(2);

      // The add overtakes it, and its fill runs whole.
      await propertyIndex.add({ kind: letter, property: 'pages', type: 'number' });
      await held.pop()!();

      // The removal's next batch reads the property's row and stops; so does the removal itself.
      expect(await internals.removeBatch(property.id)).toBeUndefined();
      await held.shift()!();
      expect(await states()).toEqual([[ada, letter, 'pages', 'standing']]);
      await expectEachRowItsIndexRow();
    });

    test('a fill stopped and started again by resume leaves each row exactly its index row and the property standing; a watcher on the properties table is told once, at the end of the fill', async () => {
      await lettersOf([1, 2, 3, 4, 5]);
      const stopped = heldIndex();
      stopped.internals.windowRows = 2;
      await stopped.propertyIndex.add({ kind: letter, property: 'pages', type: 'number' });
      const [property] = await systemDb.query(properties, {});
      const first = (await stopped.internals.fillWindow(property.id, undefined))!;
      await stopped.internals.fillBatch(property.id, first);
      // The server stops here: the rest of this fill never runs.
      expect(await systemDb.query(index, {})).toHaveLength(2);
      scene.told.length = 0;

      // A server starts: what `Db.init` runs for each declaring column.
      const started = new PropertyIndex(entries, 'fields', systemDb);
      await started.resume();
      await started.settled();

      expect(await states()).toEqual([[ada, letter, 'pages', 'standing']]);
      await expectEachRowItsIndexRow();
      expect(scene.told).toEqual([[property.id, 'standing']]);
    });
  });
});
