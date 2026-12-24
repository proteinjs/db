import { SourceRepository } from '@proteinjs/reflection';
import { Table } from '../src/Table';
import { EncryptionDerivedTableRegistry } from '../src/encryption/EncryptionDerivedTableRegistry';
import { withRecordColumns, Record } from '../src/Record';
import { BinaryColumn, BooleanColumn, ObjectColumn, ReferenceColumn, StringColumn, UuidColumn } from '../src/Columns';
import { EncryptedColumns } from '../src/encryption/EncryptedColumns';
import { EncryptedColumnConfigError } from '../src/encryption/DbEncryptionConfig';
import { PropertyIndexDeclaration } from '../src/propertyIndex/PropertyIndexDeclaration';
import { PropertyIndexDeclarationError, PropertyIndexSchema } from '../src/propertyIndex/PropertyIndexSchema';

interface Note extends Record {
  title?: string;
  body?: string;
  label?: string;
  attachments?: string;
  plain?: string;
}

const noteTable = (columns: any): Table<Note> =>
  new (class extends Table<Note> {
    name = `enc_schema_test_${schemaTestTableCounter++}`;
    columns = columns;
  })();

let schemaTestTableCounter = 0;

/**
 * The schema side of `ColumnOptions.encrypted`: declaration validation (invalid states
 * rejected loudly), derived companion columns / token table, ciphertext widening, and the
 * mandatory-declaration gate.
 */
