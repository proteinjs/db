import { Logger } from '@proteinjs/logger';
import { QueryBuilder } from '@proteinjs/db-query';
import { isInstanceOf } from '@proteinjs/util';
import { Db, getDbAsSystem } from '../Db';
import { Column, Table, getTables } from '../Table';
import { IntegerColumn } from '../Columns';
import { PropertyIndexType } from './PropertyIndexDeclaration';
import { IndexedProperty, PropertyIndexRow, PropertyIndexSchema, PropertyIndexShape } from './PropertyIndexSchema';
import { PropertyIndexMaintenance } from './PropertyIndexMaintenance';

/** Whose rows a property is indexed for: a value for each column of the kind, by the properties table's property. */
export type PropertyIndexOwner = { [kindColumnPropertyName: string]: unknown };

/** A property of a kind's rows, as `PropertyIndex.add` and `remove` are told it. */
export type PropertyIndexProperty = {
  /** The kind whose rows hold the property, as the kind's column stores it. Left out where the declaration names no kind. */
  kind?: string;
  /** The property's name inside the JSON. */
  property: string;
  /**
   * Whose rows. Left out, the kind's own default says whose (a scoped kind's is the session's
   * user); code that runs as the system, with nobody in its session, names the owner.
   */
  owner?: PropertyIndexOwner;
};

