import { QueryBuilder } from '@proteinjs/db-query';
import { isInstanceOf } from '@proteinjs/util';
import type { Table } from '../Table';
import { PropertyIndexType } from './PropertyIndexDeclaration';
import { IndexedProperty, PropertyIndexRow, PropertyIndexSchema, PropertyIndexShape } from './PropertyIndexSchema';
import { PropertyIndexValues } from './PropertyIndexValues';

/**
 * A read by a property that the library refuses, by name, when the read is planned and before any
 * statement is sent. Its message names the table and the column and says what is served.
 */
export class PropertyReadRefusedError extends Error {
  constructor(tableName: string, columnPropertyName: string, reason: string) {
    super(`(${tableName}) a read by a property of '${columnPropertyName}' is refused: ${reason}`);
    this.name = 'PropertyReadRefusedError';
    // ES5 down-leveled `extends Error` loses the subclass prototype: restore it so `instanceof` holds.
    Object.setPrototypeOf(this, PropertyReadRefusedError.prototype);
  }
}

/** A read by a property that `PropertyIndex.add` was never told of, for the kind the read names. */
export class PropertyNotIndexedError extends PropertyReadRefusedError {
  constructor(
    tableName: string,
    columnPropertyName: string,
    public kind: string,
    public property: string
  ) {
    super(
      tableName,
      columnPropertyName,
      `the property '${property}' is not indexed for the kind '${kind}'; a property is read by after PropertyIndex.add`
    );
    this.name = 'PropertyNotIndexedError';
    Object.setPrototypeOf(this, PropertyNotIndexedError.prototype);
  }
}

/** A read by a property whose index rows are still being written: its fill has not ended. */
export class PropertyIndexNotStandingError extends PropertyReadRefusedError {
  constructor(
    tableName: string,
    columnPropertyName: string,
    public kind: string,
    public property: string
  ) {
    super(
      tableName,
      columnPropertyName,
      `the index rows of the property '${property}' of the kind '${kind}' are still being written; it is read by once they stand`
    );
    this.name = 'PropertyIndexNotStandingError';
    Object.setPrototypeOf(this, PropertyIndexNotStandingError.prototype);
  }
}

/** What sends the statements of one read by a property, through the `Db` that runs it. */
export type PropertyIndexReadStatements = {
  /** The caller's own read of a table's rows, with that table's column queries and the caller's read options. */
  rows: (table: Table<any>, qb: QueryBuilder<any>, options?: any) => Promise<any[]>;
  /** A read of a table the library made, as the system, on the caller's transaction context. */
  systemRows: (table: Table<any>, qb: QueryBuilder<any>) => Promise<any[]>;
  /**
   * What a query the running code made answers, read as the system on the caller's transaction
   * context, with no record made of a row: each row by its columns' stored names.
   */
  systemRawRows: (table: Table<any>, qb: QueryBuilder<any>) => Promise<{ [storedName: string]: unknown }[]>;
};

/** What a read by a property is handed of the `Db` that runs it. */
export type PropertyIndexReadRuntime = {
  /** A table's own column queries, added to a builder as the caller. */
  addColumnQueries: (table: Table<any>, qb: QueryBuilder<any>) => Promise<void>;
  /** A table by its name, as the `Db` finds it. */
  getTable: (tableName: string) => Table<any>;
  /**
   * Runs `read` with what sends its statements, so that they see the database at one moment: one
   * read-only snapshot where the driver gives one and the caller holds no transaction, ended when
   * `read` settles; the caller's transaction inside one.
   */
  inOneSnapshot: <V>(read: (send: PropertyIndexReadStatements) => Promise<V>) => Promise<V>;
};

/** One part of the order a read's index rows are read in, in the index table's own terms. */
type OrderPart = { field: string; desc: boolean; nullable: boolean };

/** What a read by a property was planned as, read off the caller's parts alone: no statement is sent for it. */
type Plan = {
  /** The declaring table's name, for a refusal's words. */
  tableName: string;
  shape: PropertyIndexShape;
  /** The kind the read names, as the index table holds it. */
  kind: string;
  /** How many rows the caller's window asks for. */
  window: number;
  /** The property whose range the read walks; where it merges several ranges, the first one's. */
  property: string;
  /** The caller's conditions on that property, under the root's AND; none where the read merges ranges. */
  drivingConditions: any[];
  /**
   * The ranges the read merges, where it walks more than one: each an equals on a property, read
   * in the order of an included column. The branches of a group of OR that is the read's only
   * narrowing by a property are such ranges, and so are several values of one property.
   */
  ranges?: { property: string; condition: any }[];
  /**
   * The given values the read takes in turn, where its sort gives some (`byValues`): the rows of
   * the first value, then of the next, after the last the rows of any other value, then the rows
   * with none; each turn in the walked property's own order. `property` is the walked property
   * itself (given values alone) or another one (given values, then the walked property's order).
   * `tail` is that property's value in the last row of the window before, for a later window.
   */
  turns?: { property: string; values: unknown[]; tail?: { value: unknown } };
  /** The caller's conditions under the root's AND on each other property: each property is tested by the row. */
  others: { property: string; conditions: any[] }[];
  /** The caller's groups of OR under the root's AND, each branch one condition on a property: each group is tested by the row. */
  alternatives: any[][];
  /** The caller's conditions on columns of the row that the index rows hold, by the index table's property. */
  copied: { field: string; operator: string; value: unknown; empty: boolean; caseSensitive: boolean }[];
  /**
   * The caller's groups of OR under the root's AND whose every condition, at any depth, is on a
   * column of the row that the index rows hold: each as it was written, on the index rows' copies.
   * The pager's own way on from a place in an order by an included column is one.
   */
  copiedGroups: any[];
  /** Whether a condition under the root's AND is a list that is empty: the read then answers no rows. */
  matchesNothing: boolean;
  /**
   * The place a later window goes on from, where the sort by the property names one
   * (`PropertySort.after`): the property's value in the last row of the window before, each
   * included column's value in it, and its id.
   */
  after?: unknown[];
  order: OrderPart[];
  /** The name of the read index the statement names. */
  index: string;
};

/** A property a read names, with the type it is registered with. */
type TypedProperty = { property: string; type: PropertyIndexType };

/** What the index table's own rule left on the index builder, read by a look at its parts before and after. */
type Ruled = {
  /** The place of the one query the rule added, which the read asks first; undefined where it added none. */
  query?: string;
  /** The places of the caller's own conditions on the leading column. */
  callers: string[];
};

