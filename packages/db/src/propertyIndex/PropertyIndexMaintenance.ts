import { QueryBuilder } from '@proteinjs/db-query';
import type { Db } from '../Db';
import type { Column, Table } from '../Table';
import { moment } from '../opt/moment';
import { IndexedProperty, PropertyIndexRow, PropertyIndexSchema, PropertyIndexShape } from './PropertyIndexSchema';
import { PropertyIndexValues } from './PropertyIndexValues';

/**
 * The upkeep of a declaring table's index rows (`ColumnOptions.propertyIndex`): `Db` calls it by
 * name right after a row's own statement, at every insert, update and delete, inside one
 * transaction with that statement (`Db.withRowAndItsIndexRows`), through a SYSTEM Db riding the
 * write's driver and transaction. A row and its index rows are therefore stored together or not
 * at all.
 *
 * It has two routines and no third:
 *
 * - AGREE makes the index rows of some rows agree with the properties table: for each kind among
 *   the rows it reads the properties that are indexed, makes the index rows the rows should hold
 *   and writes what differs from the ones they hold. Used at an insert, at an update that names
 *   the kind's column, and by a fill (`PropertyIndex`).
 * - FOLLOW keeps the index rows a row already holds in step with an update that names the JSON
 *   column, an included column or a column that says whose the row is. Each index row holds its
 *   property's name and type, and a property is indexed for its kind as a whole, so no read of the
 *   properties table is needed: a row with no index row has no indexed property, or a fill has not
 *   reached it yet and will read its committed value.
 *
 * An index row's columns that say whose it is are the row's own values of the columns of the same
 * stored names, handed as the row holds them (a reference with its table), never read from the
 * session: a row one person writes inside what is another's is that other's. A value that does not
 * fit its property's type is written as no value; a save is never refused for what a property holds.
 *
 * Beside a row's index rows it keeps one more thing in step: when rows that are kinds are deleted,
 * the properties indexed for those kinds leave with them (`afterDeleteOfKinds`).
 */
export class PropertyIndexMaintenance {
  private schema = new PropertyIndexSchema();
  private values = new PropertyIndexValues();

  /** Whether an insert of `rows` can have index rows at all: one of them says its kind. */
  async concernsInsert(table: Table<any>, rows: any[]): Promise<boolean> {
    for (const shape of this.schema.shapesOf(table)) {
      for (const row of rows) {
        if ((await this.kindOf(table, shape, row)) !== undefined) {
          return true;
        }
      }
    }

    return false;
  }

  /** Whether an update's payload names a column the index rows of `table` are made from. */
  concernsUpdate(table: Table<any>, payload: any): boolean {
    return this.schema.shapesOf(table).some((shape) => this.routineFor(shape, payload) !== undefined);
  }

  /** The index rows of rows just inserted, as they were finally written. Nothing stands for them yet. */
  async afterInsert(table: Table<any>, rows: any[], systemDb: Db<any>): Promise<void> {
    for (const shape of this.schema.shapesOf(table)) {
      await this.agree(
        table,
        shape,
        rows,
        rows.map((row) => row.id),
        systemDb,
        true
      );
    }
  }

  /** The index rows of the rows an update wrote, by their ids, for the payload it wrote. */
  async afterUpdate(table: Table<any>, rowIds: string[], payload: any, systemDb: Db<any>): Promise<void> {
    if (rowIds.length === 0) {
      return;
    }

    for (const shape of this.schema.shapesOf(table)) {
      const routine = this.routineFor(shape, payload);
      if (routine === 'agree') {
        await this.agreeById(table, shape, rowIds, systemDb);
      } else if (routine === 'follow') {
        await this.follow(table, shape, rowIds, payload, systemDb);
      }
    }
  }

  /** The index rows of deleted rows go with them: one statement for each declaring column, by the row. */
  async afterDelete(table: Table<any>, rowIds: string[], systemDb: Db<any>): Promise<void> {
    if (rowIds.length === 0) {
      return;
    }

    for (const shape of this.schema.shapesOf(table)) {
      await systemDb.deleteDerivedRows(shape.indexTable, this.byRows(shape, rowIds));
    }
  }

  /**
   * The properties indexed for deleted kinds go with them. `declaring` is each declaring column
   * whose rows' kinds are rows of the table just deleted from
   * (`PropertyIndexSchema.declaringColumnsWhoseKindsAreRowsOf`), and `kindIds` the deleted rows.
   * One statement for each, on the properties table alone: the index rows of rows of a deleted
   * kind stay with their rows, and leave with them.
   */
  async afterDeleteOfKinds(
    declaring: { table: Table<any>; column: string }[],
    kindIds: string[],
    systemDb: Db<any>
  ): Promise<void> {
    if (kindIds.length === 0) {
      return;
    }

    for (const { table, column } of declaring) {
      const propertiesTable = this.schema.shapeOf(table, column).propertiesTable;
      await systemDb.deleteDerivedRows(
        propertiesTable,
        new QueryBuilder<IndexedProperty>(propertiesTable.name).condition({
          field: 'kind',
          operator: 'IN',
          value: kindIds as any,
        })
      );
    }
  }

