import { Logger } from '@proteinjs/logger';
import { QueryBuilder } from '@proteinjs/db-query';
import { isInstanceOf } from '@proteinjs/util';
import { Db, getDbAsSystem } from '../Db';
import { Column, Table, getTables } from '../Table';
import { IntegerColumn } from '../Columns';
import { PropertyIndexType } from './PropertyIndexDeclaration';
import { IndexedProperty, PropertyIndexRow, PropertyIndexSchema, PropertyIndexShape } from './PropertyIndexSchema';
import { PropertyIndexMaintenance } from './PropertyIndexMaintenance';

/** A property of a kind's rows, as `PropertyIndex.add` and `remove` are told it. */
export type PropertyIndexProperty = {
  /** The kind whose rows hold the property, as the kind's column stores it. Left out where the declaration names no kind. */
  kind?: string;
  /** The property's name inside the JSON. */
  property: string;
};

/**
 * Which properties of a declaring column (`ColumnOptions.propertyIndex`) have index rows.
 *
 * A property is indexed for its kind AS A WHOLE: for every row of that kind, whoever it belongs
 * to. This class asks nobody who may say so. The properties table has no auth block, so only
 * server code reaches `add` and `remove`, and the service that calls them says who may.
 *
 * - `add` says a property of a kind's rows is one that reads will ask by. Its index rows are then
 *   kept with every write (`PropertyIndexMaintenance`), and a FILL writes them for the rows that
 *   already stand. Until the fill has ended the property is `building`; after it, `standing`.
 * - `remove` says no read asks by it any more: its index rows are removed, then the property.
 *
 * Each writes one row of the properties table in the caller's transaction and starts its work
 * after that transaction's commit, without waiting for it. Both works WALK the rows of the kind,
 * a window at a time, through the declaring table's index led by the kind's column. Each batch is
 * one transaction that first reads the property's row, so an `add` during a removal (or a
 * `remove` during a fill) stops the work it overtakes at its next batch. Neither keeps a saved
 * place: a fill writes only what differs and a removal removes only what stands, so each is safe
 * to run again from the first row, and `resume` (run at a server's start, `Db.init`) starts again
 * whatever a stopped server left unfinished.
 *
 * A property also leaves, with no walk, when the row that is its kind is deleted (`Db.delete`,
 * where the kind's column is a reference): the index rows it had stay with their rows.
 *
 * The two tables have no auth block, so this class writes through a SYSTEM Db. `propertiesTable()`
 * is what a table watcher that wants to hear a fill's end declares itself on: the end is one
 * `Db.update` of the property's row, to `standing`.
 */
export class PropertyIndex {
  private static readonly TYPES: PropertyIndexType[] = ['text', 'number', 'time'];
  private static readonly WINDOW_ROWS = 200;
  private logger = new Logger({ name: this.constructor.name });
  private maintenance = new PropertyIndexMaintenance();
  private shape: PropertyIndexShape;
  /** The rows of one batch of a fill and of a removal. */
  private windowRows = PropertyIndex.WINDOW_ROWS;
  /** The fills and removals this instance started and that have not ended. */
  private started: Promise<void>[] = [];

  /**
   * @param table the table that declares
   * @param columnPropertyName its declaring column
   * @param db the Db to write through, a SYSTEM Db; `getDbAsSystem()` when left out
   */
  constructor(
    private table: Table<any>,
    private columnPropertyName: string,
    private db: Db<any> = getDbAsSystem()
  ) {
    if (!db.isSystem()) {
      throw new Error(
        `(${table.name}) PropertyIndex writes tables no caller reaches: it is handed a system Db, or none`
      );
    }

    this.shape = new PropertyIndexSchema().shapeOf(table, columnPropertyName);
  }

  /** Start again every unfinished fill and removal of every declaring column of every declared table. */
  static async resumeAll(db: Db<any> = getDbAsSystem()): Promise<void> {
    const schema = new PropertyIndexSchema();
    for (const table of getTables()) {
      for (const columnPropertyName of schema.declaringColumns(table)) {
        await new PropertyIndex(table, columnPropertyName, db).resume();
      }
    }
  }

  /** The properties table of this column: one row for each indexed property of a kind's rows, with its state. */
  propertiesTable(): Table<IndexedProperty> {
    return this.shape.propertiesTable;
  }

  /** The index table of this column: one row for each indexed property of each row. */
  indexTable(): Table<PropertyIndexRow> {
    return this.shape.indexTable;
  }

