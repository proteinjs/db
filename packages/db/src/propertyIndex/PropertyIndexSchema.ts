import { isInstanceOf } from '@proteinjs/util';
import { Column, Table, getColumnPropertyName, getTables } from '../Table';
import { Record, isRecordColumn, withRecordColumns } from '../Record';
import {
  BooleanColumn,
  DateColumn,
  DateTimeColumn,
  DecimalColumn,
  FloatColumn,
  IntegerColumn,
  StringColumn,
} from '../Columns';
import { moment } from '../opt/moment';
import { EncryptionDerivedTableRegistry } from '../encryption/EncryptionDerivedTableRegistry';
import { PropertyIndexDeclaration, PropertyIndexType } from './PropertyIndexDeclaration';

/**
 * One index row: one property of one row of the declaring table. Beside these columns it holds
 * the kind's own columns (`PropertyIndexDeclaration.columns`) and a copy of each included column.
 */
export interface PropertyIndexRow extends Record {
  /** The id of the row this is an index row of. */
  rowId: string;
  /** The row's kind, as a text; the empty text where the declaration names no kind. */
  kind: string;
  /** The property's name. */
  property: string;
  /** The property's type, which says which of the three value columns holds the value. */
  propertyType: PropertyIndexType;
  /** Whether the row has no value for the property. The three value columns then hold their fillers. */
  empty: boolean;
  textValue: string;
  numberValue: number;
  timeValue: moment.Moment;
}

/** Whether a property's index rows stand for every row, are still being written, or are being removed. */
export type IndexedPropertyState = 'building' | 'standing' | 'removing';

/**
 * One row of the properties table: a property that is indexed for the rows of one kind. Beside
 * these columns it holds the kind's own columns, which say whose rows.
 */
export interface IndexedProperty extends Record {
  kind: string;
  property: string;
  propertyType: PropertyIndexType;
  state: IndexedPropertyState;
}

/** What one declaring column asks for, worked out once: its two tables and what an index row copies from its row. */
export type PropertyIndexShape = {
  /** The declaring column, by its property name. */
  column: string;
  declaration: PropertyIndexDeclaration;
  indexTable: Table<PropertyIndexRow>;
  propertiesTable: Table<IndexedProperty>;
  /** The declaring table's column that says a row's kind, by its property name; absent when it names none. */
  kind?: string;
  /**
   * The kind's columns an index row copies from its row: the property of the two derived tables,
   * and the declaring table's property of the same stored name.
   */
  scoping: { derived: string; base: string }[];
  /** The included columns: the declaring table's property, and the property of its copy on the index table. */
  included: { base: string; copy: string }[];
};

/** A `ColumnOptions.propertyIndex` declaration the library refuses, at table load and at every use after. */
export class PropertyIndexDeclarationError extends Error {
  constructor(tableName: string, columnPropertyName: string, reason: string) {
    super(`(${tableName}) propertyIndex cannot be declared on '${columnPropertyName}': ${reason}`);
    this.name = 'PropertyIndexDeclarationError';
    // ES5 down-leveled `extends Error` loses the subclass prototype: restore it so `instanceof` holds.
    Object.setPrototypeOf(this, PropertyIndexDeclarationError.prototype);
  }
}

/**
 * The schema side of `ColumnOptions.propertyIndex`: the declaration is validated, and the two
 * tables it asks for are made from it and registered with the library's derived tables, so they
 * are found by name (`tableByName`) and created with the table that declares (`TableManager`).
 *
 * Both are made through the function the declaration hands (`PropertyIndexDeclaration.columns`),
 * so they are tables of that kind, and with no auth block: no caller reaches them, only the
 * library's own system code.
 *
 * `ensureSchema` is idempotent and runs wherever a declaring table is used: the schema sync, the
 * lookup of a table by name, and the write path.
 */
export class PropertyIndexSchema {
  /** The kind written on a derived table's row where the declaration names no kind. */
  static readonly NO_KIND = '';
  /** The width of an index row's text value: a property's text is folded and cut to it (`PropertyIndexValues`). */
  static readonly TEXT_WIDTH = 255;
  private static readonly SHAPES_MARKER = '__propertyIndexShapes';
  private static readonly ID_WIDTH = 36;
  private static readonly KIND_WIDTH_OF_A_NUMBER = 32;