/**
 * A read of rows by a property of a column's JSON value (`ColumnOptions.propertyIndex`): a builder
 * whose condition or sort names a `property`, handed to `Db.query`, `Db.get` or the pager.
 *
 * THE INDEX ROWS ANSWER WHICH ROWS AND IN WHAT ORDER; THE TABLE ANSWERS THE ROWS THEMSELVES AND WHO
 * MAY READ THEM. The index table is a table of the declaring table's kind, so its own rule is run
 * on its builder as the caller before anything is sent. For one window the read then sends, in
 * order:
 *
 * 1. the properties table's rows of the properties named, as the system: a property nobody added,
 *    and one whose index rows do not stand yet, are each refused by a typed error;
 * 2. where the rule added a query (a kind whose rows belong to a record that several callers
 *    read), that query, first and alone, as the system, with the values the read names on the
 *    column it selects: what it answers is written where the rule's condition stood, as values;
 * 3. the index table's statement, as the system: a window of row ids in the order asked, through
 *    the read index it names. It holds the rule's values and never a query that a rule added;
 * 4. the rows of those ids through the caller's own read of the table, so the table's auth block,
 *    every column's query and the caller's read options stand on every row answered.
 *
 * THE STATEMENTS OF ONE READ SEE THE DATABASE AT ONE MOMENT: outside a transaction they ride one
 * read-only snapshot, where the driver gives one (`DbDriver.runInReadSnapshot`), which is opened
 * before the first of them and ended after the last, or when the read throws; inside a caller's
 * transaction they ride it. A read that is refused or answered before any statement opens none.
 *
 * ONE PROPERTY'S RANGE IS WALKED, AND EVERY OTHER IS TESTED BY THE ROW. The property the read
 * walks is the one its sort names; else the first condition under the root's AND that is an
 * equals; else the first condition there. A condition on another property, and a group of OR
 * whose branches are each one condition on a property, is a test inside the index table's
 * statement: the row's id is among those a query of the index table answers, read through its
 * index by the row. A group of AND under the root is taken as its parts.
 *
 * SEVERAL RANGES ARE MERGED where a read is in the order of an included column and its only
 * narrowing by a property is a group of OR whose every branch is an equals, or several values of
 * one property: each branch or value is one ordered range of the read index, read by a statement
 * of its own, and the ranges are merged in that order with each row once, where one statement of
 * them all would have the database sort every match. The rule's query is still asked once, and a
 * later window gives every range the same place.
 *
 * GIVEN VALUES ARE TAKEN IN TURN where a sort gives some (`byValues`), of the sorted property
 * itself or of a first property before the order of a second: the rows of the first given value,
 * then of the next, after the last the rows of any other value, then the rows with none, each
 * turn in the walked property's own order. Each turn the window reaches is one statement of the
 * index table, so a window that the first value fills sends what any read sends. A later window
 * starts in the turn its place stands in.
 *
 * The rows come back in the index rows' order. Where the caller's read answers fewer rows than ids
 * were read and the window of index rows was full, the next window of index rows is read from the
 * last one's place, twice as long, until the caller's window is full or the index rows end: an
 * answer shorter than its window means the list ended. The rule's query is asked once for a read,
 * however many windows of index rows it takes.
 *
 * What is not served is refused by name ({@link PropertyReadRefusedError}); nothing is ever scanned
 * in its place. A refusal that reads the caller's parts and the rule's alone is thrown before any
 * statement; one that needs a property's registered type, before any statement of the rule's query
 * or of the index table.
 */
export class PropertyIndexRead {
  private static readonly VALUE_COLUMNS: { [type in PropertyIndexType]: string } = {
    text: 'textValue',
    number: 'numberValue',
    time: 'timeValue',
  };
  private schema = new PropertyIndexSchema();
  private values = new PropertyIndexValues();

  constructor(private runtime: PropertyIndexReadRuntime) {}

  /** Whether a part of `qb` names a property: one walk of its parts in memory, and all that is asked of any other read. */
  static namesAProperty(qb: QueryBuilder<any>): boolean {
    return qb.graph.nodes().some((id: string) => {
      const node: any = qb.graph.node(id);
      return node?.property !== undefined || node?.criteria?.property !== undefined;
    });
  }

  /**
   * The rows `qb` asks of `table`, answered from its property index.
   * @param oneRow the caller asks for one row and gave no window (`Db.get`)
   */
  async rows<T>(table: Table<any>, qb: QueryBuilder<any>, options?: any, oneRow = false): Promise<T[]> {
    const plan = this.planned(table, qb, oneRow);
    // A list of the caller's that is empty answers no rows: nothing is run and nothing is sent.
    if (plan.matchesNothing) {
      return [];
    }

    const indexQb = this.indexBuilder(plan);
    const rule = await this.ruled(plan, indexQb);
    if (this.matchesNothing(indexQb)) {
      return [];
    }

    // From here on statements are sent: all of them see the database at one moment.
    return await this.runtime.inOneSnapshot((send) => this.answered<T>(table, plan, indexQb, rule, options, send));
  }

  /** The statements of a planned read, in their order, and the rows they answer. */
  private async answered<T>(
    table: Table<any>,
    plan: Plan,
    indexQb: QueryBuilder<any>,
    rule: Ruled,
    options: any,
    send: PropertyIndexReadStatements
  ): Promise<T[]> {
    // Every property the read names, each as an index row of it holds what the caller asks: the
    // property the read walks on the statement itself, each other one and each group of OR as a
    // test by the row. A refusal that needs a property's type is thrown here, before the rule's
    // query is asked.
    const types = await this.registeredTypes(plan, send);
    const typed = (property: string): TypedProperty => ({ property, type: types[property] });
    const ofProperty = (property: string, conditions: any[]) => [
      { field: 'property', operator: '=', value: property },
      ...this.onAnIndexRow(plan, typed(property), conditions),
    ];
    if (!plan.ranges) {
      this.onAnIndexRow(plan, typed(plan.property), plan.drivingConditions).forEach((part) => this.add(indexQb, part));
    }
    // A later window goes on past the place the window before it ended at.
    const place = plan.after ? this.placeOf(plan, typed(plan.property), plan.after) : undefined;
    const turns = plan.turns ? this.inTurn(plan, typed(plan.turns.property)) : undefined;
    const ranges: any[][] = (plan.ranges ?? []).map((range) => ofProperty(range.property, [range.condition]));
    const byTheRow: any[][] = [
      ...plan.others.map((other) => ofProperty(other.property, other.conditions)),
      ...plan.alternatives.map((branches) => [
        {
          operator: 'OR',
          children: branches.map((branch) => ({ operator: 'AND', children: ofProperty(branch.property, [branch]) })),
        },
      ]),
    ];
    if (!(await this.askedFirst(plan, indexQb, rule, send))) {
      return [];
    }
    // After the rule's query is answered: a test by the row carries the values that then lead the statement.
    for (const test of byTheRow) {
      indexQb.condition({ field: 'rowId', operator: 'IN', value: this.testedByTheRow(plan, indexQb, test) });
    }
    // What a statement gains to go on past an index row, for the walk to add: a later window's place, and the last row it read.
    const valueColumn = PropertyIndexRead.VALUE_COLUMNS[typed(plan.property).type];
    const onward = (indexRow: any): any[] => this.onward(plan.order, valueColumn, indexRow);

    if (plan.turns && turns) {
      // Given values, taken in turn: one statement for each turn the window reaches, each the
      // statement as it stands here with that turn's own test, in the walked property's order.
      // The turn a later window starts in goes on past its place; every turn after starts whole.
      const inTurns: T[] = [];
      for (let turn = turns.first; turn < turns.tests.length && inTurns.length < plan.window; turn++) {
        const ofTheTurn = this.copyOf(indexQb);
        if (plan.turns.property === plan.property) {
          turns.tests[turn].forEach((part) => this.add(ofTheTurn, part));
        } else {
          const byTheRowOfTheTurn = [
            { field: 'property', operator: '=', value: plan.turns.property },
            ...turns.tests[turn],
          ];
          ofTheTurn.condition({
            field: 'rowId',
            operator: 'IN',
            value: this.testedByTheRow(plan, indexQb, byTheRowOfTheTurn),
          });
        }
        const from = { onward, place: turn === turns.first ? place : undefined };
        const needed = plan.window - inTurns.length;
        inTurns.push(...(await this.walked<T>(table, plan, [ofTheTurn], needed, from, options, send)));
      }
      return inTurns;
    }

    // What is walked: the one statement, or one statement for each range, each the statement as it
    // stands here (the rule's values and the tests among its parts) with that range's own equals.
    const statements: QueryBuilder<any>[] =
      ranges.length === 0
        ? [indexQb]
        : ranges.map((range) => {
            const ofTheRange = this.copyOf(indexQb);
            range.forEach((part) => this.add(ofTheRange, part));
            return ofTheRange;
          });
    return await this.walked<T>(table, plan, statements, plan.window, { onward, place }, options, send);
  }