  /**
   * Index a property of a kind's rows. The same property added again is nothing new; added with
   * another type it is refused by name. A property that is being removed is made `building` again.
   */
  async add(property: PropertyIndexProperty & { type: PropertyIndexType }): Promise<void> {
    if (!PropertyIndex.TYPES.includes(property.type)) {
      throw new Error(
        `${this.named(property)} cannot be added as '${property.type}': a property is a text, a number or a time`
      );
    }

    const kind = this.kindOf(property);
    const standing = await this.find(kind, property.property);
    if (!standing) {
      const added = await this.db.insert(this.shape.propertiesTable as Table<any>, {
        kind,
        property: property.property,
        propertyType: property.type,
        state: 'building',
      });
      await this.afterCommit(() => this.startFill(added as IndexedProperty));
      return;
    }

    if (standing.state !== 'removing') {
      if (standing.propertyType !== property.type) {
        throw new Error(
          `${this.named(property)} is indexed as '${standing.propertyType}' and cannot be added as '${property.type}'`
        );
      }
      return;
    }

    await this.db.update(this.shape.propertiesTable, {
      id: standing.id,
      propertyType: property.type,
      state: 'building',
    });
    await this.afterCommit(() => this.startFill({ ...standing, propertyType: property.type, state: 'building' }));
  }

  /** Stop indexing a property of a kind's rows. A property nobody added is nothing. */
  async remove(property: PropertyIndexProperty): Promise<void> {
    const standing = await this.find(this.kindOf(property), property.property);
    if (!standing) {
      return;
    }

    if (standing.state !== 'removing') {
      await this.db.update(this.shape.propertiesTable, { id: standing.id, state: 'removing' });
    }
    await this.afterCommit(() => this.startRemoval({ ...standing, state: 'removing' }));
  }

  /**
   * Start again, from the first row, every fill the properties table still says is building and
   * every removal it still says is removing. Returns once they are started.
   */
  async resume(): Promise<void> {
    const unfinished = await this.db.query(
      this.shape.propertiesTable,
      new QueryBuilder<IndexedProperty>(this.shape.propertiesTable.name).condition({
        field: 'state',
        operator: 'IN',
        value: ['building', 'removing'] as any,
      })
    );
    for (const property of unfinished) {
      if (property.state === 'building') {
        this.startFill(property);
      } else {
        this.startRemoval(property);
      }
    }
  }

  /** Resolves when every fill and removal this instance started has ended: for a caller that has to wait for one. */
  async settled(): Promise<void> {
    while (this.started.length > 0) {
      await Promise.all(this.started.splice(0));
    }
  }

  private startFill(property: IndexedProperty): void {
    this.start(() => this.fill(property.id), `A property's index rows were not written`, property);
  }

  private startRemoval(property: IndexedProperty): void {
    this.start(() => this.removal(property.id), `A property's index rows were not removed`, property);
  }

  /**
   * Starts a fill or a removal and does not wait for it. A failure is one error line that names
   * the table, the column, the kind and the property; the work is started again by `resume`.
   */
  private start(work: () => Promise<void>, failure: string, property: IndexedProperty): void {
    this.started.push(
      work().catch((error) => {
        this.logger.error({
          message: failure,
          obj: {
            table: this.table.name,
            column: this.columnPropertyName,
            kind: property.kind,
            property: property.property,
          },
          error,
        });
      })
    );
  }

  /** The fill of one property: every row of its kind, a window at a time, then the property stands. */
  private async fill(propertyId: string): Promise<void> {
    let after: string | undefined;
    for (;;) {
      const rowIds = await this.window(propertyId, 'building', after);
      if (!rowIds) {
        return;
      }
      if (rowIds.length === 0) {
        break;
      }

      if (!(await this.fillBatch(propertyId, rowIds))) {
        return;
      }
      after = rowIds[rowIds.length - 1];
    }

    await this.db.runTransaction(async () => {
      const property = await this.byId(propertyId);
      if (property?.state === 'building') {
        // One `Db.update` of the property's own row: a table watcher declared on the properties table hears it.
        await this.db.update(this.shape.propertiesTable, { id: propertyId, state: 'standing' });
      }
    });
  }

  /**
   * One window of a walk of the property's kind: the ids of the next rows of that kind after
   * `after`, by id, whoever they belong to; undefined when the property no longer says `state`
   * (the work that walks was overtaken, or the property is gone).
   *
   * It names the table's own index of the kind alone where the table declares one
   * (`PropertyIndexShape.kindIndex`): that index holds a kind's rows in the order of their id, so
   * a window is read in order from its place whatever the database guesses of the table.
   */
  private async window(
    propertyId: string,
    state: 'building' | 'removing',
    after: string | undefined
  ): Promise<string[] | undefined> {
    const property = await this.byId(propertyId);
    if (property?.state !== state) {
      return undefined;
    }

    const qb = new QueryBuilder<any>(this.table.name);
    if (this.shape.kind !== undefined) {
      qb.condition({ field: this.shape.kind, operator: '=', value: this.kindAsItsColumnHoldsIt(property.kind) });
    }
    if (after !== undefined) {
      qb.condition({ field: 'id', operator: '>', value: after });
    }
    if (this.shape.kindIndex !== undefined) {
      qb.forceIndex(this.shape.kindIndex);
    }
    qb.select({ fields: ['id'] })
      .sort([{ field: 'id' }])
      .paginate({ start: 0, end: this.windowRows });
    return (await this.db.query(this.table, qb)).map((row: { id: string }) => row.id);
  }

