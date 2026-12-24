/**
 * CursorWindowPager (src/CursorWindowPager.ts) at the pure level: effective-sort derivation
 * (id tiebreak appended, explicit id ends the list, byValues rejected), lexicographic anchor
 * conditions, next-anchor derivation (short-window and null-tail exhaustion), anchor
 * encode/decode fidelity, and fresh-query-per-window construction. The db round trip is a
 * constructor-injected stub — no module mocking, the pager's `options.db` seam IS the
 * injection point.
 */
import moment from 'moment';
import { QueryBuilder } from '@proteinjs/db-query';
import {
  AnchoredWindow,
  CursorAnchor,
  CursorWindowPager,
  DateTimeColumn,
  Db,
  ObjectColumn,
  SortCriteria,
  StringColumn,
  Table,
  withRecordColumns,
} from '@proteinjs/db';
// Load the reflection source graph so the house Serializer's custom serializers (moments)
// are registered — anchor encode/decode fidelity rides them.
import '../generated/index';

type Row = {
  id: string;
  name: string;
  seq?: number | null;
  stampedAt?: moment.Moment | null;
};

const table = { name: 'pager_test' } as Table<Row & { created: moment.Moment; updated: moment.Moment }>;
type PagerRow = Row & { created: moment.Moment; updated: moment.Moment };

const staged: { rows: Row[]; count: number } = { rows: [], count: 0 };
const executed: QueryBuilder<PagerRow>[] = [];
const counted: QueryBuilder<PagerRow>[] = [];
const stubDb = {
  query: async (_table: unknown, qb: QueryBuilder<PagerRow>) => {
    executed.push(qb);
    return staged.rows;
  },
  getRowCount: async (_table: unknown, qb: QueryBuilder<PagerRow>) => {
    counted.push(qb);
    return staged.count;
  },
} as unknown as Db;

const createQuery = () => new QueryBuilder<PagerRow>(table.name);

const pager = (sort?: SortCriteria<PagerRow>[]) =>
  new CursorWindowPager<PagerRow>(table, createQuery, sort, { db: stubDb });

/** House pattern: private internals reachable via a typed cast on the instance. */
type PagerInternals = {
  effectiveSort: SortCriteria<PagerRow>[];
  buildWindowQuery(anchor: CursorAnchor | null, windowSize: number): QueryBuilder<PagerRow>;
  deriveNextAnchor(rows: Row[], windowSize: number): CursorAnchor | null;
};
const internals = (instance: CursorWindowPager<PagerRow>) => instance as unknown as PagerInternals;

const graphNodes = (qb: QueryBuilder<PagerRow>): any[] => qb.graph.nodes().map((id: string) => qb.graph.node(id));
const conditionNodes = (qb: QueryBuilder<PagerRow>) => graphNodes(qb).filter((node) => node?.type === 'CONDITION');
const logicalNodes = (qb: QueryBuilder<PagerRow>) => graphNodes(qb).filter((node) => node?.type === 'LOGICAL');
const paginationNode = (qb: QueryBuilder<PagerRow>) => graphNodes(qb).find((node) => node?.type === 'PAGINATION');
const sortNodes = (qb: QueryBuilder<PagerRow>) => graphNodes(qb).filter((node) => node?.type === 'SORT');

const row = (id: string, seq: number | null, at?: string | null): Row => ({
  id,
  name: id,
  seq,
  stampedAt: at ? moment(at) : at === null ? null : undefined,
});

beforeEach(() => {
  staged.rows = [];
  executed.length = 0;
});

describe('effective sort', () => {
  it('appends the id tiebreak to the consumer sort', () => {
    const instance = pager([{ field: 'seq', desc: true }]);
    expect(internals(instance).effectiveSort).toEqual([
      { field: 'seq', desc: true },
      { field: 'id', desc: false },
    ]);
  });

  it('no sort = pure id order', () => {
    expect(internals(pager()).effectiveSort).toEqual([{ field: 'id', desc: false }]);
  });

  it('an explicit id criterion ends the list (axes after it can never influence order)', () => {
    const instance = pager([
      { field: 'id', desc: true },
      { field: 'seq', desc: false },
    ]);
    expect(internals(instance).effectiveSort).toEqual([{ field: 'id', desc: true }]);
  });

  it('rejects byValues sorts — a CASE ordering has no comparable cursor axis', () => {
    expect(() => pager([{ field: 'name', byValues: ['a', 'b'] }])).toThrow(/byValues/);
  });
});