  /**
   * Walks statements of the index table until `needed` rows are answered or their index rows end:
   * a window of index rows from each, the rows of those ids through the caller's own read, put in
   * the index rows' order, and the next window of index rows, twice as long, from the place of
   * the last one taken where the caller's read answered fewer rows than ids were read. Several
   * statements are the ranges of one read, merged.
   *
   * `from.place` is the index row a later window goes on past, and `from.onward` what a statement
   * gains to go on past an index row ({@link onward}). Here alone is that written onto a
   * statement: once for the place, before the first window is read, and again for the last row
   * taken before each window after it, in the place of what stood. A statement so never holds
   * more than one of them.
   */
  private async walked<T>(
    table: Table<any>,
    plan: Plan,
    statements: QueryBuilder<any>[],
    needed: number,
    from: { onward: (indexRow: any) => any[]; place?: any },
    options: any,
    send: PropertyIndexReadStatements
  ): Promise<T[]> {
    const answered: T[] = [];
    let limit = needed;
    const placeIds: string[][] = statements.map(() => []);
    const goOnPast = (indexRow: any): void =>
      statements.forEach((statement, index) => {
        placeIds[index].forEach((partId) => this.removePart(statement, partId));
        placeIds[index] = this.addedParts(statement, () =>
          from.onward(indexRow).forEach((part) => this.add(statement, part))
        );
      });
    if (from.place) {
      goOnPast(from.place);
    }
    for (;;) {
      const read: PropertyIndexRow[][] = [];
      for (const statement of statements) {
        statement.paginate({ start: 0, end: limit });
        read.push(await send.systemRows(plan.shape.indexTable, statement));
      }
      // The first `limit` rows of the union are among the first `limit` rows of each range.
      const union = read.length === 1 ? read[0] : this.merged(plan.order, read);
      const indexRows = union.slice(0, limit);
      const ids = indexRows.map((indexRow) => indexRow.rowId);
      if (ids.length > 0) {
        const rows: any[] = await send.rows(
          table,
          new QueryBuilder<any>(table.name).condition({ field: 'id', operator: 'IN', value: ids }),
          options
        );
        const byId: { [id: string]: any } = {};
        for (const row of rows) {
          byId[row.id] = row;
        }
        for (const id of ids) {
          if (byId[id] && answered.length < needed) {
            answered.push(byId[id]);
          }
        }
      }

      const mayHoldMore = union.length > limit || read.some((rows) => rows.length >= limit);
      if (answered.length >= needed || !mayHoldMore) {
        return answered;
      }

      // The caller's read answered fewer rows than ids were read: the next window of index rows,
      // from the place of the last one taken, in every statement walked.
      goOnPast(indexRows[indexRows.length - 1]);
      limit = limit * 2;
    }
  }