  /**
   * One batch of a fill, in one transaction: the property's row is read first, and the rows are
   * read again by their ids, so a row deleted since its window was read gets no index row. False
   * when the property no longer says it is building.
   */
  private async fillBatch(propertyId: string, rowIds: string[]): Promise<boolean> {
    return await this.db.runTransaction(async () => {
      const property = await this.byId(propertyId);
      if (property?.state !== 'building') {
        return false;
      }

      await this.maintenance.agreeById(this.table, this.shape, rowIds, this.db);
      return true;
    });
  }

  /**
   * The removal of one property: a walk of the rows of its kind, as the fill walks them, that
   * removes each window's index rows of the property, and last the property's own row.
   */
  private async removal(propertyId: string): Promise<void> {
    let after: string | undefined;
    for (;;) {
      const rowIds = await this.window(propertyId, 'removing', after);
      if (!rowIds) {
        return;
      }
      if (rowIds.length === 0) {
        break;
      }

      if (!(await this.removeBatch(propertyId, rowIds))) {
        return;
      }
      after = rowIds[rowIds.length - 1];
    }

    await this.db.runTransaction(async () => {
      const property = await this.byId(propertyId);
      if (property?.state === 'removing') {
        await this.db.deleteDerivedRows(
          this.shape.propertiesTable,
          new QueryBuilder<IndexedProperty>(this.shape.propertiesTable.name).condition({
            field: 'id',
            operator: '=',
            value: propertyId,
          })
        );
      }
    });
  }

  /**
   * One batch of a removal, in one transaction that reads the property's row first: the index
   * rows of the property that the rows of one window hold, removed by the row. False when the
   * property no longer says it is being removed (an `add` overtook the removal).
   */
  private async removeBatch(propertyId: string, rowIds: string[]): Promise<boolean> {
    return await this.db.runTransaction(async () => {
      const property = await this.byId(propertyId);
      if (property?.state !== 'removing') {
        return false;
      }

      await this.db.deleteDerivedRows(
        this.shape.indexTable,
        new QueryBuilder<PropertyIndexRow>(this.shape.indexTable.name)
          .condition({ field: 'rowId', operator: 'IN', value: rowIds as any })
          .condition({ field: 'property', operator: '=', value: property.property })
      );
      return true;
    });
  }

  /** Run `work` once the caller's transaction has committed; at once where there is none. */
  private async afterCommit(work: () => void): Promise<void> {
    await this.db.runAfterCommit(async () => work());
  }

  /** The kind `add` and `remove` are told, as a row of the properties table holds it; refused where it does not fit the declaration. */
  private kindOf(property: PropertyIndexProperty): string {
    if (this.shape.kind !== undefined && !property.kind) {
      throw new Error(
        `${this.named(property)} names no kind, and the declaration reads a row's kind from '${this.shape.kind}'`
      );
    }
    if (this.shape.kind === undefined && property.kind !== undefined) {
      throw new Error(`${this.named(property)} names a kind, and the declaration names none`);
    }

    return property.kind ?? PropertyIndexSchema.NO_KIND;
  }

  /** The row of the properties table for a kind and a property, whatever its state. */
  private async find(kind: string, property: string): Promise<IndexedProperty | undefined> {
    return (
      await this.db.query(
        this.shape.propertiesTable,
        new QueryBuilder<IndexedProperty>(this.shape.propertiesTable.name)
          .condition({ field: 'kind', operator: '=', value: kind })
          .condition({ field: 'property', operator: '=', value: property })
      )
    )[0];
  }

  private async byId(propertyId: string): Promise<IndexedProperty | undefined> {
    return (
      await this.db.query(
        this.shape.propertiesTable,
        new QueryBuilder<IndexedProperty>(this.shape.propertiesTable.name).condition({
          field: 'id',
          operator: '=',
          value: propertyId,
        })
      )
    )[0];
  }

  /** A kind, written as a text on the properties table, as the declaring table's own kind column holds it. */
  private kindAsItsColumnHoldsIt(kind: string): string | number {
    const column = (this.table.columns as any)[this.shape.kind as string] as Column<any, any>;
    return isInstanceOf(column, IntegerColumn) ? Number(kind) : kind;
  }

  private named(property: PropertyIndexProperty): string {
    return `(${this.table.name}.${this.columnPropertyName}) the property '${property.property}' of kind '${property.kind ?? PropertyIndexSchema.NO_KIND}'`;
  }
}
