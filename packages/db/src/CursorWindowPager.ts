import { Serializer } from '@proteinjs/serializer';
import { Condition, LogicalGroup, PropertySort, QueryBuilder, SortCriteria } from '@proteinjs/db-query';
import { Db, getDb } from './Db';
import { QueryOptions } from './services/DbService';
import { Table } from './Table';
import { Record } from './Record';
import { PropertyIndexSchema } from './propertyIndex/PropertyIndexSchema';

/**
 * A cursor anchor names the last row a window served: the row's value for each effective sort
 * criterion, in criteria order. The final criterion is always the unique `id` axis, so an
 * anchor always identifies exactly one row — ties on the other axes can never blur where the
 * next window starts.
 */
export type CursorAnchor = {
  values: unknown[];
};

export type AnchoredWindow<T> = {
  rows: T[];
  /** Anchor for the window after this one; null = the data set is exhausted. */
  nextAnchor: CursorAnchor | null;
};

/**
 * THE owner of cursor-window paging over a table query — every windowed consumer (the
 * server-side `RecordIterator`, the UI's `QueryCursorLoader`) frames its windows here.
 *
 * Each window builds a FRESH query (builders are mutable) carrying a lexicographic
 * continuation past the anchor row, the effective sort, and `paginate(0, windowSize)` — so
 * rows inserted or deleted while paging can never shift the window frame, the offset-paging
 * drift class (`OFFSET n` frames windows by position; concurrent writes slide unvisited rows
 * into the consumed range or consumed rows back into the next window).
 *
 * The effective sort is the consumer's criteria with a unique `id` tiebreak appended (an
 * explicit `id` criterion ends the list — axes after it can never influence order). Ties on
 * consumer axes therefore continue across window boundaries instead of being skipped by a
 * bare `field < cursor`. Sort axes should be non-null columns: a window whose tail carries a
 * NULL sort value ends paging (a null can't anchor a lexicographic continuation — under a
 * descending sort, null rows collect at the tail). `byValues` sorts cannot be paged by cursor
 * and are rejected.
 *
 * Anchors are plain in-memory values; `encodeAnchor`/`decodeAnchor` (house `Serializer`, so
 * dates/moments survive) turn them into strings for consumers whose cursors must serialize —
 * e.g. react-query page params.
 *
 * A SORT BY A PROPERTY of a column's JSON value (`PropertySort`, for a column that declares a
 * property index) is paged in the property index's own order: the property's value, then each
 * column the index includes, then the row's id, with the rows that have no value for the property
 * last. The anchor is what the tail row held in that order, and the next window's sort carries it
 * as the place to go on from (`PropertySort.after`): no cursor condition is written, and the
 * windows go on into the rows with no value. Such a sort stands alone, and `countPast` is not
 * served for it.
 */
export class CursorWindowPager<T extends Record> {
  private effectiveSort: SortCriteria<T>[];
  /** The consumer's sort by a property, where it names one: the windows are then paged in the property index's own order. */
  private propertySort?: PropertySort<T>;

  /**
   * @param table the table to load windows from
   * @param createQuery factory producing a FRESH conditions-only QueryBuilder per call —
   *   every window builds its own to hang the cursor conditions, sort, and pagination on
   * @param sort the consumer's sort criteria; the effective sort appends the `id` tiebreak.
   *   Omitted/empty = pure `id` order (the complete-iteration default). One sort by a property
   *   stands alone.
   * @param options `db` to ride a specific Db (scoped/system/transactional); defaults to
   *   `getDb()` per window. `queryOptions` pass through to every window query.
   */
  constructor(
    private table: Table<T>,
    private createQuery: () => QueryBuilder<T>,
    sort?: Array<SortCriteria<T> | PropertySort<T>>,
    private options?: { db?: Db; queryOptions?: QueryOptions<T> }
  ) {
    this.propertySort = this.sortByAProperty(sort ?? []);
    this.effectiveSort = this.normalizeSort(this.propertySort ? [] : ((sort ?? []) as SortCriteria<T>[]));
  }

  /** Load one window: the first when `anchor` is null, otherwise the rows past the anchor. */
  async loadWindow(anchor: CursorAnchor | null, windowSize: number): Promise<AnchoredWindow<T>> {
    if (windowSize < 1) {
      throw new Error(`Cursor window size must be at least 1 (got ${windowSize})`);
    }

    const qb = this.buildWindowQuery(anchor, windowSize);
    const db = this.options?.db ?? getDb();
    const rows = await db.query(this.table, qb, this.options?.queryOptions);
    return { rows, nextAnchor: this.deriveNextAnchor(rows, windowSize) };
  }