  /** What `qb` asks, read off its parts; every refusal by name that reads them alone is thrown here, and nothing is sent. */
  private planned(table: Table<any>, qb: QueryBuilder<any>, oneRow: boolean): Plan {
    // The parts under the root's AND: a group of AND is taken as its parts, at any depth; a group
    // of OR stays one part, with its branches.
    const parts: any[] = [];
    const taken = (id: string): void => {
      const node: any = qb.graph.node(id);
      const children: string[] = qb.graph.successors(id) || [];
      if (node.type === 'LOGICAL' && node.operator === 'AND') {
        children.forEach(taken);
      } else if (node.type === 'LOGICAL') {
        parts.push({ type: 'LOGICAL', id, branches: children.map((childId) => qb.graph.node(childId)) });
      } else {
        parts.push(node);
      }
    };
    (qb.graph.successors(qb.rootId) || []).forEach(taken);
    const groups: any[] = parts.filter((part) => part.type === 'LOGICAL');
    const propertyParts = [
      ...parts.filter((part) => part.type === 'CONDITION' && part.property !== undefined),
      ...groups.reduce((all, group) => all.concat(group.branches), []).filter((branch: any) => branch.property),
      ...parts
        .filter((part) => part.type === 'SORT' && part.criteria?.property !== undefined)
        .map((part) => part.criteria),
    ];
    const column = String(propertyParts.length > 0 ? propertyParts[0].field : this.fieldOfAGroupsProperty(qb));
    const refuse = (reason: string): never => {
      throw new PropertyReadRefusedError(table.name, column, reason);
    };
    if (propertyParts.some((part) => String(part.field) !== column)) {
      refuse(`its parts name properties of more than one column; one read is of one column's properties`);
    }
    if (!this.schema.declaringColumns(table).includes(column)) {
      refuse(`'${column}' declares no propertyIndex`);
    }

    const shape = this.schema.shapeOf(table, column);
    const served = `a read by a property gives the kind as an equals, conditions and one sort on properties of '${column}' and on the columns its index rows hold, groups of OR of conditions on its properties, and a window that starts at its first row`;
    for (const part of parts) {
      if (['SELECT', 'AGGREGATE', 'GROUP_BY', 'TIME_BUCKET', 'FORCE_INDEX'].includes(part.type)) {
        refuse(`a select, an aggregate, a group-by, a time bucket or a named index is not served; ${served}`);
      }
    }
    // Asked of a row itself, at any depth: nothing here would carry it to the index rows, so it is not left out in silence.
    if (this.holdsAQuestionInTwoSteps(qb)) {
      refuse(`a question in two steps (a CASE) is not served; ${served}`);
    }

    // The window.
    const page = parts.filter((part) => part.type === 'PAGINATION')[0];
    if (!page && !oneRow) {
      refuse(`it gives no window; ${served}`);
    }
    if (page && page.start !== 0) {
      refuse(`its window does not start at its first row; a later window goes on from a place, through the pager`);
    }
    const window = page ? page.end - page.start : 1;
    if (!(window >= 1)) {
      refuse(`its window holds no row; ${served}`);
    }

    // The kind, and the conditions on the columns of the row that the index rows hold.
    const copiedFields: { [baseProp: string]: string } = { id: 'rowId' };
    for (const { derived, base } of shape.scoping) {
      copiedFields[base] = derived;
    }
    for (const { base, copy } of shape.included) {
      copiedFields[base] = copy;
    }
    const holds = `its index rows hold the kind, the row's id and ${Object.keys(copiedFields).join(', ')}`;
    let kind: string | undefined = shape.kind === undefined ? PropertyIndexSchema.NO_KIND : undefined;
    const copied: Plan['copied'] = [];
    for (const part of parts.filter(
      (candidate) => candidate.type === 'CONDITION' && candidate.property === undefined
    )) {
      const field = String(part.field);
      if (shape.kind !== undefined && field === shape.kind) {
        if (part.operator !== '=' || kind !== undefined || part.value === null || typeof part.value === 'undefined') {
          refuse(`the kind '${shape.kind}' is given once, as an equals; several kinds at once are not served`);
        }
        kind = String(typeof part.value === 'object' ? (part.value as { _id?: unknown })._id : part.value);
        continue;
      }
      if (!Object.prototype.hasOwnProperty.call(copiedFields, field)) {
        refuse(`a condition on '${field}', a column its index rows do not hold; ${holds}`);
      }
      if (isInstanceOf(part.value, QueryBuilder)) {
        refuse(`a condition on '${field}' whose value is a query; ${holds}, each compared with values`);
      }
      copied.push({
        field: copiedFields[field],
        operator: part.operator,
        value: part.value,
        empty: part.empty === true,
        caseSensitive: part.caseSensitive !== false,
      });
    }
    if (kind === undefined) {
      return refuse(`it gives no kind; the kind '${shape.kind}' is given as an equals at its root`);
    }

    // The groups of OR. One whose every condition, at any depth, is on a column the index rows
    // hold stands on the statement itself, as it was written, on the copies. Any other is a test
    // by the row: each of its branches is one condition on a property.
    const leavesOf = (id: string): any[] => {
      const node: any = qb.graph.node(id);
      return node.type === 'CONDITION'
        ? [node]
        : (qb.graph.successors(id) || []).reduce((all: any[], childId: string) => all.concat(leavesOf(childId)), []);
    };
    const onTheCopies = (id: string): any => {
      const node: any = qb.graph.node(id);
      if (node.type !== 'CONDITION') {
        return { operator: node.operator, children: (qb.graph.successors(id) || []).map(onTheCopies) };
      }
      const field = String(node.field);
      if (!Object.prototype.hasOwnProperty.call(copiedFields, field)) {
        refuse(`a condition on '${field}', a column its index rows do not hold; ${holds}`);
      }
      if (isInstanceOf(node.value, QueryBuilder)) {
        refuse(`a condition on '${field}' whose value is a query; ${holds}, each compared with values`);
      }
      return { field: copiedFields[field], operator: node.operator, value: node.empty ? [] : node.value };
    };
    const copiedGroups: any[] = [];
    const alternatives: any[][] = [];
    for (const group of groups) {
      if (leavesOf(group.id).every((leaf) => leaf.property === undefined)) {
        copiedGroups.push(onTheCopies(group.id));
        continue;
      }
      for (const branch of group.branches) {
        if (branch.type !== 'CONDITION') {
          refuse(
            `a branch of an OR that is itself a group is not served where the group names a property; each branch of such an OR is one condition on a property of '${column}'`
          );
        }
        if (branch.property === undefined) {
          refuse(
            `an OR between a property and '${String(branch.field)}', a column of the row, is not served; each branch of an OR is one condition on a property of '${column}', or every condition of the group is on a column its index rows hold`
          );
        }
      }
      alternatives.push(group.branches);
    }

    // The sort: one, by a property or by an included column; `id` smallest first may follow it.
    const sorts: any[] = parts.filter((part) => part.type === 'SORT').map((part) => part.criteria);
    if (
      sorts.length > 0 &&
      String(sorts[sorts.length - 1].field) === 'id' &&
      sorts[sorts.length - 1].property === undefined
    ) {
      if (sorts[sorts.length - 1].desc) {
        refuse(`a sort by 'id' largest first; the row's id ends every order smallest first`);
      }
      sorts.pop();
    }
    // Given values, taken in turn: of the sorted property itself, or of a first property before
    // the order of a second (`byValues`, then a property's own order).
    const givesValues = (criterion: any): boolean =>
      Array.isArray(criterion?.byValues) && criterion.byValues.length > 0;
    let inTurn: any;
    if (
      sorts.length === 2 &&
      sorts[0].property !== undefined &&
      sorts[1].property !== undefined &&
      givesValues(sorts[0]) &&
      !givesValues(sorts[1])
    ) {
      inTurn = sorts.shift();
    }
    if (sorts.length > 1) {
      refuse(
        `a sort by ${sorts.length + (inTurn ? 1 : 0)} keys; served are one sort by a property, one by an included column behind a condition on a property, and given values of one property followed by the order of another`
      );
    }
    const sort = sorts[0];
    if (givesValues(sort)) {
      if (sort.property === undefined) {
        refuse(
          `a sort by given values of '${String(sort.field)}', a column of the row; given values are of a property`
        );
      }
      inTurn = sort;
    }
    if (inTurn && inTurn.byValues.some((value: unknown) => value === null || value === undefined || value === '')) {
      refuse(
        `a sort by given values of the property '${inTurn.property}' gives values; the rows with no value come last by themselves`
      );
    }
    if (
      sort &&
      sort.property === undefined &&
      !shape.included.some((included) => included.base === String(sort.field))
    ) {
      refuse(`a sort by '${String(sort.field)}', a column its index rows do not hold in their order; ${holds}`);
    }
    const after: unknown[] | undefined = sort && sort.property !== undefined ? sort.after : undefined;
    if (after !== undefined && (!Array.isArray(after) || after.length !== shape.included.length + 2)) {
      refuse(
        `the place its order goes on from holds the property's value in a row, the value of each of the ${shape.included.length} included columns in it, and its id`
      );
    }
    let turns: Plan['turns'];
    if (inTurn) {
      turns = { property: inTurn.property, values: inTurn.byValues };
      if (after !== undefined) {
        if (inTurn !== sort && (!Array.isArray(inTurn.after) || inTurn.after.length !== 1)) {
          refuse(
            `the place an order of two keys goes on from holds, on its first key, the value of the property '${inTurn.property}' in a row`
          );
        }
        turns.tail = { value: inTurn === sort ? after[0] : inTurn.after[0] };
      }
    }

    // The property whose range the read walks, by a rule and never by a guess at counts: the one
    // the sort names; else the first condition under the root's AND that is an equals; else the
    // first condition there. Each other property is tested by the row.
    const conditions = parts.filter((part) => part.type === 'CONDITION' && part.property !== undefined);
    const byAnIncludedColumn = sort !== undefined && sort.property === undefined;
    let ranges: Plan['ranges'];
    if (!(sort && sort.property !== undefined) && conditions.length === 0) {
      // A group of OR is the read's only narrowing by a property. Each of its branches that is an
      // equals is one ordered range of the read index, in the order of an included column: the
      // ranges are merged. Any further group is a test by the row, in every range.
      if (!byAnIncludedColumn) {
        refuse(
          `a group of OR is its only narrowing by a property; it is then read in the order of an included column, which its sort names: each branch is one range of that order, and the ranges are merged`
        );
      }
      const branches = alternatives.shift() as any[];
      for (const branch of branches) {
        if (branch.operator !== '=' || branch.value === null || branch.value === undefined || branch.value === '') {
          refuse(
            `a group of OR that is its only narrowing by a property has an equals on a value in every branch; a branch that is a range has no ordered range to merge`
          );
        }
      }
      ranges = branches.map((branch) => ({ property: branch.property, condition: branch }));
    }
    const drivingName: string = ranges
      ? ranges[0].property
      : sort && sort.property !== undefined
        ? sort.property
        : (conditions.filter((condition) => condition.operator === '=')[0] ?? conditions[0]).property;
    const others: Plan['others'] = [];
    for (const condition of conditions.filter((candidate) => candidate.property !== drivingName)) {
      const standing = others.filter((other) => other.property === condition.property)[0];
      if (standing) {
        standing.conditions.push(condition);
      } else {
        others.push({ property: condition.property, conditions: [condition] });
      }
    }
    let drivingConditions = ranges ? [] : conditions.filter((condition) => condition.property === drivingName);
    // One of several values of the walked property, in the order of an included column: each
    // value is one ordered range of the read index, and the ranges are merged, where one
    // statement of them all would have the database sort every match.
    const several = drivingConditions.length === 1 ? drivingConditions[0] : undefined;
    if (
      byAnIncludedColumn &&
      several &&
      several.operator === 'IN' &&
      Array.isArray(several.value) &&
      several.value.length > 1
    ) {
      ranges = several.value.map((value: unknown) => ({
        property: drivingName,
        condition: { ...several, operator: '=', value },
      }));
      drivingConditions = [];
    }

    const valueDesc = sort && sort.property !== undefined ? !!sort.desc : true;
    const order: OrderPart[] = [];
    if (!sort || sort.property !== undefined) {
      order.push(
        { field: 'empty', desc: false, nullable: false },
        { field: 'textValue', desc: valueDesc, nullable: false },
        { field: 'numberValue', desc: valueDesc, nullable: false },
        { field: 'timeValue', desc: valueDesc, nullable: false }
      );
      for (const included of shape.included) {
        order.push({ field: included.copy, desc: included.desc, nullable: true });
      }
    } else {
      const included = shape.included.filter((candidate) => candidate.base === String(sort.field))[0];
      order.push({ field: included.copy, desc: !!sort.desc, nullable: true });
    }
    order.push({ field: 'rowId', desc: false, nullable: false });

    return {
      tableName: table.name,
      shape,
      kind,
      window,
      property: drivingName,
      drivingConditions,
      ranges,
      turns,
      others,
      alternatives,
      copied,
      copiedGroups,
      matchesNothing: parts.some((part) => part.type === 'CONDITION' && part.empty === true),
      after,
      order,
      index: valueDesc ? shape.readIndexes.down : shape.readIndexes.up ?? shape.readIndexes.down,
    };
  }

  /**
   * The index table's builder for a plan: the kind, the property, the caller's conditions on the
   * copies, the order, the columns of that order, and the index named. The property's own
   * conditions join it once its registered type is read ({@link onAnIndexRow}), and so do the
   * tests of the other properties, by the row ({@link testedByTheRow}); the window is set by the
   * read, round by round.
   */
  private indexBuilder(plan: Plan): QueryBuilder<any> {
    const indexQb = new QueryBuilder<any>(plan.shape.indexTable.name).condition({
      field: 'kind',
      operator: '=',
      value: plan.kind,
    });
    if (!plan.ranges) {
      // A read that merges ranges names a property in each range: see `answered`.
      indexQb.condition({ field: 'property', operator: '=', value: plan.property });
    }
    for (const condition of plan.copied) {
      indexQb.condition(
        {
          field: condition.field,
          operator: condition.operator as any,
          value: condition.empty ? [] : (condition.value as any),
        },
        undefined,
        condition.caseSensitive
      );
    }
    plan.copiedGroups.forEach((group) => this.add(indexQb, group));

    return indexQb
      .select({ fields: plan.order.map((part) => part.field) })
      .sort(plan.order.map((part) => ({ field: part.field, desc: part.desc })))
      .forceIndex(plan.index);
  }