/**
 * Which properties of a declaring column (`ColumnOptions.propertyIndex`) have index rows.
 *
 * - `add` says a property of a kind's rows is one that reads will ask by. Its index rows are then
 *   kept with every write (`PropertyIndexMaintenance`), and a FILL writes them for the rows that
 *   already stand. Until the fill has ended the property is `building`; after it, `standing`.
 * - `remove` says no read asks by it any more: its index rows are removed, then the property.
 *
 * Each writes one row of the properties table in the caller's transaction and starts its work
 * after that transaction's commit, without waiting for it. The work runs in batches, each one
 * transaction that first reads the property's row, so an `add` during a removal (or a `remove`
 * during a fill) stops the work it overtakes at its next batch. It keeps no saved place: a fill
 * writes only what differs, so it is safe to run again from the first row, and `resume` (run at a
 * server's start, `Db.init`) starts again whatever a stopped server left unfinished.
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

    const draft = await this.draftOf(property);
    const standing = await this.find(draft);
    if (!standing) {
      const added = await this.db.insert(this.shape.propertiesTable as Table<any>, {
        ...draft,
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
    const standing = await this.find(await this.draftOf(property));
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

  /** The fill of one property: every row of its kind and owner, a window at a time, then the property stands. */
  private async fill(propertyId: string): Promise<void> {
    let after: string | undefined;
    for (;;) {
      const rowIds = await this.fillWindow(propertyId, after);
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
   * The ids of the next rows of the property's kind and owner after `after`, by id; undefined when
   * the property no longer says it is building.
   */
  private async fillWindow(propertyId: string, after: string | undefined): Promise<string[] | undefined> {
    const property = await this.byId(propertyId);
    if (property?.state !== 'building') {
      return undefined;
    }

    const qb = new QueryBuilder<any>(this.table.name);
    if (this.shape.kind !== undefined) {
      qb.condition({ field: this.shape.kind, operator: '=', value: this.kindAsItsColumnHoldsIt(property.kind) });
    }
    for (const { derived, base } of this.shape.scoping) {
      qb.condition({ field: base, operator: '=', value: await this.stored(derived, (property as any)[derived]) });
    }
    if (after !== undefined) {
      qb.condition({ field: 'id', operator: '>', value: after });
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

  /** The removal of one property: its index rows, a window at a time, then its own row. */
  private async removal(propertyId: string): Promise<void> {
    for (;;) {
      const removed = await this.removeBatch(propertyId);
      if (removed === undefined) {
        return;
      }
      if (!removed) {
        break;
      }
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
   * One batch of a removal, in one transaction that reads the property's row first: true when it
   * removed index rows, false when none is left, undefined when the property no longer says it is
   * being removed (an `add` overtook the removal).
   */
  private async removeBatch(propertyId: string): Promise<boolean | undefined> {
    return await this.db.runTransaction(async () => {
      const property = await this.byId(propertyId);
      if (property?.state !== 'removing') {
        return undefined;
      }

      const indexTable = this.shape.indexTable;
      const qb = new QueryBuilder<any>(indexTable.name)
        .condition({ field: 'kind', operator: '=', value: property.kind })
        .condition({ field: 'property', operator: '=', value: property.property });
      for (const { derived } of this.shape.scoping) {
        qb.condition({ field: derived, operator: '=', value: await this.stored(derived, (property as any)[derived]) });
      }
      qb.select({ fields: ['id'] }).paginate({ start: 0, end: this.windowRows });
      const ids = (await this.db.query(indexTable as Table<any>, qb)).map((indexRow: { id: string }) => indexRow.id);
      if (ids.length === 0) {
        return false;
      }

      await this.db.deleteDerivedRows(
        indexTable,
        new QueryBuilder<PropertyIndexRow>(indexTable.name).condition({
          field: 'id',
          operator: 'IN',
          value: ids as any,
        })
      );
      return true;
    });
  }

  /** Run `work` once the caller's transaction has committed; at once where there is none. */
  private async afterCommit(work: () => void): Promise<void> {
    await this.db.runAfterCommit(async () => work());
  }

  /**
   * What `add` and `remove` are told, as a row of the properties table would hold it: the kind,
   * the property, and whose rows, which the kind's own default says where the caller names nobody.
   */
  private async draftOf(property: PropertyIndexProperty): Promise<any> {
    if (this.shape.kind !== undefined && !property.kind) {
      throw new Error(
        `${this.named(property)} names no kind, and the declaration reads a row's kind from '${this.shape.kind}'`
      );
    }
    if (this.shape.kind === undefined && property.kind !== undefined) {
      throw new Error(`${this.named(property)} names a kind, and the declaration names none`);
    }

    const draft: any = {
      ...(property.owner ?? {}),
      kind: property.kind ?? PropertyIndexSchema.NO_KIND,
      property: property.property,
    };
    for (const { derived } of this.shape.scoping) {
      const column = this.kindsColumn(derived);
      if (typeof draft[derived] === 'undefined' && column.options?.defaultValue) {
        draft[derived] = await column.options.defaultValue(this.shape.propertiesTable, draft);
      }
      const stored = await this.stored(derived, draft[derived]);
      if (stored === undefined || stored === null || stored === '') {
        throw new Error(
          `${this.named(property)} names nobody for '${derived}', and the kind's own default names nobody`
        );
      }
    }

    return draft;
  }

  /** The row of the properties table for a kind, an owner and a property, whatever its state. */
  private async find(draft: any): Promise<IndexedProperty | undefined> {
    const qb = new QueryBuilder<any>(this.shape.propertiesTable.name)
      .condition({ field: 'kind', operator: '=', value: draft.kind })
      .condition({ field: 'property', operator: '=', value: draft.property });
    for (const { derived } of this.shape.scoping) {
      qb.condition({ field: derived, operator: '=', value: await this.stored(derived, draft[derived]) });
    }

    return (await this.db.query(this.shape.propertiesTable as Table<any>, qb))[0];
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

  /** A value of one of the kind's columns as that column stores it. */
  private async stored(kindColumnPropertyName: string, fieldValue: unknown): Promise<unknown> {
    const column = this.kindsColumn(kindColumnPropertyName);
    return column.serialize ? await column.serialize(fieldValue) : fieldValue;
  }

  private kindsColumn(kindColumnPropertyName: string): Column<any, any> {
    return (this.shape.propertiesTable.columns as any)[kindColumnPropertyName] as Column<any, any>;
  }

  private named(property: PropertyIndexProperty): string {
    return `(${this.table.name}.${this.columnPropertyName}) the property '${property.property}' of kind '${property.kind ?? PropertyIndexSchema.NO_KIND}'`;
  }
}