  /**
   * AGREE for rows read again by their ids, in the transaction of the caller: what an update that
   * changes a row's kind needs, and what each batch of a fill runs. A row that is gone by now is
   * not in the read and gets no index row.
   */
  async agreeById(table: Table<any>, shape: PropertyIndexShape, rowIds: string[], systemDb: Db<any>): Promise<void> {
    const rows = await systemDb.query(
      table,
      new QueryBuilder<any>(table.name).condition({ field: 'id', operator: 'IN', value: rowIds })
    );
    await this.agree(table, shape, rows, rowIds, systemDb, false);
  }

  private async agree(
    table: Table<any>,
    shape: PropertyIndexShape,
    rows: any[],
    rowIds: string[],
    systemDb: Db<any>,
    nothingStands: boolean
  ): Promise<void> {
    const wanted: any[] = [];
    const propertiesByKind = new Map<string, IndexedProperty[]>();
    for (const row of rows) {
      const kind = await this.kindOf(table, shape, row);
      if (kind === undefined) {
        continue;
      }

      // One read of the properties table for each kind among the rows.
      let properties = propertiesByKind.get(kind);
      if (!properties) {
        properties = await this.indexedProperties(shape, kind, systemDb);
        propertiesByKind.set(kind, properties);
      }
      if (properties.length === 0) {
        continue;
      }

      const copies = {
        ...this.scopingOf(row, shape.scoping),
        ...(await this.copiesOf(table, shape, row, shape.included)),
      };
      for (const property of properties) {
        wanted.push(this.indexRowOf(shape, row, kind, property, copies));
      }
    }

    if (nothingStands) {
      if (wanted.length > 0) {
        await systemDb.insertMany(shape.indexTable, wanted);
      }
      return;
    }

    const standing = new Map<string, PropertyIndexRow>();
    const noLongerNamed: string[] = [];
    for (const indexRow of await this.standingOf(shape, rowIds, systemDb)) {
      const pair = this.pairOf(indexRow.rowId, indexRow.property);
      if (standing.has(pair)) {
        noLongerNamed.push(indexRow.id);
      } else {
        standing.set(pair, indexRow);
      }
    }

    const missing: any[] = [];
    for (const draft of wanted) {
      const pair = this.pairOf(draft.rowId, draft.property);
      const stands = standing.get(pair);
      if (!stands) {
        missing.push(draft);
        continue;
      }

      standing.delete(pair);
      const changed = this.changedFields(stands, draft);
      if (changed) {
        await systemDb.update(shape.indexTable, { id: stands.id, ...changed });
      }
    }

    standing.forEach((indexRow) => noLongerNamed.push(indexRow.id));
    if (noLongerNamed.length > 0) {
      await systemDb.deleteDerivedRows(
        shape.indexTable,
        new QueryBuilder<PropertyIndexRow>(shape.indexTable.name).condition({
          field: 'id',
          operator: 'IN',
          value: noLongerNamed,
        })
      );
    }
    if (missing.length > 0) {
      await systemDb.insertMany(shape.indexTable, missing);
    }
  }

  private async follow(
    table: Table<any>,
    shape: PropertyIndexShape,
    rowIds: string[],
    payload: any,
    systemDb: Db<any>
  ): Promise<void> {
    const standing = await this.standingOf(shape, rowIds, systemDb);
    if (standing.length === 0) {
      return;
    }

    // What the payload names of the columns an index row copies: rewritten on the rows' index rows, by the row.
    const scoping = shape.scoping.filter((copied) => typeof payload[copied.base] !== 'undefined');
    const named = shape.included.filter((included) => typeof payload[included.base] !== 'undefined');
    if (scoping.length > 0 || named.length > 0) {
      await systemDb.update(
        shape.indexTable,
        { ...this.scopingOf(payload, scoping), ...(await this.copiesOf(table, shape, payload, named)) },
        this.byRows(shape, rowIds)
      );
    }

    if (typeof payload[shape.column] === 'undefined') {
      return;
    }

    for (const indexRow of standing) {
      const value = this.values.of(indexRow.propertyType, this.propertyValue(payload[shape.column], indexRow.property));
      if (!this.values.same(value, indexRow)) {
        await systemDb.update(shape.indexTable, { id: indexRow.id, ...value });
      }
    }
  }

  /** Which routine an update's payload asks for, for one declaring column; undefined when it names nothing of it. */
  private routineFor(shape: PropertyIndexShape, payload: any): 'agree' | 'follow' | undefined {
    const names = (prop: string | undefined) => prop !== undefined && typeof payload[prop] !== 'undefined';
    // Only a row's kind says which properties it is indexed by, so only a payload that names it reads them again.
    if (names(shape.kind)) {
      return 'agree';
    }

    if (
      names(shape.column) ||
      shape.included.some((included) => names(included.base)) ||
      shape.scoping.some((copied) => names(copied.base))
    ) {
      return 'follow';
    }

    return undefined;
  }