  /**
   * What an index row of one property holds where the caller's conditions on that property hold:
   * conditions on the index table's own columns, all of which stand together. A comparison holds
   * for rows that have a value, and the two typed columns the property does not use stand at their
   * fillers, which keeps every such condition inside one range of the read index. With no
   * condition, every index row of the property, the rows with no value among them.
   *
   * The library's own conditions on the text column are exact: the index rows hold a text folded,
   * the compared text is folded the same way, and the caller's word on case is never copied on.
   */
  private onAnIndexRow(plan: Plan, typed: TypedProperty, conditions: any[]): any[] {
    const { property, type } = typed;
    const column = PropertyIndexRead.VALUE_COLUMNS[type];
    const none = this.values.none();
    const fillers: { [column: string]: unknown } = {
      textValue: none.textValue,
      numberValue: none.numberValue,
      timeValue: none.timeValue.toDate(),
    };
    const pin = (field: string) => ({ field, operator: '=', value: fillers[field] });
    const refuse = (reason: string): never => {
      throw new PropertyReadRefusedError(plan.tableName, plan.shape.column, reason);
    };
    const parts: any[] = Object.keys(fillers)
      .filter((field) => field !== column)
      .map(pin);

    for (const condition of conditions) {
      const operator: string = condition.operator;
      if (type === 'text' && condition.caseSensitive === true) {
        refuse(
          `exact case is asked of the property '${property}'; a property's text is compared without regard to case`
        );
      }

      const noValue = (value: unknown) => value === null || (type === 'text' && value === '');
      const asksNoValue = operator === 'IS NULL' || (operator === '=' && noValue(condition.value));
      const asksAValue =
        operator === 'IS NOT NULL' || ((operator === '<>' || operator === '!=') && noValue(condition.value));
      if (asksNoValue) {
        parts.push({ field: 'empty', operator: '=', value: true }, pin(column));
        continue;
      }

      parts.push({ field: 'empty', operator: '=', value: false });
      if (asksAValue) {
        continue;
      }

      const compared = (raw: unknown) => this.compared(typed, raw, refuse);
      switch (operator) {
        case '=':
        case '<>':
        case '!=':
        case '<':
        case '>':
        case '<=':
        case '>=':
          parts.push({ field: column, operator, value: compared(condition.value) });
          break;
        case 'IN':
        case 'NOT IN':
          parts.push({
            field: column,
            operator,
            value: condition.empty ? [] : (condition.value as unknown[]).map(compared),
          });
          break;
        case 'BETWEEN':
          if (!Array.isArray(condition.value) || condition.value.length !== 2) {
            refuse(`BETWEEN on the property '${property}' is given two values`);
          }
          parts.push({ field: column, operator: 'BETWEEN', value: condition.value.map(compared) });
          break;
        case 'LIKE':
        case 'NOT LIKE':
          parts.push(...this.startingWith(typed, column, operator === 'NOT LIKE', condition.value, refuse));
          break;
        default:
          refuse(`'${operator}' on the property '${property}' is not served`);
      }
    }

    return parts;
  }

  /**
   * `LIKE` on a text property, read by LIKE's own rules: a pattern whose one wildcard is a `%` at
   * its end is "starts with", written as a range of the folded text; one with no wildcard is an
   * equals; a wildcard a backslash escapes is a letter. Any other wildcard is refused by name.
   */
  private startingWith(
    typed: TypedProperty,
    column: string,
    negated: boolean,
    pattern: unknown,
    refuse: (reason: string) => never
  ): any[] {
    if (typed.type !== 'text' || typeof pattern !== 'string') {
      refuse(`LIKE on the property '${typed.property}' compares a text property with a text`);
    }

    let letters = '';
    let startsWith = false;
    const text = pattern as string;
    for (let i = 0; i < text.length; i++) {
      const character = text[i];
      if (character === '\\' && i + 1 < text.length) {
        letters += text[++i];
      } else if (character === '%' && i === text.length - 1) {
        startsWith = true;
      } else if (character === '%' || character === '_') {
        refuse(
          `LIKE '${text}' on the property '${typed.property}': a text that starts with given letters is served (one '%', at the end); a text that contains is not`
        );
      } else {
        letters += character;
      }
    }

    const from = this.compared(typed, letters, refuse) as string;
    if (!startsWith) {
      return [{ field: column, operator: negated ? '<>' : '=', value: from }];
    }
    if (from === '') {
      // Every text starts with no letters: the rows that have a value, which the flag already says.
      return negated ? [{ field: column, operator: 'IN', value: [] }] : [];
    }

    // The first text past every text that starts with `from`: its last code point made the next one.
    const points = Array.from(from);
    const last = (points.pop() as string).codePointAt(0) as number;
    const next = last + 1 === 0xd800 ? 0xe000 : last + 1;
    const to = next > 0x10ffff ? undefined : points.join('') + String.fromCodePoint(next);
    const before = { field: column, operator: '<', value: from };
    const fromOn = { field: column, operator: '>=', value: from };
    if (negated) {
      return [{ operator: 'OR', children: to === undefined ? [before] : [before, { ...fromOn, value: to }] }];
    }
    return to === undefined ? [fromOn] : [fromOn, { field: column, operator: '<', value: to }];
  }

  /**
   * A value a caller compares a property with, as the index row's typed column holds it, by the
   * one reading the keeper writes by. A text is folded; one that folds to the column's width or
   * more is refused, since the column holds a cut text past that.
   */
  private compared(typed: TypedProperty, raw: unknown, refuse: (reason: string) => never): string | number | Date {
    const { property, type } = typed;
    if (type === 'text') {
      if (typeof raw !== 'string') {
        return refuse(`the text property '${property}' is compared with a text`);
      }
      if (Array.from(this.values.foldWhole(raw)).length >= PropertyIndexSchema.TEXT_WIDTH) {
        return refuse(
          `the text the property '${property}' is compared with folds to ${PropertyIndexSchema.TEXT_WIDTH} characters or more; an index row holds a text cut to that width`
        );
      }
      return this.values.fold(raw);
    }

    if (type === 'number') {
      if (typeof raw !== 'number' || !Number.isFinite(raw)) {
        return refuse(`the number property '${property}' is compared with a number`);
      }
      return raw;
    }

    const written =
      raw instanceof Date
        ? raw.toISOString()
        : raw !== null &&
            typeof raw === 'object' &&
            typeof (raw as { toISOString?: unknown }).toISOString === 'function'
          ? (raw as { toISOString: () => string }).toISOString()
          : raw;
    const value = this.values.of('time', written);
    if (value.empty) {
      return refuse(
        `the time property '${property}' is compared with a day written YYYY-MM-DD, an instant in the ISO form or a date`
      );
    }
    return value.timeValue.toDate();
  }