describe('EncryptedColumns schema derivation', () => {
  const encryptedColumns = new EncryptedColumns();

  test('derives companions automatically: MAX widening, equality fingerprint column + index, sort prefix column, token table', () => {
    const table = noteTable(
      withRecordColumns<any>({
        title: new StringColumn('title', { encrypted: { searchable: 'contains' } }),
        label: new StringColumn('label', { encrypted: { searchable: 'equality', sortKey: { revealPrefix: 3 } } }),
        body: new ObjectColumn('body', { encrypted: {} }),
        plain: new StringColumn('plain', { encrypted: false }),
      })
    );
    encryptedColumns.ensureSchema(table);

    // ciphertext outgrows declared widths
    expect((table.columns.title as StringColumn).maxLength).toBe('MAX');
    expect((table.columns.label as StringColumn).maxLength).toBe('MAX');
    // plaintext column untouched
    expect((table.columns.plain as StringColumn).maxLength).toBe(255);

    // equality fingerprint companion, indexed
    const eqCompanion = (table.columns as any)[encryptedColumns.eqCompanionProp(table, 'label')];
    expect(eqCompanion).toBeTruthy();
    expect(eqCompanion.name).toBe('label_enc_eq');
    expect(table.indexes.some((index) => index.name === `${table.name}_label_enc_eq_idx`)).toBe(true);

    // sort prefix companion bounded to the declared reveal
    const sortCompanion = (table.columns as any)[encryptedColumns.sortCompanionProp(table, 'label')];
    expect(sortCompanion.name).toBe('label_enc_srt');
    expect(sortCompanion.maxLength).toBe(3);

    // token table registered in the derived registry (tableByName's fallback — the
    // full tableByName resolution is covered by the driver integration tests, which run
    // with a real reflection graph)
    const tokenTable = encryptedColumns.tokenTableFor(table)!;
    expect(tokenTable.name).toBe(`${table.name}_enc_tok`);
    expect(EncryptionDerivedTableRegistry.get(tokenTable.name)).toBe(tokenTable);

    // idempotent: a second pass adds nothing
    const columnCount = Object.keys(table.columns).length;
    const indexCount = table.indexes.length;
    encryptedColumns.ensureSchema(table);
    expect(Object.keys(table.columns).length).toBe(columnCount);
    expect(table.indexes.length).toBe(indexCount);
  });

  test('a unique declaration moves onto the equality fingerprint (per-owner value uniqueness)', () => {
    const table = noteTable(
      withRecordColumns<any>({
        label: new StringColumn('label', {
          unique: { unique: true },
          encrypted: { searchable: 'equality' },
        }),
      })
    );
    encryptedColumns.ensureSchema(table);
    expect((table.columns.label as StringColumn).options?.unique).toBeUndefined();
    const eqCompanion = (table.columns as any)[encryptedColumns.eqCompanionProp(table, 'label')];
    expect(eqCompanion.options.unique.unique).toBe(true);
  });

  test('rejects: unique without equality declaration (a unique index on ciphertext cannot bite)', () => {
    const table = noteTable(
      withRecordColumns<any>({
        label: new StringColumn('label', { unique: { unique: true }, encrypted: {} }),
      })
    );
    expect(() => encryptedColumns.ensureSchema(table)).toThrow(EncryptedColumnConfigError);
    expect(() => encryptedColumns.ensureSchema(table)).toThrow(/searchable: 'equality'/);
  });

  test('rejects: encrypted on reference/id columns (metadata by construction)', () => {
    const table = noteTable(
      withRecordColumns<any>({
        attachments: new ReferenceColumn('attachment', 'other_table', false, { encrypted: {} } as any),
      })
    );
    expect(() => encryptedColumns.ensureSchema(table)).toThrow(EncryptedColumnConfigError);
  });

  test('rejects: searchable/sortKey on serialized-object columns (derivatives cover text, not serialization)', () => {
    const table = noteTable(
      withRecordColumns<any>({
        body: new ObjectColumn('body', { encrypted: { searchable: 'contains' } }),
      })
    );
    expect(() => encryptedColumns.ensureSchema(table)).toThrow(EncryptedColumnConfigError);
  });

  test('rejects: malformed nested config values', () => {
    const badSearchable = noteTable(
      withRecordColumns<any>({
        title: new StringColumn('title', { encrypted: { searchable: 'fuzzy' } as any }),
      })
    );
    expect(() => encryptedColumns.ensureSchema(badSearchable)).toThrow(EncryptedColumnConfigError);

    const badReveal = noteTable(
      withRecordColumns<any>({
        title: new StringColumn('title', { encrypted: { sortKey: { revealPrefix: 0 } } }),
      })
    );
    expect(() => encryptedColumns.ensureSchema(badReveal)).toThrow(EncryptedColumnConfigError);
  });

  test('a rejected declaration stays rejected on every use (no half-applied schema)', () => {
    const table = noteTable(
      withRecordColumns<any>({
        title: new StringColumn('title', { encrypted: { searchable: 'fuzzy' } as any }),
      })
    );
    expect(() => encryptedColumns.ensureSchema(table)).toThrow(EncryptedColumnConfigError);
    expect(() => encryptedColumns.ensureSchema(table)).toThrow(EncryptedColumnConfigError);
  });
});

describe('EncryptedColumns mandatory declarations (the sweep-wave gate)', () => {
  const encryptedColumns = new EncryptedColumns();

  test('a text column without an encrypted declaration fails validation, naming the column', () => {
    const table = noteTable(
      withRecordColumns<any>({
        title: new StringColumn('title'),
        plain: new StringColumn('plain', { encrypted: false }),
      })
    );
    encryptedColumns.ensureSchema(table);
    expect(() => encryptedColumns.validateDeclarations(table)).toThrow(EncryptedColumnConfigError);
    expect(() => encryptedColumns.validateDeclarations(table)).toThrow(/title/);
  });

  test('declared columns (false or config), id/reference columns, and derived companions pass', () => {
    const table = noteTable(
      withRecordColumns<any>({
        title: new StringColumn('title', { encrypted: { searchable: 'equality' } }),
        plain: new StringColumn('plain', { encrypted: false }),
        attachments: new ReferenceColumn('attachment', 'other_table', false),
        label: new UuidColumn('label'),
      })
    );
    encryptedColumns.ensureSchema(table);
    expect(() => encryptedColumns.validateDeclarations(table)).not.toThrow();
  });
});