  /** Validate a table's declarations, and make and register the tables they ask for (idempotent). */
  ensureSchema(table: Table<any>): void {
    this.shapesOf(table);
  }

  /** Whether a column of `table` declares a property index. An in-memory read of its column options. */
  declares(table: Table<any>): boolean {
    return this.declaringColumns(table).length > 0;
  }

  /** The property names of the columns of `table` that declare a property index. */
  declaringColumns(table: Table<any>): string[] {
    return Object.keys(table.columns).filter(
      (prop) => typeof ((table.columns as any)[prop] as Column<any, any>).options?.propertyIndex === 'object'
    );
  }

  /** What each declaring column of `table` asks for. Throws `PropertyIndexDeclarationError` for one that is refused. */
  shapesOf(table: Table<any>): PropertyIndexShape[] {
    const applied = (table as any)[PropertyIndexSchema.SHAPES_MARKER] as PropertyIndexShape[] | undefined;
    if (applied) {
      return applied;
    }

    const shapes = this.declaringColumns(table).map((prop) => this.shapeFor(table, prop));
    for (const shape of shapes) {
      EncryptionDerivedTableRegistry.register(shape.propertiesTable);
      EncryptionDerivedTableRegistry.register(shape.indexTable);
    }

    // Marked only after every declaration passed: a refusal above is thrown again at every later
    // use, and nothing of a refused table is registered.
    (table as any)[PropertyIndexSchema.SHAPES_MARKER] = shapes;
    return shapes;
  }

  /** What the declaring column `columnPropertyName` of `table` asks for. */
  shapeOf(table: Table<any>, columnPropertyName: string): PropertyIndexShape {
    const shape = this.shapesOf(table).find((candidate) => candidate.column === columnPropertyName);
    if (!shape) {
      throw new Error(`(${table.name}) '${columnPropertyName}' declares no propertyIndex`);
    }

    return shape;
  }

  /** The tables made for the declaring columns of `table`, in the order the schema sync makes them. */
  derivedTablesOf(table: Table<any>): Table<any>[] {
    const derived: Table<any>[] = [];
    for (const shape of this.shapesOf(table)) {
      derived.push(shape.propertiesTable, shape.indexTable);
    }

    return derived;
  }

  indexTableName(table: Table<any>, columnPropertyName: string): string {
    return `${table.name}_${this.storedName(table, columnPropertyName)}_index`;
  }

  propertiesTableName(table: Table<any>, columnPropertyName: string): string {
    return `${table.name}_${this.storedName(table, columnPropertyName)}_properties`;
  }