  /**
   * The index table's own rule, run on the index builder as the caller, and what then says whose
   * rows are read. Nothing is sent here.
   *
   * The leading column is the first column of the table's kind that the keeper copies from the
   * row: the read index is sought by it. What the rule added is read by a look at the builder's
   * parts before and after, so a group is seen as what it is:
   * - one value on the leading column: it leads, written as an equals; several at once are
   *   refused by name;
   * - a query: ONE REFUSAL BY NAME for every part the rule added that holds a query, unless it is
   *   the one form the read asks first ({@link askedFirst}) and the only such part: a condition
   *   directly under the root, on the leading column, an IN of a query the running code made that
   *   selects one column and otherwise says only which rows, with no query transform on either
   *   column (the phase that applies one has run by then, so what the read writes on those columns
   *   is never transformed). The read must then name values on that column itself, so the rule's
   *   query is never asked about rows the read did not name;
   * - nothing on it: the caller's own values on that column lead as they came;
   * - a question in two steps, anywhere: refused by name. The copies made of this builder for a
   *   read's ranges and turns ({@link copyOf}) carry conditions and groups alone.
   * A value given once is written as an equals, so the read index is sought by it as one range.
   * Where neither the rule nor the caller gives a value, the read is refused by name.
   */
  private async ruled(plan: Plan, indexQb: QueryBuilder<any>): Promise<Ruled> {
    const refuse = (reason: string): never => {
      throw new PropertyReadRefusedError(plan.tableName, plan.shape.column, reason);
    };
    const partIds = (): string[] => indexQb.graph.successors(indexQb.rootId) || [];
    const before = partIds();
    await this.runtime.addColumnQueries(plan.shape.indexTable, indexQb);
    const added = partIds().filter((id) => !before.includes(id));

    // The caller's own was refused before ({@link planned}), so one that stands here is the rule's.
    if (this.holdsAQuestionInTwoSteps(indexQb)) {
      refuse(`the rule of its index table adds a question in two steps (a CASE), which is not served`);
    }

    const lead = plan.shape.scoping.length > 0 ? plan.shape.scoping[0] : undefined;
    const withAQuery = added.filter((id) => this.holdsAQuery(indexQb, id));
    if (
      withAQuery.length > 1 ||
      (withAQuery.length === 1 && !(lead && this.isAskedFirst(indexQb, withAQuery[0], lead.derived)))
    ) {
      refuse(
        `the rule of its index table adds a query in a form that is not served: served is one condition at the root on the column that leads its index rows, an IN of a query that selects one column and otherwise says only which rows, with no query transform on either column`
      );
    }
    if (!lead) {
      return { callers: [] };
    }

    const onTheLead = (ids: string[]) =>
      ids.filter((id) => {
        const node: any = indexQb.graph.node(id);
        return node.type === 'CONDITION' && String(node.field) === lead.derived;
      });
    const callers = onTheLead(before);
    const theRules = onTheLead(added).filter((id) => !withAQuery.includes(id));
    if (callers.length === 0 && (theRules.length === 0 || withAQuery.length === 1)) {
      refuse(
        `nothing says whose rows are read: a condition at its root gives '${lead.base}' as an equals or as a list of values, or the rule of its index table adds one value for it`
      );
    }

    for (const id of [...theRules, ...callers]) {
      const node: any = indexQb.graph.node(id);
      if (node.empty) {
        continue;
      }
      if (node.operator !== '=' && node.operator !== 'IN') {
        refuse(`'${lead.base}' is given as an equals or as a list of values`);
      }
      const values: unknown[] = Array.isArray(node.value) ? node.value : [node.value];
      if (theRules.includes(id) && values.length > 1) {
        refuse(`the rule of its index table gives several values for '${lead.derived}' at once, which is not served`);
      }
      if (values.length === 1) {
        indexQb.replaceCondition(
          id,
          { field: node.field, operator: '=', value: values[0] as any },
          node.caseSensitive !== false
        );
      }
    }

    return { query: withAQuery[0], callers };
  }

  /**
   * The rule's query, asked first. Where the rule added none there is nothing to ask, and what
   * {@link ruled} left leads. False where nothing can be answered: nothing more is then sent.
   *
   * `x IN (a query of f) AND x IN (the read's values)` names the same rows as `x IN (the values
   * that query answers once it also asks f IN (the read's values))`. So:
   * 1. the caller's own conditions on the leading column are added to the rule's own builder, on
   *    the one column it selects, and that builder is sent alone, as the system: it asks only
   *    about the values the read named;
   * 2. the values it answers, each once, are ALWAYS written where the rule's condition stood,
   *    through the builder's own normalization: one as an equals, several as a list, none as a
   *    condition that matches nothing. The index builder is bounded by what it holds, whatever
   *    its caller then does;
   * 3. the caller's own conditions on that column leave the index builder, with their open
   *    places: the answer holds them.
   */
  private async askedFirst(
    plan: Plan,
    indexQb: QueryBuilder<any>,
    rule: Ruled,
    send: PropertyIndexReadStatements
  ): Promise<boolean> {
    if (rule.query === undefined) {
      return true;
    }

    const ruleQb: QueryBuilder<any> = (indexQb.graph.node(rule.query) as any).value;
    const selected = this.oneSelectedField(ruleQb) as string;
    for (const id of rule.callers) {
      const own: any = indexQb.graph.node(id);
      ruleQb.condition(
        { field: selected, operator: own.operator, value: own.value },
        undefined,
        own.caseSensitive !== false
      );
    }

    const ruleTable = this.runtime.getTable(ruleQb.tableName);
    const storedName: string = (ruleTable.columns as any)[selected].name;
    const answered: unknown[] = [];
    for (const row of await send.systemRawRows(ruleTable, ruleQb)) {
      const value = row[storedName];
      if (value !== null && value !== undefined && !answered.includes(value)) {
        answered.push(value);
      }
    }

    indexQb.replaceCondition(rule.query, {
      field: plan.shape.scoping[0].derived,
      operator: answered.length === 1 ? '=' : 'IN',
      value: (answered.length === 1 ? answered[0] : answered) as any,
    });
    for (const id of rule.callers) {
      indexQb.removeRootCondition(id);
    }

    return !this.matchesNothing(indexQb);
  }

  /**
   * The type each property the plan names is registered with for its kind, read in one statement;
   * refused by a typed error for the first one that is not registered, or does not stand.
   */
  private async registeredTypes(
    plan: Plan,
    send: PropertyIndexReadStatements
  ): Promise<{ [property: string]: PropertyIndexType }> {
    const { shape, kind } = plan;
    const named: string[] = [];
    for (const property of [
      plan.property,
      ...(plan.turns ? [plan.turns.property] : []),
      ...(plan.ranges ?? []).map((range) => range.property),
      ...plan.others.map((other) => other.property),
      ...plan.alternatives.reduce((all, branches) => all.concat(branches), []).map((branch) => branch.property),
    ]) {
      if (!named.includes(property)) {
        named.push(property);
      }
    }
    const registered: IndexedProperty[] = await send.systemRows(
      shape.propertiesTable,
      new QueryBuilder<IndexedProperty>(shape.propertiesTable.name)
        .condition({ field: 'kind', operator: '=', value: kind })
        .condition({ field: 'property', operator: 'IN', value: named as any })
    );
    const types: { [property: string]: PropertyIndexType } = {};
    for (const property of named) {
      const found = registered.filter((candidate) => candidate.property === property)[0];
      if (!found || found.state === 'removing') {
        throw new PropertyNotIndexedError(plan.tableName, shape.column, kind, property);
      }
      if (found.state !== 'standing') {
        throw new PropertyIndexNotStandingError(plan.tableName, shape.column, kind, property);
      }
      types[property] = found.propertyType;
    }

    return types;
  }

  /**
   * A test of a property by the row, as a query of the index table that answers the ids of the
   * rows that pass it: the statement keeps an index row where its row's id is among them. It
   * carries, itself, the values that lead the statement (after the rule's query is answered,
   * never a query) and the kind.
   *
   * HOW IT IS READ is said here, in one expression, and nowhere else:
   * - in a walk of turns of another property ({@link testsAreReadOnce}), ONCE: through the read
   *   index, whose first columns are this query's own conditions (the leading values, the kind,
   *   the property, the flag, the value), and the query says of itself that it is matched by one
   *   read of each side. The statement that holds it then says so in its driver's own words
   *   (`QueryBuilder.oneReadOfEachSide`). The two never part: read through the read index and
   *   asked again for every index row of the statement, it would read its whole range each time;
   * - in every other walk, by the row: through the index by the row, sought once for each index
   *   row of the statement.
   *
   * @param test what an index row of the tested property holds: conditions that stand together
   */
  private testedByTheRow(plan: Plan, indexQb: QueryBuilder<any>, test: any[]): QueryBuilder<any> {
    const inner = new QueryBuilder<any>(plan.shape.indexTable.name).select({ fields: ['rowId'] });
    if (plan.shape.scoping.length > 0) {
      const lead = plan.shape.scoping[0].derived;
      for (const id of indexQb.graph.successors(indexQb.rootId) || []) {
        const node: any = indexQb.graph.node(id);
        if (node.type === 'CONDITION' && String(node.field) === lead) {
          inner.condition(
            { field: lead, operator: node.operator, value: node.value },
            undefined,
            node.caseSensitive !== false
          );
        }
      }
    }
    inner.condition({ field: 'kind', operator: '=', value: plan.kind });
    test.forEach((part) => this.add(inner, part));
    return this.testsAreReadOnce(plan)
      ? inner.forceIndex(plan.shape.readIndexes.down).oneReadOfEachSide()
      : inner.forceIndex(plan.shape.rowIndex);
  }

