import { QueryBuilder } from '@proteinjs/db-query';
import type { Db } from '../Db';
import type { Column, Table } from '../Table';
import { moment } from '../opt/moment';
import { IndexedProperty, PropertyIndexRow, PropertyIndexSchema, PropertyIndexShape } from './PropertyIndexSchema';
import { PropertyIndexValues } from './PropertyIndexValues';

/** Of which kind a row is and whose: what the properties table is asked by, and what an index row copies. */
type RowKey = {
  kind: string;
  /**
   * For each column of the kind that is copied from the row, by the derived tables' property: the
   * stored value, and the value as a row of a derived table holds it.
   */
  owner: { prop: string; stored: unknown; field: unknown }[];
};

/**
 * The upkeep of a declaring table's index rows (`ColumnOptions.propertyIndex`): `Db` calls it by
 * name right after a row's own statement, at every insert, update and delete, inside one
 * transaction with that statement (`Db.withRowAndItsIndexRows`), through a SYSTEM Db riding the
 * write's driver and transaction. A row and its index rows are therefore stored together or not
 * at all.
 *
 * It has two routines and no third:
 *
 * - AGREE makes the index rows of some rows agree with the properties table: for each row's kind
 *   and owner it reads the properties that are indexed, makes the index rows the rows should hold
 *   and writes what differs from the ones they hold. Used at an insert, at an update that names
 *   the kind's column or a column that says whose the row is, and by a fill (`PropertyIndex`).
 * - FOLLOW keeps the index rows a row already holds in step with an update that names the JSON
 *   column or an included column. Each index row holds its property's name and type, so no read of
 *   the properties table is needed: a row with no index row has no indexed property, or a fill has
 *   not reached it yet and will read its committed value.
 *
 * An index row's columns that say whose it is are copied from the row's own columns of the same
 * stored names, never read from the session: a row the system writes for someone is that
 * someone's. A value that does not fit its property's type is written as no value; a save is never
 * refused for what a property holds.
 */
export class PropertyIndexMaintenance {
  private schema = new PropertyIndexSchema();
  private values = new PropertyIndexValues();

  /** Whether an insert of `rows` can have index rows at all: one of them says its kind and whose it is. */
  async concernsInsert(table: Table<any>, rows: any[]): Promise<boolean> {
    for (const shape of this.schema.shapesOf(table)) {
      for (const row of rows) {
        if (await this.keyOf(table, shape, row)) {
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
   * AGREE for rows read again by their ids, in the transaction of the caller: what an update that
   * changes a row's kind or owner needs, and what each batch of a fill runs. A row that is gone by
   * now is not in the read and gets no index row.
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
    const propertiesByKey = new Map<string, IndexedProperty[]>();
    for (const row of rows) {
      const key = await this.keyOf(table, shape, row);
      if (!key) {
        continue;
      }

      // One read of the properties table for each kind and owner among the rows.
      const sameKey = JSON.stringify([key.kind, ...key.owner.map((owner) => owner.stored)]);
      let properties = propertiesByKey.get(sameKey);
      if (!properties) {
        properties = await this.indexedProperties(shape, key, systemDb);
        propertiesByKey.set(sameKey, properties);
      }
      if (properties.length === 0) {
        continue;
      }

      const copies = await this.copiesOf(table, shape, row, shape.included);
      for (const property of properties) {
        wanted.push(this.indexRowOf(shape, row, key, property, copies));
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

    const named = shape.included.filter((included) => typeof payload[included.base] !== 'undefined');
    if (named.length > 0) {
      await systemDb.update(
        shape.indexTable,
        await this.copiesOf(table, shape, payload, named),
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
    if (names(shape.kind) || shape.scoping.some((copied) => names(copied.base))) {
      return 'agree';
    }

    if (names(shape.column) || shape.included.some((included) => names(included.base))) {
      return 'follow';
    }

    return undefined;
  }

  /** The properties indexed for a kind and an owner: the ones building or standing. One being removed is not named. */
  private async indexedProperties(
    shape: PropertyIndexShape,
    key: RowKey,
    systemDb: Db<any>
  ): Promise<IndexedProperty[]> {
    const qb = new QueryBuilder<IndexedProperty>(shape.propertiesTable.name)
      .condition({ field: 'kind', operator: '=', value: key.kind })
      .condition({ field: 'state', operator: 'IN', value: ['building', 'standing'] as any });
    for (const owner of key.owner) {
      qb.condition({ field: owner.prop as keyof IndexedProperty, operator: '=', value: owner.stored as any });
    }

    return await systemDb.query(shape.propertiesTable, qb);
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
  private indexRowOf(shape: PropertyIndexShape, row: any, key: RowKey, property: IndexedProperty, copies: any): any {
    const indexRow: any = {
      rowId: row.id,
      kind: key.kind,
      property: property.property,
      propertyType: property.propertyType,
      ...this.values.of(property.propertyType, this.propertyValue(row[shape.column], property.property)),
      ...copies,
    };
    for (const owner of key.owner) {
      indexRow[owner.prop] = owner.field;
    }

    return indexRow;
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
   * Of which kind a row is and whose, read from the row's own columns; undefined when the row says
   * no kind where the declaration names one, or leaves a copied column empty: such a row has no
   * index row.
   */
  private async keyOf(table: Table<any>, shape: PropertyIndexShape, row: any): Promise<RowKey | undefined> {
    const isEmpty = (stored: unknown) => stored === undefined || stored === null || stored === '';
    let kind = PropertyIndexSchema.NO_KIND;
    if (shape.kind !== undefined) {
      const stored = await this.stored(table, shape.kind, row[shape.kind]);
      if (isEmpty(stored)) {
        return undefined;
      }
      kind = String(stored);
    }

    const owner: RowKey['owner'] = [];
    for (const { derived, base } of shape.scoping) {
      const stored = await this.stored(table, base, row[base]);
      if (isEmpty(stored)) {
        return undefined;
      }
      owner.push({ prop: derived, stored, field: await this.field(shape.indexTable, derived, stored) });
    }

    return { kind, owner };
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