  private shapeFor(table: Table<any>, columnPropertyName: string): PropertyIndexShape {
    const refuse = (reason: string): never => {
      throw new PropertyIndexDeclarationError(table.name, columnPropertyName, reason);
    };
    const columns = table.columns as { [prop: string]: Column<any, any> };
    const declaration = columns[columnPropertyName].options!.propertyIndex as PropertyIndexDeclaration;
    const includedProps = (declaration.include ?? []).map((include) =>
      typeof include === 'string' ? include : include.column
    );

    if (declaration.kind !== undefined && !columns[declaration.kind]) {
      refuse(`the table declares no column '${declaration.kind}' to read a row's kind from`);
    }
    for (const prop of includedProps) {
      if (!columns[prop]) {
        refuse(`the table declares no column '${prop}' to include`);
      }
      if (prop === 'id') {
        refuse(`the row's id is on every index row already and is not included`);
      }
    }

    const encrypted = Object.keys(columns).filter((prop) => {
      const config = columns[prop].options?.encrypted;
      return !!config && typeof config === 'object';
    });
    if (encrypted.length > 0) {
      refuse(
        `the table holds an encrypted column (${encrypted.join(', ')}), and an update of encrypted columns is not followed by the index rows`
      );
    }

    const narrowing = Object.keys(columns).filter((prop) => typeof columns[prop].options?.addToQuery === 'function');
    if (!declaration.columns && narrowing.length > 0) {
      refuse(
        `the table narrows its reads for a caller (${narrowing.join(', ')}) and the declaration hands no 'columns', so a read by a property would walk every caller's index rows`
      );
    }

    const kindColumn = declaration.kind !== undefined ? columns[declaration.kind] : undefined;
    if (kindColumn && !isInstanceOf(kindColumn, StringColumn) && !isInstanceOf(kindColumn, IntegerColumn)) {
      refuse(`'${declaration.kind}' is of a class a row's kind cannot be read from (a text or a whole number can be)`);
    }

    const copies: { base: string; copy: string; column: Column<any, any> }[] = [];
    for (const prop of includedProps) {
      const copyName = `row_${columns[prop].name}`;
      const copy = this.copyOf(columns[prop], copyName);
      if (!copy) {
        refuse(
          `'${prop}' is of a class an index row cannot copy (a text, a whole number, a float, a decimal, a truth value or a time can be)`
        );
      }
      copies.push({ base: prop, copy: copyName, column: copy! });
    }

    const indexTableName = this.indexTableName(table, columnPropertyName);
    const propertiesTableName = this.propertiesTableName(table, columnPropertyName);
    const ownIndexColumns = this.ownIndexColumns(kindColumn, copies);
    const ownPropertiesColumns = this.ownPropertiesColumns(kindColumn);

    const kindsColumns = this.kindsColumns(declaration);
    const scoping: { derived: string; base: string }[] = [];
    for (const prop of Object.keys(kindsColumns)) {
      const column = kindsColumns[prop];
      const meets = (own: { [prop: string]: Column<any, any> }) =>
        Object.keys(own).some((ownProp) => ownProp === prop || own[ownProp].name === column.name);
      if (meets(ownIndexColumns) || meets(ownPropertiesColumns)) {
        refuse(
          `the kind's column '${prop}' ('${column.name}') meets a column the library gives its own tables; hand a function whose columns are named otherwise`
        );
      }

      const base = getColumnPropertyName(table, column.name);
      if (base) {
        scoping.push({ derived: prop, base });
        continue;
      }

      if (!column.options?.defaultValue || column.options.forceDefaultValue !== true) {
        refuse(
          `the kind's column '${prop}' ('${column.name}') has no column of the same stored name on the table to copy, and no default it forces for every writer`
        );
      }
    }

    const leading = [
      ...scoping.map((copied) => copied.base),
      ...(declaration.kind !== undefined ? [declaration.kind] : []),
    ];
    if (leading.length > 0 && !table.indexes.some((index) => this.leads(index.columns as string[], leading))) {
      refuse(
        `the table declares no index led by ${leading.join(', ')}, so the fill of a newly added property would read every row of the table`
      );
    }

    for (const sourceTable of getTables()) {
      if (sourceTable.name === indexTableName || sourceTable.name === propertiesTableName) {
        refuse(
          `'${sourceTable.name}', the name of a table the library makes for it, is already a declared table's name`
        );
      }
    }

    // A table of the kind: the function's columns around the library's own, or a plain record table.
    const make = (own: { [prop: string]: Column<any, any> }): any =>
      declaration.columns ? declaration.columns(own) : withRecordColumns<any>(own);
    const propertiesKey = ['kind', ...scoping.map((copied) => copied.derived), 'property'];
    return {
      column: columnPropertyName,
      declaration,
      indexTable: this.derivedTable<PropertyIndexRow>(indexTableName, make(ownIndexColumns), [
        { columns: ['rowId'], name: `${indexTableName}_row` },
      ]),
      propertiesTable: this.derivedTable<IndexedProperty>(propertiesTableName, make(ownPropertiesColumns), [
        { columns: propertiesKey as (keyof IndexedProperty)[], name: `${propertiesTableName}_unique`, unique: true },
      ]),
      kind: declaration.kind,
      scoping,
      included: copies.map(({ base, copy }) => ({ base, copy })),
    };
  }