  /**
   * Whether a plan's tests by the row are each read once ({@link testedByTheRow}): in a walk of
   * turns of another property, where a turn's test is asked of every index row the statement
   * reads. It is said of the plan, so that every test inside one statement is read the same way:
   * what a statement says at its start holds for each query inside it.
   */
  private testsAreReadOnce(plan: Plan): boolean {
    return plan.turns !== undefined && plan.turns.property !== plan.property;
  }

  /**
   * The turns of a sort by given values (`Plan.turns`): what an index row of that property holds
   * in each turn, in the order the turns are read: one turn for each given value, each value
   * once; then the rows of any other value; then the rows with none. `first` is the turn a later
   * window starts in: the one the tail row of the window before stands in, by the one reading of
   * a property's value that the keeper writes by.
   */
  private inTurn(plan: Plan, typed: TypedProperty): { tests: any[][]; first: number } {
    const refuse = (reason: string): never => {
      throw new PropertyReadRefusedError(plan.tableName, plan.shape.column, reason);
    };
    const { values, tail } = plan.turns as NonNullable<Plan['turns']>;
    const keyOf = (value: unknown): unknown => (value instanceof Date ? value.getTime() : value);
    const given: unknown[] = [];
    const keys: unknown[] = [];
    for (const value of values) {
      const key = keyOf(this.compared(typed, value, refuse));
      if (!keys.includes(key)) {
        keys.push(key);
        given.push(value);
      }
    }
    const ofOne = (condition: { operator: string; value?: unknown }) =>
      this.onAnIndexRow(plan, typed, [{ ...condition, property: typed.property, caseSensitive: false }]);
    const tests: any[][] = [
      ...given.map((value) => ofOne({ operator: '=', value })),
      ofOne({ operator: 'NOT IN', value: given }),
      ofOne({ operator: 'IS NULL' }),
    ];

    let first = 0;
    if (tail) {
      const held = this.values.of(typed.type, tail.value);
      const heldKey =
        typed.type === 'text' ? held.textValue : typed.type === 'number' ? held.numberValue : held.timeValue.valueOf();
      first = held.empty ? given.length + 1 : keys.includes(heldKey) ? keys.indexOf(heldKey) : given.length;
    }
    return { tests, first };
  }

  /** Adds a condition, a group of them or a question in two steps under a builder's root; the library's own conditions are exact. */
  private add(qb: QueryBuilder<any>, part: any): void {
    if (part.when) {
      qb.caseWhen(part);
    } else if (part.children) {
      qb.logicalGroup(part.operator, part.children);
    } else {
      qb.condition(part);
    }
  }

  /**
   * A builder of the index table that holds what another holds under its root, part for part,
   * but for its window: one statement for each range of a read that merges ranges. The values of
   * its conditions are the other's own, a query inside it among them: nothing writes to them.
   * A question in two steps is no part it is ever handed: a caller's and a rule's are refused by
   * name ({@link planned}, {@link ruled}), and the read's own is written after the copies are made
   * ({@link walked}).
   */
  private copyOf(indexQb: QueryBuilder<any>): QueryBuilder<any> {
    const copy = new QueryBuilder<any>(indexQb.tableName);
    const described = (id: string): any => {
      const node: any = indexQb.graph.node(id);
      return node.type === 'LOGICAL'
        ? { operator: node.operator, children: (indexQb.graph.successors(id) || []).map(described) }
        : { field: node.field, operator: node.operator, value: node.empty ? [] : node.value };
    };
    for (const id of indexQb.graph.successors(indexQb.rootId) || []) {
      const node: any = indexQb.graph.node(id);
      if (node.type === 'CONDITION') {
        copy.condition(described(id), undefined, node.caseSensitive !== false);
      } else if (node.type === 'LOGICAL') {
        copy.logicalGroup(node.operator, described(id).children);
      } else if (node.type === 'SELECT') {
        copy.select({ fields: node.fields });
      } else if (node.type === 'SORT') {
        copy.sort([node.criteria]);
      } else if (node.type === 'FORCE_INDEX') {
        copy.forceIndex(node.name);
      }
    }
    // The index table's rule was run on the builder this one is made from; it is not run again.
    copy.columnTransformsApplied = indexQb.columnTransformsApplied;
    return copy;
  }

  /**
   * The index rows of several ranges as one list in the order they were each read in, a row once:
   * a row that stands in more than one range holds the same place in each, since the columns of
   * the order are copies of one row.
   */
  private merged(order: OrderPart[], ranges: PropertyIndexRow[][]): PropertyIndexRow[] {
    const stored = (value: unknown): unknown =>
      value !== null && typeof value === 'object' && typeof (value as { toDate?: unknown }).toDate === 'function'
        ? (value as { toDate: () => Date }).toDate().getTime()
        : value instanceof Date
          ? value.getTime()
          : value ?? null;
    // As the database orders a column: nothing held first, a text by its code points.
    const compared = (a: unknown, b: unknown): number => {
      if (a === null || b === null) {
        return a === b ? 0 : a === null ? -1 : 1;
      }
      if (typeof a === 'string' && typeof b === 'string') {
        const [pointsOfA, pointsOfB] = [Array.from(a), Array.from(b)];
        for (let i = 0; i < pointsOfA.length && i < pointsOfB.length; i++) {
          const difference = (pointsOfA[i].codePointAt(0) as number) - (pointsOfB[i].codePointAt(0) as number);
          if (difference !== 0) {
            return difference;
          }
        }
        return pointsOfA.length - pointsOfB.length;
      }
      return (a as number) < (b as number) ? -1 : (a as number) > (b as number) ? 1 : 0;
    };
    const inOrder = (a: any, b: any): number => {
      for (const part of order) {
        const difference = compared(stored(a[part.field]), stored(b[part.field]));
        if (difference !== 0) {
          return part.desc ? -difference : difference;
        }
      }
      return 0;
    };

    const seen: { [rowId: string]: true } = {};
    const once: PropertyIndexRow[] = [];
    for (const indexRow of ranges.reduce((all, rows) => all.concat(rows), [] as PropertyIndexRow[])) {
      if (!seen[indexRow.rowId]) {
        seen[indexRow.rowId] = true;
        once.push(indexRow);
      }
    }
    return once.sort(inOrder);
  }

  /**
   * Whether a part the rule added is the one form of a query the read asks first: see
   * {@link ruled}. Worded on what a builder holds: it names no kind and no table.
   */
  private isAskedFirst(indexQb: QueryBuilder<any>, partId: string, lead: string): boolean {
    const node: any = indexQb.graph.node(partId);
    if (node?.type !== 'CONDITION' || String(node.field) !== lead || node.operator !== 'IN') {
      return false;
    }
    if (!isInstanceOf(node.value, QueryBuilder) || !QueryBuilder.isTheCodesOwn(node.value)) {
      return false;
    }

    const ruleQb: QueryBuilder<any> = node.value;
    const selected = this.oneSelectedField(ruleQb);
    return (
      selected !== undefined &&
      !this.hasAQueryTransform(indexQb.tableName, lead) &&
      !this.hasAQueryTransform(ruleQb.tableName, selected)
    );
  }

  /** The one column a query selects, where it selects one and otherwise says only which rows; undefined for any other query. */
  private oneSelectedField(qb: QueryBuilder<any>): string | undefined {
    const parts: any[] = (qb.graph.successors(qb.rootId) || []).map((id: string) => qb.graph.node(id));
    const selects = parts.filter((part) => part.type === 'SELECT');
    const saysOnlyWhichRows = parts.every((part) => ['SELECT', 'CONDITION', 'LOGICAL'].includes(part.type));
    return saysOnlyWhichRows &&
      selects.length === 1 &&
      Array.isArray(selects[0].fields) &&
      selects[0].fields.length === 1
      ? String(selects[0].fields[0])
      : undefined;
  }

  /** Whether a column of a table carries a query transform. */
  private hasAQueryTransform(tableName: string, columnPropertyName: string): boolean {
    const column = (this.runtime.getTable(tableName).columns as any)[columnPropertyName];
    return column?.queryTransform !== undefined;
  }