/**
 * The schema side of `ColumnOptions.propertyIndex`: what the pass makes from a declaration, that
 * the library's derived tables answer for it, and what is refused at table load.
 */
describe('a declared property index at the schema pass', () => {
  /** A stand-in for a kind's function: one column that says whose a row is, with a read rule, around the columns handed. */
  const withOwnerColumns = (columns: any) =>
    Object.assign(
      { owner: new StringColumn('owner', { defaultValue: async () => 'nobody', addToQuery: async () => {} }, 36) },
      withRecordColumns<any>(columns)
    );

  /** A table of that kind whose `body` declares `declaration`, with an index led by its label, the kind of its rows. */
  const declaring = (declaration: PropertyIndexDeclaration, more: Partial<Table<any>> = {}, columns: any = {}) =>
    Object.assign(
      noteTable(
        withOwnerColumns({
          label: new StringColumn('label'),
          title: new StringColumn('title'),
          body: new ObjectColumn('body', { propertyIndex: declaration }),
          ...columns,
        })
      ),
      { indexes: [{ columns: ['label'] }] },
      more
    ) as Table<any>;

  /** The tables one start declares in source: `tables` and nothing else. */
  const withDeclaredTables = <T>(tables: Table<any>[], act: () => T): T => {
    const objects = jest
      .spyOn(SourceRepository.get(), 'objects')
      .mockImplementation(((type: string) => (type === '@proteinjs/db/Table' ? tables : [])) as any);
    try {
      return act();
    } finally {
      objects.mockRestore();
    }
  };

  test('its index table is made through the handed function, and its properties table is a plain table keyed by the kind and the property; both are found by name, and a second pass adds nothing', () => {
    const table = declaring({ kind: 'label', columns: withOwnerColumns, include: ['title'] });
    const schema = new PropertyIndexSchema();
    const shape = withDeclaredTables([table], () => schema.shapeOf(table, 'body'));

    // the index table is a table of the kind: it carries the kind's own column, with that column's read rule
    expect(typeof (shape.indexTable.columns as any).owner?.options?.addToQuery).toBe('function');
    // a property is indexed for its kind as a whole: the properties table says nothing of whose a row is
    expect((shape.propertiesTable.columns as any).owner).toBeUndefined();
    expect(shape.propertiesTable.indexes.map((index) => [index.columns, index.unique])).toEqual([
      [['kind', 'property'], true],
    ]);
    for (const derived of [shape.indexTable, shape.propertiesTable]) {
      // no auth block: default-deny for every caller
      expect(derived.auth).toBeUndefined();
      expect(EncryptionDerivedTableRegistry.get(derived.name)).toBe(derived);
    }
    // an index row's owner is copied from the row's own column of the same stored name
    expect(shape.scoping).toEqual([{ derived: 'owner', base: 'owner' }]);
    // an included column has its copy on the index table, and only there
    expect(shape.included).toHaveLength(1);
    expect((shape.indexTable.columns as any)[shape.included[0].copy]).toBeTruthy();
    expect((shape.propertiesTable.columns as any)[shape.included[0].copy]).toBeUndefined();

    schema.ensureSchema(table);
    expect(schema.shapeOf(table, 'body')).toBe(shape);
  });

  test('with no function handed, both are plain record tables and nothing is copied', () => {
    const table = noteTable(withRecordColumns<any>({ body: new ObjectColumn('body', { propertyIndex: {} }) }));
    const shape = withDeclaredTables([table], () => new PropertyIndexSchema().shapeOf(table, 'body'));

    expect(shape.scoping).toEqual([]);
    expect(shape.included).toEqual([]);
    for (const derived of [shape.indexTable, shape.propertiesTable]) {
      expect((derived.columns as any).id).toBeTruthy();
      expect((derived.columns as any).owner).toBeUndefined();
    }
  });

  test('a column of the kind that the kind forces for every writer is left to that default, also where the table holds one of its stored name: an index row does not copy it', () => {
    const withRealmColumns = (columns: any) =>
      Object.assign(
        {
          realm: new StringColumn('realm', { defaultValue: async () => 'the one realm', forceDefaultValue: true }, 36),
        },
        withOwnerColumns(columns)
      );
    const table = Object.assign(
      noteTable(
        withRealmColumns({
          label: new StringColumn('label'),
          body: new ObjectColumn('body', { propertyIndex: { kind: 'label', columns: withRealmColumns } }),
        })
      ),
      { indexes: [{ columns: ['label'] }] }
    ) as Table<any>;
    const shape = withDeclaredTables([table], () => new PropertyIndexSchema().shapeOf(table, 'body'));

    expect((shape.indexTable.columns as any).realm.options.forceDefaultValue).toBe(true);
    expect(shape.scoping).toEqual([{ derived: 'owner', base: 'owner' }]);
  });

  test('the index table declares its read indexes, led by the column an index row copies: both stored directions where that column is a plain value, and one, largest first, where it is a reference; and its index by the row, the row’s id and then the property', () => {
    /** The read indexes of a shape, by name: loosely typed, so that the case reads what is declared and nothing else. */
    const readIndexesOf = (declaringTable: Table<any>) => {
      const shape: any = withDeclaredTables([declaringTable], () =>
        new PropertyIndexSchema().shapeOf(declaringTable, 'body')
      );
      const declared = (name: string | undefined) =>
        (shape.indexTable.indexes as any[]).filter((index) => index.name === name)[0];
      return { shape, down: declared(shape.readIndexes?.down), up: declared(shape.readIndexes?.up) };
    };

    const owned = declaring({ kind: 'label', columns: withOwnerColumns, include: [{ column: 'title', desc: true }] });
    const ofAPlainLead = readIndexesOf(owned);
    const titleCopy = ofAPlainLead.shape.included[0].copy;
    expect(ofAPlainLead.shape.readIndexes).toEqual({
      down: `${owned.name}_body_index_down`,
      up: `${owned.name}_body_index_up`,
    });
    expect(ofAPlainLead.down.columns[0]).toBe('owner');
    expect(ofAPlainLead.down.columns.slice(-2)).toEqual([titleCopy, 'rowId']);
    expect(ofAPlainLead.up.columns).toEqual(ofAPlainLead.down.columns);
    expect(ofAPlainLead.down.desc).toEqual(['textValue', 'numberValue', 'timeValue', titleCopy]);
    expect(ofAPlainLead.up.desc).toEqual([titleCopy]);

    // A kind whose rows belong to a record: the column an index row copies is a reference.
    const withFiledColumns = (columns: any) =>
      Object.assign({ file: new ReferenceColumn('file', 'schema_test_file', false) }, withRecordColumns<any>(columns));
    const filed = Object.assign(
      noteTable(
        withFiledColumns({
          label: new StringColumn('label'),
          body: new ObjectColumn('body', { propertyIndex: { kind: 'label', columns: withFiledColumns } }),
        })
      ),
      { indexes: [{ columns: ['label'] }] }
    ) as Table<any>;
    const ofAReference = readIndexesOf(filed);
    expect(ofAReference.shape.readIndexes).toEqual({ down: `${filed.name}_body_index_down` });
    expect(ofAReference.down.columns[0]).toBe('file');
    expect((ofAReference.shape.indexTable.indexes as any[]).map((index) => index.name)).toEqual([
      `${filed.name}_body_index_row`,
      `${filed.name}_body_index_down`,
    ]);

    // The index by the row finds the one index row of a property of a row, and holds no value: a save that
    // changes a value writes nothing in it.
    for (const { shape } of [ofAPlainLead, ofAReference]) {
      const byTheRow = (shape.indexTable.indexes as any[]).filter((index) => index.name === shape.rowIndex)[0];
      expect(byTheRow.columns).toEqual(['rowId', 'property']);
    }
  });

  test.each<[string, () => Table<any>, RegExp]>([
    [
      'a kind that is no column of the table',
      () => declaring({ kind: 'genre', columns: withOwnerColumns }),
      /declares no column 'genre'/,
    ],
    [
      'an included name that is no column of the table',
      () => declaring({ kind: 'label', columns: withOwnerColumns, include: ['shelf'] }),
      /declares no column 'shelf'/,
    ],
    [
      'the id of the row among the included columns',
      () => declaring({ kind: 'label', columns: withOwnerColumns, include: ['id'] }),
      /is on every index row already/,
    ],
    [
      'an included column that the handed function already gives the index table',
      () => declaring({ kind: 'label', columns: withOwnerColumns, include: ['owner'] }),
      /'owner' is a column the handed 'columns' already give the index table/,
    ],
    [
      'an encrypted column on the table',
      () =>
        declaring(
          { kind: 'label', columns: withOwnerColumns },
          {},
          { title: new StringColumn('title', { encrypted: {} }) }
        ),
      /holds an encrypted column \(title\)/,
    ],
    [
      'a table that narrows its reads for a caller and hands no function for its kind',
      () => declaring({ kind: 'label' }),
      /hands no 'columns'/,
    ],
    [
      'a column of the kind with nothing to copy and no default forced for every writer',
      () =>
        declaring({
          kind: 'label',
          columns: (own: any) => Object.assign({ tenant: new StringColumn('tenant') }, withRecordColumns<any>(own)),
        }),
      /'tenant' \('tenant'\) has no column of the same stored name/,
    ],
    [
      'a column of the kind that meets one the library gives its own tables',
      () =>
        declaring({
          kind: 'label',
          columns: (own: any) => Object.assign({ empty: new StringColumn('empty') }, withRecordColumns<any>(own)),
        }),
      /'empty' \('empty'\) meets a column/,
    ],
    [
      'no index led by the kind alone: a fill walks the rows of one kind, whoever they belong to',
      () => declaring({ kind: 'label', columns: withOwnerColumns }, { indexes: [{ columns: ['owner', 'label'] }] }),
      /declares no index led by label,/,
    ],
    [
      'an included column an index row cannot copy',
      () =>
        declaring(
          { kind: 'label', columns: withOwnerColumns, include: ['attachments'] },
          {},
          { attachments: new BinaryColumn('attachments') }
        ),
      /'attachments' is of a class an index row cannot copy/,
    ],
    [
      'a kind read from a column that is neither a text nor a whole number',
      () => declaring({ kind: 'flagged', columns: withOwnerColumns }, {}, { flagged: new BooleanColumn('flagged') }),
      /'flagged' is of a class a row's kind cannot be read from/,
    ],
  ])('refused at table load, and at every use after: %s', (_name, table, reason) => {
    const refused = table();
    const schema = new PropertyIndexSchema();

    expect(() => schema.ensureSchema(refused)).toThrow(PropertyIndexDeclarationError);
    expect(() => schema.ensureSchema(refused)).toThrow(reason);
    expect(() => schema.ensureSchema(refused)).toThrow(`(${refused.name}) propertyIndex cannot be declared on 'body'`);
    expect(EncryptionDerivedTableRegistry.get(`${refused.name}_body_index`)).toBeUndefined();
  });

  test('refused at table load: a declared table whose name is the name of a table the library makes', () => {
    const table = declaring({ kind: 'label', columns: withOwnerColumns });
    const namedAsTheIndexTable = Object.assign(
      noteTable(withRecordColumns<any>({ title: new StringColumn('title') })),
      {
        name: `${table.name}_body_index`,
      }
    );

    withDeclaredTables([table, namedAsTheIndexTable], () => {
      expect(() => new PropertyIndexSchema().ensureSchema(table)).toThrow(/is already a declared table's name/);
    });
  });
});