  /** The index table's own columns: what the library gives it, before the kind's columns and the record's. */
  private ownIndexColumns(
    kindColumn: Column<any, any> | undefined,
    copies: { copy: string; column: Column<any, any> }[]
  ): { [prop: string]: Column<any, any> } {
    const own: { [prop: string]: Column<any, any> } = {
      rowId: new StringColumn('row_id', { nullable: false }, PropertyIndexSchema.ID_WIDTH),
      kind: new StringColumn('kind', { nullable: false }, this.kindWidth(kindColumn)),
      property: new StringColumn('property', { nullable: false }),
      propertyType: new StringColumn('property_type', { nullable: false }, 16),
      empty: new BooleanColumn('empty', { nullable: false }),
      textValue: new StringColumn('text_value', { nullable: false }, PropertyIndexSchema.TEXT_WIDTH),
      numberValue: new FloatColumn('number_value', { nullable: false }),
      timeValue: new DateTimeColumn('time_value', { nullable: false }),
    };
    for (const { copy, column } of copies) {
      own[copy] = column;
    }

    return own;
  }

  /** The properties table's own columns. */
  private ownPropertiesColumns(kindColumn: Column<any, any> | undefined): { [prop: string]: Column<any, any> } {
    return {
      kind: new StringColumn('kind', { nullable: false }, this.kindWidth(kindColumn)),
      property: new StringColumn('property', { nullable: false }),
      propertyType: new StringColumn('property_type', { nullable: false }, 16),
      state: new StringColumn('state', { nullable: false }, 16),
    };
  }

  /**
   * The columns the declaration's function adds of its own: what it answers for no columns, less
   * the record's. They are the kind's columns, which say whose a row is.
   */
  private kindsColumns(declaration: PropertyIndexDeclaration): { [prop: string]: Column<any, any> } {
    if (!declaration.columns) {
      return {};
    }

    const made = declaration.columns({}) as { [prop: string]: Column<any, any> };
    const kinds: { [prop: string]: Column<any, any> } = {};
    for (const prop of Object.keys(made)) {
      if (!isRecordColumn(prop)) {
        kinds[prop] = made[prop];
      }
    }

    return kinds;
  }

  private derivedTable<T extends Record>(
    tableName: string,
    tableColumns: Table<T>['columns'],
    tableIndexes: Table<T>['indexes']
  ): Table<T> {
    return new (class extends Table<T> {
      public name = tableName;
      public columns = tableColumns;
      public indexes = tableIndexes;
      // No auth block: default-deny for every caller. Only the library's own system code (the
      // keeper, `PropertyIndex`, a read by a property) sends these tables a statement.
    })();
  }

  /**
   * A plain column of `column`'s stored type under another name: what an index row holds a copy
   * in. Undefined for a class with no such column (a JSON document, bytes).
   */
  private copyOf(column: Column<any, any>, name: string): Column<any, any> | undefined {
    if (isInstanceOf(column, StringColumn)) {
      return new StringColumn(name, {}, (column as StringColumn).maxLength);
    }
    if (isInstanceOf(column, IntegerColumn)) {
      return new IntegerColumn(name, {}, (column as IntegerColumn).large);
    }
    if (isInstanceOf(column, FloatColumn)) {
      return new FloatColumn(name, {});
    }
    if (isInstanceOf(column, DecimalColumn)) {
      return new DecimalColumn(name, {}, (column as DecimalColumn).large);
    }
    if (isInstanceOf(column, BooleanColumn)) {
      return new BooleanColumn(name, {});
    }
    if (isInstanceOf(column, DateTimeColumn)) {
      return new DateTimeColumn(name, {});
    }
    if (isInstanceOf(column, DateColumn)) {
      return new DateColumn(name, {});
    }

    return undefined;
  }

  /** The width of the text a row's kind is written as: the kind's own column's, or a whole number's digits. */
  private kindWidth(kindColumn: Column<any, any> | undefined): number | 'MAX' {
    if (kindColumn && isInstanceOf(kindColumn, StringColumn)) {
      return (kindColumn as StringColumn).maxLength;
    }

    return PropertyIndexSchema.KIND_WIDTH_OF_A_NUMBER;
  }

  /** Whether an index's first columns are exactly `leading`, in any order among themselves. */
  private leads(indexColumns: string[], leading: string[]): boolean {
    if (indexColumns.length < leading.length) {
      return false;
    }

    const first = indexColumns.slice(0, leading.length);
    return leading.every((prop) => first.includes(prop));
  }

  private storedName(table: Table<any>, columnPropertyName: string): string {
    return ((table.columns as any)[columnPropertyName] as Column<any, any>).name;
  }
}