describe('buildWindowQuery', () => {
  it('the first window carries no cursor conditions — just the effective sort and the window pagination', () => {
    const qb = internals(pager([{ field: 'seq', desc: false }])).buildWindowQuery(null, 30);
    expect(conditionNodes(qb)).toHaveLength(0);
    expect(paginationNode(qb)).toMatchObject({ start: 0, end: 30 });
    expect(sortNodes(qb).map((node) => node.criteria)).toEqual([
      { field: 'seq', desc: false },
      { field: 'id', desc: false },
    ]);
  });

  it('an anchored window builds the lexicographic continuation: past-on-axis OR (equal-on-axis AND past-on-id)', () => {
    const qb = internals(pager([{ field: 'seq', desc: true }])).buildWindowQuery({ values: [40, 'row-4'] }, 10);
    // Disjunct 1: seq < 40. Disjunct 2: seq = 40 AND id > 'row-4'.
    expect(conditionNodes(qb)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ field: 'seq', operator: '<', value: 40 }),
        expect.objectContaining({ field: 'seq', operator: '=', value: 40 }),
        expect.objectContaining({ field: 'id', operator: '>', value: 'row-4' }),
      ])
    );
    expect(conditionNodes(qb)).toHaveLength(3);
    const operators = logicalNodes(qb).map((node) => node.operator);
    expect(operators).toContain('OR');
    expect(operators).toContain('AND');
  });

  it('an ascending axis flips the past operator to `>`', () => {
    const qb = internals(pager([{ field: 'seq', desc: false }])).buildWindowQuery({ values: [40, 'row-4'] }, 10);
    expect(conditionNodes(qb)).toEqual(
      expect.arrayContaining([expect.objectContaining({ field: 'seq', operator: '>', value: 40 })])
    );
  });

  it('every window builds on a FRESH query — cursor conditions never accumulate', () => {
    const instance = pager([{ field: 'seq', desc: true }]);
    internals(instance).buildWindowQuery({ values: [40, 'row-4'] }, 10);
    const second = internals(instance).buildWindowQuery({ values: [20, 'row-2'] }, 10);
    expect(conditionNodes(second)).toHaveLength(3);
  });
});

describe('deriveNextAnchor', () => {
  const instance = pager([{ field: 'seq', desc: false }]);

  it('a short window is exhausted', () => {
    expect(internals(instance).deriveNextAnchor([row('a', 10)], 3)).toBeNull();
    expect(internals(instance).deriveNextAnchor([], 3)).toBeNull();
  });

  it('a full window anchors at its tail row, one value per effective criterion', () => {
    const anchor = internals(instance).deriveNextAnchor([row('a', 10), row('b', 20), row('c', 30)], 3);
    expect(anchor).toEqual({ values: [30, 'c'] });
  });

  it('a full window with a NULL sort-value tail is exhausted (null rows collect at the tail; no anchor)', () => {
    expect(internals(instance).deriveNextAnchor([row('a', 10), row('b', 20), row('c', null)], 3)).toBeNull();
  });
});

describe('anchor encode/decode', () => {
  it('round-trips values with type fidelity (moments survive)', () => {
    const at = moment('2026-08-10T12:00:00.000Z');
    const encoded = CursorWindowPager.encodeAnchor({ values: [at, 'row-1'] });
    expect(typeof encoded).toBe('string');
    const decoded = CursorWindowPager.decodeAnchor(encoded);
    expect(moment.isMoment(decoded.values[0])).toBe(true);
    expect((decoded.values[0] as moment.Moment).toISOString()).toBe(at.toISOString());
    expect(decoded.values[1]).toBe('row-1');
  });
});

describe('loadWindow', () => {
  it('returns the queried rows with the derived next anchor, querying through the injected db', async () => {
    const instance = pager([{ field: 'seq', desc: false }]);
    staged.rows = [row('a', 10), row('b', 20), row('c', 30)];
    const window: AnchoredWindow<PagerRow> = await instance.loadWindow(null, 3);
    expect(window.rows).toBe(staged.rows);
    expect(window.nextAnchor).toEqual({ values: [30, 'c'] });
    expect(executed).toHaveLength(1);
    expect(paginationNode(executed[0])).toMatchObject({ start: 0, end: 3 });
  });

  it('returns an exhausted window (null anchor) when the query comes back short', async () => {
    const instance = pager([{ field: 'seq', desc: false }]);
    staged.rows = [row('a', 10)];
    const window = await instance.loadWindow({ values: [5, 'z'] }, 3);
    expect(window.nextAnchor).toBeNull();
  });

  it('rejects a nonsensical window size', async () => {
    await expect(pager().loadWindow(null, 0)).rejects.toThrow(/window size/i);
  });
});