  /**
   * THE ROWS PAST AN ANCHOR, COUNTED: how many rows the windows after `anchor` would serve — under this pager's
   * own conditions and its lexicographic continuation (the same WHERE the windows read with, never a second
   * filter), with no sort and no pagination: one COUNT at the database. A null anchor counts the whole data
   * set. A consumer that sizes room for the rows a reader has not loaded yet (a transcript's rows above its
   * loaded start, sized before the first paint) reads this beside the window it just loaded and holds an exact
   * count where a guess would refill or collapse later.
   */
  async countPast(anchor: CursorAnchor | null): Promise<number> {
    if (this.propertySort) {
      throw new Error(
        `Cursor windows cannot count the rows past an anchor in an order by a property ('${this.propertySort.property}' of '${String(this.propertySort.field)}'): a count by a property is not served`
      );
    }

    const qb = this.createQuery();
    if (anchor) {
      qb.or(this.anchorConditions(anchor));
    }
    const db = this.options?.db ?? getDb();
    return await db.getRowCount(this.table, qb);
  }

  static encodeAnchor(anchor: CursorAnchor): string {
    return Serializer.serialize(anchor);
  }

  static decodeAnchor(encoded: string): CursorAnchor {
    return Serializer.deserialize(encoded);
  }

  private buildWindowQuery(anchor: CursorAnchor | null, windowSize: number): QueryBuilder<T> {
    const qb = this.createQuery();
    if (this.propertySort) {
      // The order is the property index's own: the sort itself carries the place a later window goes on from.
      const sort: PropertySort<T> = anchor ? { ...this.propertySort, after: anchor.values } : this.propertySort;
      return qb.sort([sort]).paginate({ start: 0, end: windowSize });
    }
    if (anchor) {
      qb.or(this.anchorConditions(anchor));
    }
    return qb.sort(this.effectiveSort).paginate({ start: 0, end: windowSize });
  }

  /**
   * Lexicographic continuation past the anchor row: one disjunct per sort criterion — equal on
   * every earlier criterion, strictly past on this one (`<` descending, `>` ascending). The
   * final `id` disjunct is what walks through ties on the consumer's axes.
   */
  private anchorConditions(anchor: CursorAnchor): Array<Condition<T> | LogicalGroup<T>> {
    return this.effectiveSort.map((criterion, index) => {
      const past: Condition<T> = {
        field: criterion.field,
        operator: criterion.desc ? '<' : '>',
        value: anchor.values[index] as T[keyof T],
      };
      if (index === 0) {
        return past;
      }
      const equals: Condition<T>[] = this.effectiveSort.slice(0, index).map((earlier, i) => ({
        field: earlier.field,
        operator: '=',
        value: anchor.values[i] as T[keyof T],
      }));
      return { operator: 'AND', children: [...equals, past] };
    });
  }

  private deriveNextAnchor(rows: T[], windowSize: number): CursorAnchor | null {
    // A short window means the data set is exhausted; a full one implies more may exist —
    // the next (short or empty) window settles it.
    if (rows.length < windowSize) {
      return null;
    }

    const tail = rows[rows.length - 1] as unknown as { [field: string]: unknown };
    if (this.propertySort) {
      // What the tail row held in the property index's order: the property's value as its JSON
      // holds it, each included column's value, its id. A row with no value has a place too.
      const column = String(this.propertySort.field);
      const json = tail[column] as { [property: string]: unknown } | null | undefined;
      const included = new PropertyIndexSchema().shapeOf(this.table, column).included;
      return {
        values: [
          json?.[this.propertySort.property] ?? null,
          ...included.map((copied) => tail[copied.base] ?? null),
          tail.id,
        ],
      };
    }

    const values = this.effectiveSort.map((criterion) => tail[criterion.field as string]);
    // A null sort value can't anchor a lexicographic continuation; under a descending sort
    // null rows collect at the tail, so the data set's sortable rows are exhausted here.
    if (values.some((value) => value == null)) {
      return null;
    }

    return { values };
  }

  /**
   * The consumer's sort by a property, where its criteria name one. It stands alone: the order is
   * the property index's own, which ends at the row's id, so no other axis can join it.
   */
  private sortByAProperty(sort: Array<SortCriteria<T> | PropertySort<T>>): PropertySort<T> | undefined {
    const named = sort.filter(
      (criterion) => (criterion as PropertySort<T>).property !== undefined
    ) as PropertySort<T>[];
    if (named.length === 0) {
      return undefined;
    }

    const criterion = named[0];
    if (sort.length > 1) {
      throw new Error(
        `Cursor windows page a sort by a property ('${criterion.property}' of '${String(criterion.field)}') alone: its order is the property index's own, which ends at the row's id`
      );
    }
    if (criterion.byValues && criterion.byValues.length > 0) {
      throw new Error(
        `Cursor windows cannot page a byValues sort (property '${criterion.property}' of '${String(criterion.field)}')`
      );
    }

    return criterion;
  }

  private normalizeSort(sort: SortCriteria<T>[]): SortCriteria<T>[] {
    for (const criterion of sort) {
      if (criterion.byValues && criterion.byValues.length > 0) {
        throw new Error(
          `Cursor windows cannot page a byValues sort (field '${String(criterion.field)}'): a CASE ordering has no comparable cursor axis`
        );
      }
    }

    const idIndex = sort.findIndex((criterion) => criterion.field === 'id');
    if (idIndex >= 0) {
      return sort.slice(0, idIndex + 1);
    }

    return [...sort, { field: 'id' as keyof T, desc: false }];
  }
}