  /** The properties indexed for a kind: the ones building or standing. One being removed is not named. */
  private async indexedProperties(
    shape: PropertyIndexShape,
    kind: string,
    systemDb: Db<any>
  ): Promise<IndexedProperty[]> {
    return await systemDb.query(
      shape.propertiesTable,
      new QueryBuilder<IndexedProperty>(shape.propertiesTable.name)
        .condition({ field: 'kind', operator: '=', value: kind })
        .condition({ field: 'state', operator: 'IN', value: ['building', 'standing'] as any })
    );
  }

  private async standingOf(
    shape: PropertyIndexShape,
    rowIds: string[],
    systemDb: Db<any>
  ): Promise<PropertyIndexRow[]> {
    return await systemDb.query(shape.indexTable, this.byRows(shape, rowIds));
  }

  private byRows(shape: PropertyIndexShape, rowIds: string[]): QueryBuilder<PropertyIndexRow> {
    return new QueryBuilder<PropertyIndexRow>(shape.indexTable.name).condition({
      field: 'rowId',
      operator: 'IN',
      value: rowIds as any,
    });
  }

  /** The index row a row should hold for one indexed property. */
  private indexRowOf(shape: PropertyIndexShape, row: any, kind: string, property: IndexedProperty, copies: any): any {
    return {
      rowId: row.id,
      kind,
      property: property.property,
      propertyType: property.propertyType,
      ...this.values.of(property.propertyType, this.propertyValue(row[shape.column], property.property)),
      ...copies,
    };
  }

  /** The fields of `draft` that differ from the index row that stands, or undefined when none does. */
  private changedFields(stands: any, draft: any): any | undefined {
    const changed: any = {};
    for (const prop of Object.keys(draft)) {
      if (!this.sameField(stands[prop], draft[prop])) {
        changed[prop] = draft[prop];
      }
    }

    return Object.keys(changed).length > 0 ? changed : undefined;
  }

  /** Whether two values of one field are the same stored value: a time by its instant, a reference by its id. */
  private sameField(a: unknown, b: unknown): boolean {
    const comparable = (value: unknown): unknown => {
      if (value === undefined || value === null) {
        return null;
      }
      if (moment.isMoment(value)) {
        return value.valueOf();
      }
      if (value instanceof Date) {
        return value.getTime();
      }
      if (typeof value === 'object' && '_id' in (value as object)) {
        return (value as { _id: unknown })._id;
      }

      return value;
    };
    return comparable(a) === comparable(b);
  }

  /**
   * Of which kind a row is, read from the row's own column and written as a text; undefined when
   * the row says no kind where the declaration names one: such a row has no index row.
   */
  private async kindOf(table: Table<any>, shape: PropertyIndexShape, row: any): Promise<string | undefined> {
    if (shape.kind === undefined) {
      return PropertyIndexSchema.NO_KIND;
    }

    const stored = await this.stored(table, shape.kind, row[shape.kind]);
    return stored === undefined || stored === null || stored === '' ? undefined : String(stored);
  }

  /**
   * What an index row holds in `scoping` columns, the ones that say whose it is: `source`'s own
   * values (a row's, or an update's payload's), as it holds them. The column on the index table is
   * made by the same function as the row's own, so a reference is handed with its table, as a
   * column that keeps the table's name beside it asks.
   */
  private scopingOf(source: any, scoping: PropertyIndexShape['scoping']): any {
    const copies: any = {};
    for (const { derived, base } of scoping) {
      copies[derived] = source[base] ?? null;
    }

    return copies;
  }

  /** The copies an index row holds of `included` columns, read from `source` (a row, or an update's payload). */
  private async copiesOf(
    table: Table<any>,
    shape: PropertyIndexShape,
    source: any,
    included: PropertyIndexShape['included']
  ): Promise<any> {
    const copies: any = {};
    for (const { base, copy } of included) {
      const stored = await this.stored(table, base, source[base]);
      copies[copy] = stored === undefined || stored === null ? null : await this.field(shape.indexTable, copy, stored);
    }

    return copies;
  }

  /** A property's value in a row's JSON; undefined where the JSON is no object or does not hold it. */
  private propertyValue(json: unknown, property: string): unknown {
    if (json === null || typeof json !== 'object' || Array.isArray(json)) {
      return undefined;
    }

    return Object.prototype.hasOwnProperty.call(json, property)
      ? (json as { [name: string]: unknown })[property]
      : undefined;
  }

  /** A field's value as its column stores it. */
  private async stored(table: Table<any>, columnPropertyName: string, fieldValue: unknown): Promise<unknown> {
    const column = (table.columns as any)[columnPropertyName] as Column<any, any>;
    return column.serialize ? await column.serialize(fieldValue) : fieldValue;
  }

  /** A stored value as a row of `table` holds it in the field of `columnPropertyName`. */
  private async field(table: Table<any>, columnPropertyName: string, stored: unknown): Promise<unknown> {
    const column = (table.columns as any)[columnPropertyName] as Column<any, any>;
    return column.deserialize ? await column.deserialize(stored, {}) : stored;
  }

  private pairOf(rowId: string, property: string): string {
    return JSON.stringify([rowId, property]);
  }
}