describe('countPast — the rows past an anchor, counted under the windows’ own WHERE', () => {
  beforeEach(() => {
    counted.length = 0;
  });

  it('an anchored count carries the lexicographic continuation and nothing else: no sort, no pagination; the db’s COUNT is the answer', async () => {
    staged.count = 26;
    const remaining = await pager([{ field: 'seq', desc: true }]).countPast({ values: [40, 'row-4'] });
    expect(remaining).toBe(26);
    expect(counted).toHaveLength(1);
    const qb = counted[0];
    // The same continuation a window after this anchor reads with: seq < 40 OR (seq = 40 AND id > 'row-4').
    expect(conditionNodes(qb)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ field: 'seq', operator: '<', value: 40 }),
        expect.objectContaining({ field: 'seq', operator: '=', value: 40 }),
        expect.objectContaining({ field: 'id', operator: '>', value: 'row-4' }),
      ])
    );
    expect(conditionNodes(qb)).toHaveLength(3);
    expect(paginationNode(qb)).toBeUndefined();
    expect(sortNodes(qb)).toHaveLength(0);
  });

  it('a null anchor counts the whole data set: no conditions beyond the consumer’s own', async () => {
    staged.count = 3;
    expect(await pager([{ field: 'seq', desc: true }]).countPast(null)).toBe(3);
    expect(counted).toHaveLength(1);
    expect(conditionNodes(counted[0])).toHaveLength(0);
    expect(paginationNode(counted[0])).toBeUndefined();
  });

  it('every count builds on a FRESH query — a window’s cursor conditions never leak into it', async () => {
    const instance = pager([{ field: 'seq', desc: true }]);
    staged.rows = [];
    await instance.loadWindow({ values: [40, 'row-4'] }, 10);
    staged.count = 0;
    await instance.countPast(null);
    expect(conditionNodes(counted[0])).toHaveLength(0);
  });
});

describe('a sort by a property of a column’s JSON value', () => {
  /** A table whose JSON column declares a property index that includes one of its columns. */
  const sheets = new (class extends Table<any> {
    name = 'pager_test_sheet';
    columns = withRecordColumns<any>({
      form: new StringColumn('form'),
      filedAt: new DateTimeColumn('filed_at'),
      facts: new ObjectColumn('facts', {
        propertyIndex: { kind: 'form', include: [{ column: 'filedAt', desc: true }] },
      }),
    });
    indexes = [{ columns: ['form'] }];
  })() as Table<any>;
  const byPages = (sort: any[] = [{ field: 'facts', property: 'pages', desc: true }]) =>
    new CursorWindowPager<any>(sheets, () => new QueryBuilder<any>(sheets.name), sort, { db: stubDb });
  const paging = (instance: CursorWindowPager<any>) => instance as unknown as PagerInternals;

  beforeEach(() => {
    counted.length = 0;
  });

  it('the windows are paged in the property index’s own order: the first window’s sort is the consumer’s own; a later window’s sort carries what the tail row held (the property’s value, each included column’s, its id) as the place to go on from, and no cursor condition is written; a tail row with no value for the property anchors too', () => {
    const instance = byPages();
    const first = paging(instance).buildWindowQuery(null, 2) as QueryBuilder<any>;
    expect(sortNodes(first).map((node) => node.criteria)).toEqual([{ field: 'facts', property: 'pages', desc: true }]);

    const filedAt = moment.utc('2026-12-24T08:00:00Z');
    const tail = { id: 'row-b', facts: { title: 'no pages' }, filedAt };
    const anchor = paging(instance).deriveNextAnchor([{ id: 'row-a', facts: { pages: 3 } }, tail] as any, 2);
    expect(anchor).toEqual({ values: [null, filedAt, 'row-b'] });

    const later = paging(instance).buildWindowQuery(anchor, 2) as QueryBuilder<any>;
    expect(sortNodes(later).map((node) => node.criteria)).toEqual([
      { field: 'facts', property: 'pages', desc: true, after: [null, filedAt, 'row-b'] },
    ]);
    expect(logicalNodes(later)).toEqual([]);
    expect(conditionNodes(later)).toEqual([]);
    expect(paginationNode(later)).toMatchObject({ start: 0, end: 2 });
  });

  it('behind given values of another property, the anchor leads with that property’s value in the tail row, and each of a later window’s two sorts carries its own part of the place', () => {
    const instance = byPages([
      { field: 'facts', property: 'status', byValues: ['todo', 'done'] },
      { field: 'facts', property: 'pages', desc: true },
    ]);
    const tail = { id: 'row-b', facts: { status: 'done', pages: 4 }, filedAt: null };
    const anchor = paging(instance).deriveNextAnchor([{ id: 'row-a', facts: {} }, tail] as any, 2);
    expect(anchor).toEqual({ values: ['done', 4, null, 'row-b'] });

    const later = paging(instance).buildWindowQuery(anchor, 2) as QueryBuilder<any>;
    expect(sortNodes(later).map((node) => node.criteria)).toEqual([
      { field: 'facts', property: 'status', byValues: ['todo', 'done'], after: ['done'] },
      { field: 'facts', property: 'pages', desc: true, after: [4, null, 'row-b'] },
    ]);
    expect(logicalNodes(later)).toEqual([]);
  });

  it('it stands alone, and the rows past its anchor are not counted: each is refused by name', async () => {
    expect(() => byPages([{ field: 'facts', property: 'pages' }, { field: 'filedAt' }])).toThrow(
      /a sort by a property \('pages' of 'facts'\) alone/
    );
    await expect(byPages().countPast(null)).rejects.toThrow(
      /cannot count the rows past an anchor in an order by a property \('pages' of 'facts'\)/
    );
    expect(counted).toEqual([]);
  });
});