  /** Whether a builder's root holds a condition that matches nothing: a list that is empty. No statement is sent for one. */
  private matchesNothing(qb: QueryBuilder<any>): boolean {
    return (qb.graph.successors(qb.rootId) || []).some((id: string) => {
      const node: any = qb.graph.node(id);
      return node?.type === 'CONDITION' && node.empty === true;
    });
  }

  /**
   * A row's place in the order of a read's index rows, from what the row itself held
   * (`PropertySort.after`): its index row of the walked property holds exactly this, since the
   * property's value is read here by the one reading the keeper writes by, and the included
   * columns' copies are the row's own values. A row with no value for the property has a place
   * too, among the rows with none.
   */
  private placeOf(plan: Plan, typed: TypedProperty, after: unknown[]): { [field: string]: unknown } {
    const value = this.values.of(typed.type, after[0]);
    const place: { [field: string]: unknown } = {
      empty: value.empty,
      textValue: value.textValue,
      numberValue: value.numberValue,
      timeValue: value.timeValue,
      rowId: after[after.length - 1],
    };
    plan.shape.included.forEach((included, index) => {
      place[included.copy] = after[index + 1];
    });
    return place;
  }

  /**
   * What a statement of the index table gains to go on past an index row, in an order: the parts
   * that a later window, a turn that starts at a place and the next window of index rows inside
   * one read each add under its root. {@link past} alone would be one alternative for each part of
   * the order, and each alternative a range of its own for the database to seek, for every leading
   * value the statement names. Here it is two things:
   *
   * - ONE CONDITION THE DATABASE CAN START ITS READ BY: the lines from that row's value on. Where
   *   the order begins with the flag of no value, the lines with no value stand past every line
   *   with one, so they are named beside it.
   * - A QUESTION IN TWO STEPS, asked of each line read: a line that holds the row's own value is
   *   asked the rest of the place (the included columns' copies, the row's id). Any other line
   *   that the condition let through stands past the row by its value alone.
   *
   * `valueColumn` is the column of the walked property's own type. The two other value columns
   * are held to their fillers by the statement itself ({@link onAnIndexRow}), so they decide
   * nothing. A line with no value holds a filler in `valueColumn` too, which a line with a value
   * may also hold: such a line is never judged by that column alone.
   */
  private onward(order: OrderPart[], valueColumn: string, indexRow: any): any[] {
    if (order[0].field !== 'empty') {
      return this.fromItsFirstPartOn(order, indexRow);
    }

    // A walk by a property's value: the flag, the three value columns, the included copies, the row's id.
    const rest = order.filter(
      (part) => !['empty', ...Object.values(PropertyIndexRead.VALUE_COLUMNS)].includes(part.field)
    );
    const noValue = { field: 'empty', operator: '=', value: true };
    if (indexRow.empty === true) {
      // Past a line with no value stand only lines with none, by the rest of the order.
      return [noValue, ...this.fromItsFirstPartOn(rest, indexRow)];
    }

    const value = this.stored(indexRow[valueColumn]);
    const largestFirst = order.filter((part) => part.field === valueColumn)[0].desc;
    return [
      {
        operator: 'OR',
        children: [
          noValue,
          {
            operator: 'AND',
            children: [
              { field: 'empty', operator: '=', value: false },
              { field: valueColumn, operator: largestFirst ? '<=' : '>=', value },
            ],
          },
        ],
      },
      {
        when: { field: valueColumn, operator: '=', value },
        then: { operator: 'OR', children: [noValue, ...this.past(rest, indexRow)] },
        otherwise: true,
      },
    ];
  }

  /**
   * {@link onward} for an order whose first part decides: the lines from the row's value of that
   * part on, and, of a line that holds the same value there, the rest of the order. The row's id
   * ends every order: a line is past it or is not, and nothing is left to ask.
   */
  private fromItsFirstPartOn(parts: OrderPart[], indexRow: any): any[] {
    const [first, ...others] = parts;
    if (others.length === 0) {
      return this.past([first], indexRow);
    }

    const value = this.stored(indexRow[first.field]);
    const holdsNothing = { field: first.field, operator: 'IS NULL' };
    const from: any[] = [];
    if (value === null) {
      // What holds nothing stands last in a part read largest first, and first in one read smallest first.
      if (first.desc) {
        from.push(holdsNothing);
      }
    } else if (first.desc) {
      const atOrPast = { field: first.field, operator: '<=', value };
      from.push(first.nullable ? { operator: 'OR', children: [atOrPast, holdsNothing] } : atOrPast);
    } else {
      from.push({ field: first.field, operator: '>=', value });
    }

    return [
      ...from,
      {
        when: value === null ? holdsNothing : { field: first.field, operator: '=', value },
        then: { operator: 'OR', children: this.past(others, indexRow) },
        otherwise: true,
      },
    ];
  }

  /** A value as a condition compares it: a time as a date, and what is not held as null. */
  private stored(value: unknown): unknown {
    return value !== null && typeof value === 'object' && typeof (value as { toDate?: unknown }).toDate === 'function'
      ? (value as { toDate: () => Date }).toDate()
      : value ?? null;
  }

  /**
   * The conditions that say "past this index row" in an order: one disjunct for each part of the
   * order, equal on every earlier part and strictly past on this one. A copy that holds nothing
   * stands first in a part read smallest first and last in one read largest first.
   */
  private past(order: OrderPart[], indexRow: any): any[] {
    const stored = (value: unknown): unknown => this.stored(value);
    const disjuncts: any[] = [];
    order.forEach((part, index) => {
      const value = stored(indexRow[part.field]);
      let past: any;
      if (value === null) {
        if (part.desc) {
          return;
        }
        past = { field: part.field, operator: 'IS NOT NULL' };
      } else {
        const beyond = { field: part.field, operator: part.desc ? '<' : '>', value };
        past =
          part.desc && part.nullable
            ? { operator: 'OR', children: [beyond, { field: part.field, operator: 'IS NULL' }] }
            : beyond;
      }

      const equals = order.slice(0, index).map((earlier) => {
        const earlierValue = stored(indexRow[earlier.field]);
        return earlierValue === null
          ? { field: earlier.field, operator: 'IS NULL' }
          : { field: earlier.field, operator: '=', value: earlierValue };
      });
      disjuncts.push(index === 0 ? past : { operator: 'AND', children: [...equals, past] });
    });
    return disjuncts;
  }

  /** Whether a part of a builder, at any depth, is a condition whose value is a query. */
  private holdsAQuery(qb: QueryBuilder<any>, partId: string): boolean {
    const node: any = qb.graph.node(partId);
    if (node?.type === 'CONDITION') {
      return isInstanceOf(node.value, QueryBuilder);
    }

    return (qb.graph.successors(partId) || []).some((childId: string) => this.holdsAQuery(qb, childId));
  }

  /** Whether a builder holds a question in two steps, at any depth. */
  private holdsAQuestionInTwoSteps(qb: QueryBuilder<any>): boolean {
    return qb.graph.nodes().some((id: string) => (qb.graph.node(id) as any)?.type === 'CASE_WHEN');
  }

  /** The ids of the parts `add` puts under a builder's root. */
  private addedParts(qb: QueryBuilder<any>, add: () => void): string[] {
    const before: string[] = qb.graph.successors(qb.rootId) || [];
    add();
    return (qb.graph.successors(qb.rootId) || []).filter((id: string) => !before.includes(id));
  }

  /** Takes a part and everything under it out of a builder. */
  private removePart(qb: QueryBuilder<any>, partId: string): void {
    for (const childId of (qb.graph.successors(partId) || []).slice()) {
      this.removePart(qb, childId);
    }
    qb.graph.removeNode(partId);
    qb.currentContextIds = qb.currentContextIds.filter((id) => id !== partId);
  }

  /** The column of the first property a group names, for a refusal's name; the empty text where none does. */
  private fieldOfAGroupsProperty(qb: QueryBuilder<any>): string {
    for (const id of qb.graph.nodes()) {
      const node: any = qb.graph.node(id);
      if (node?.property !== undefined) {
        return String(node.field);
      }
    }

    return '';
  }
}
