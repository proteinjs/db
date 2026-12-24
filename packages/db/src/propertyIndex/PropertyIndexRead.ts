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

/** What a read by a property is handed of the `Db` that runs it. */
export type PropertyIndexReadRuntime = {
  /** The caller's own read of a table's rows, with that table's column queries and the caller's read options. */
  rows: (table: Table<any>, qb: QueryBuilder<any>, options?: any) => Promise<any[]>;
  /** A read of a table the library made, as the system, on the caller's transaction context. */
  systemRows: (table: Table<any>, qb: QueryBuilder<any>) => Promise<any[]>;
  /** A table's own column queries, added to a builder as the caller. */
  addColumnQueries: (table: Table<any>, qb: QueryBuilder<any>) => Promise<void>;
};

/** One part of the order a read's index rows are read in, in the index table's own terms. */
type OrderPart = { field: string; desc: boolean; nullable: boolean };

/** What a read by a property was planned as, before any statement of the index table is written. */
type Plan = {
  /** The declaring table's name, for a refusal's words. */
  tableName: string;
  shape: PropertyIndexShape;
  /** The kind the read names, as the index table holds it. */
  kind: string;
  /** How many rows the caller's window asks for. */
  window: number;
  /** The property whose range the read walks, with its registered type. */
  driving: { property: string; type: PropertyIndexType };
  /** The caller's conditions on the driving property. */
  drivingConditions: any[];
  /** The caller's conditions on columns of the row that the index rows hold, by the index table's property. */
  copied: { field: string; operator: string; value: unknown; empty: boolean; caseSensitive: boolean }[];
  order: OrderPart[];
  /** The name of the read index the statement names. */
  index: string;
};

/**
 * A read of rows by a property of a column's JSON value (`ColumnOptions.propertyIndex`): a builder
 * whose condition or sort names a `property`, handed to `Db.query`, `Db.get` or the pager.
 *
 * THE INDEX ROWS ANSWER WHICH ROWS AND IN WHAT ORDER; THE TABLE ANSWERS THE ROWS THEMSELVES AND WHO
 * MAY READ THEM. For one window the read sends, in order:
 *
 * 1. the properties table's rows of the properties named, as the system: a property nobody added,
 *    and one whose index rows do not stand yet, are each refused by a typed error;
 * 2. the index table's statement, as the system: a window of row ids in the order asked, through
 *    the read index it names, bounded by the index table's own rule, which is run on its builder
 *    as the caller first (the index table is a table of the declaring table's kind);
 * 3. the rows of those ids through the caller's own read of the table, so the table's auth block,
 *    every column's query and the caller's read options stand on every row answered.
 *
 * The rows come back in the index rows' order. Where the caller's read answers fewer rows than ids
 * were read and the window of index rows was full, the next window of index rows is read from the
 * last one's place, twice as long, until the caller's window is full or the index rows end: an
 * answer shorter than its window means the list ended.
 *
 * What is not served is refused by name before any statement is sent
 * ({@link PropertyReadRefusedError}); nothing is ever scanned in its place.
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
    const plan = await this.planned(table, qb, oneRow);
    const indexQb = this.indexBuilder(plan);
    if (!(await this.led(table, plan, indexQb))) {
      return [];
    }

    const answered: T[] = [];
    let limit = plan.window;
    let placeId: string | undefined;
    for (;;) {
      indexQb.paginate({ start: 0, end: limit });
      const indexRows: PropertyIndexRow[] = await this.runtime.systemRows(plan.shape.indexTable, indexQb);
      const ids = indexRows.map((indexRow) => indexRow.rowId);
      if (ids.length > 0) {
        const rows: any[] = await this.runtime.rows(
          table,
          new QueryBuilder<any>(table.name).condition({ field: 'id', operator: 'IN', value: ids }),
          options
        );
        const byId: { [id: string]: any } = {};
        for (const row of rows) {
          byId[row.id] = row;
        }
        for (const id of ids) {
          if (byId[id] && answered.length < plan.window) {
            answered.push(byId[id]);
          }
        }
      }

      if (answered.length >= plan.window || indexRows.length < limit) {
        return answered;
      }

      // The caller's read answered fewer rows than ids were read: the next window of index rows, from the last one's place.
      if (placeId !== undefined) {
        this.removePart(indexQb, placeId);
      }
      placeId = this.addedPart(indexQb, () =>
        indexQb.or(this.past(plan.order, indexRows[indexRows.length - 1]) as any)
      );
      limit = limit * 2;
    }
  }

  /** What `qb` asks, read off its parts; every refusal by name is thrown here, before any statement of the index table. */
  private async planned(table: Table<any>, qb: QueryBuilder<any>, oneRow: boolean): Promise<Plan> {
    const parts: any[] = (qb.graph.successors(qb.rootId) || []).map((id: string) => qb.graph.node(id));
    const propertyParts = [
      ...parts.filter((part) => part.type === 'CONDITION' && part.property !== undefined),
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
    const served = `a read by a property gives the kind as an equals, conditions and one sort on properties of '${column}' and on the columns its index rows hold, and a window that starts at its first row`;
    for (const part of parts) {
      if (part.type === 'LOGICAL') {
        refuse(`a group of conditions is not served; ${served}`);
      }
      if (['SELECT', 'AGGREGATE', 'GROUP_BY', 'TIME_BUCKET', 'THROUGH_INDEX'].includes(part.type)) {
        refuse(`a select, an aggregate, a group-by, a time bucket or a named index is not served; ${served}`);
      }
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
    if (sorts.length > 1) {
      refuse(
        `a sort by ${sorts.length} keys; one sort by a property, or by an included column behind a condition on a property, is served`
      );
    }
    const sort = sorts[0];
    if (sort && sort.byValues && sort.byValues.length > 0) {
      refuse(`a sort by given values; one sort by a property's own order is served`);
    }
    if (
      sort &&
      sort.property === undefined &&
      !shape.included.some((included) => included.base === String(sort.field))
    ) {
      refuse(`a sort by '${String(sort.field)}', a column its index rows do not hold in their order; ${holds}`);
    }

    // The driving property: the one the sort names; else the first condition that is an equals; else the first condition.
    const conditions = parts.filter((part) => part.type === 'CONDITION' && part.property !== undefined);
    const drivingName: string =
      sort && sort.property !== undefined
        ? sort.property
        : (conditions.filter((condition) => condition.operator === '=')[0] ?? conditions[0]).property;
    const others = conditions.filter((condition) => condition.property !== drivingName);
    if (others.length > 0) {
      refuse(`conditions on more than one property ('${drivingName}' and '${others[0].property}') are not served`);
    }

    const type = await this.registeredType(table, shape, kind, drivingName);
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
      driving: { property: drivingName, type },
      drivingConditions: conditions,
      copied,
      order,
      index: valueDesc ? shape.readIndexes.down : shape.readIndexes.up ?? shape.readIndexes.down,
    };
  }

  /**
   * The index table's builder for a plan: the kind, the driving property with its pins, the
   * caller's conditions on the copies, the order, the columns of that order, and the index named.
   * The window is set by the read, round by round.
   */
  private indexBuilder(plan: Plan): QueryBuilder<any> {
    const indexQb = new QueryBuilder<any>(plan.shape.indexTable.name)
      .condition({ field: 'kind', operator: '=', value: plan.kind })
      .condition({ field: 'property', operator: '=', value: plan.driving.property });
    this.addDriving(plan, indexQb);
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

    return indexQb
      .select({ fields: plan.order.map((part) => part.field) })
      .sort(plan.order.map((part) => ({ field: part.field, desc: part.desc })))
      .throughIndex(plan.index);
  }

  /**
   * The driving property's conditions, on its typed column. A comparison holds for rows that have
   * a value, and the two typed columns the property does not use stand at their fillers, which
   * keeps every such condition inside one range of the read index. A read with no condition on the
   * property walks its whole range, the rows with no value last.
   */
  private addDriving(plan: Plan, indexQb: QueryBuilder<any>): void {
    const { property, type } = plan.driving;
    const column = PropertyIndexRead.VALUE_COLUMNS[type];
    const none = this.values.none();
    const fillers: { [column: string]: unknown } = {
      textValue: none.textValue,
      numberValue: none.numberValue,
      timeValue: none.timeValue.toDate(),
    };
    const pin = (field: string) => indexQb.condition({ field, operator: '=', value: fillers[field] as any });
    const refuse = (reason: string): never => {
      throw new PropertyReadRefusedError(plan.tableName, plan.shape.column, reason);
    };
    Object.keys(fillers)
      .filter((field) => field !== column)
      .forEach(pin);

    for (const condition of plan.drivingConditions) {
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
        indexQb.condition({ field: 'empty', operator: '=', value: true as any });
        pin(column);
        continue;
      }

      indexQb.condition({ field: 'empty', operator: '=', value: false as any });
      if (asksAValue) {
        continue;
      }

      const typed = (raw: unknown) => this.compared(plan, raw, refuse);
      switch (operator) {
        case '=':
        case '<>':
        case '!=':
        case '<':
        case '>':
        case '<=':
        case '>=':
          indexQb.condition({ field: column, operator: operator as any, value: typed(condition.value) as any });
          break;
        case 'IN':
        case 'NOT IN':
          indexQb.condition({
            field: column,
            operator: operator as any,
            value: (condition.empty ? [] : (condition.value as unknown[]).map(typed)) as any,
          });
          break;
        case 'BETWEEN':
          if (!Array.isArray(condition.value) || condition.value.length !== 2) {
            refuse(`BETWEEN on the property '${property}' is given two values`);
          }
          indexQb.condition({ field: column, operator: 'BETWEEN', value: condition.value.map(typed) as any });
          break;
        case 'LIKE':
        case 'NOT LIKE':
          this.addStartsWith(plan, indexQb, column, operator === 'NOT LIKE', condition.value, refuse);
          break;
        default:
          refuse(`'${operator}' on the property '${property}' is not served`);
      }
    }
  }

  /**
   * `LIKE` on a text property, read by LIKE's own rules: a pattern whose one wildcard is a `%` at
   * its end is "starts with", written as a range of the folded text; one with no wildcard is an
   * equals; a wildcard a backslash escapes is a letter. Any other wildcard is refused by name.
   */
  private addStartsWith(
    plan: Plan,
    indexQb: QueryBuilder<any>,
    column: string,
    negated: boolean,
    pattern: unknown,
    refuse: (reason: string) => never
  ): void {
    if (plan.driving.type !== 'text' || typeof pattern !== 'string') {
      refuse(`LIKE on the property '${plan.driving.property}' compares a text property with a text`);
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
          `LIKE '${text}' on the property '${plan.driving.property}': a text that starts with given letters is served (one '%', at the end); a text that contains is not`
        );
      } else {
        letters += character;
      }
    }

    const from = this.compared(plan, letters, refuse) as string;
    if (!startsWith) {
      indexQb.condition({ field: column, operator: negated ? '<>' : '=', value: from as any });
      return;
    }
    if (from === '') {
      // Every text starts with no letters: the rows that have a value, which the flag already says.
      if (negated) {
        indexQb.condition({ field: column, operator: 'IN', value: [] as any });
      }
      return;
    }

    // The first text past every text that starts with `from`: its last code point made the next one.
    const points = Array.from(from);
    const last = (points.pop() as string).codePointAt(0) as number;
    const next = last + 1 === 0xd800 ? 0xe000 : last + 1;
    const to = next > 0x10ffff ? undefined : points.join('') + String.fromCodePoint(next);
    if (negated) {
      indexQb.or([
        { field: column, operator: '<', value: from },
        ...(to === undefined ? [] : [{ field: column, operator: '>=' as const, value: to }]),
      ] as any);
      return;
    }
    indexQb.condition({ field: column, operator: '>=', value: from as any });
    if (to !== undefined) {
      indexQb.condition({ field: column, operator: '<', value: to as any });
    }
  }

  /**
   * A value a caller compares the driving property with, as the index row's typed column holds it,
   * by the one reading the keeper writes by. A text is folded; one that folds to the column's
   * width or more is refused, since the column holds a cut text past that.
   */
  private compared(plan: Plan, raw: unknown, refuse: (reason: string) => never): string | number | Date {
    const { property, type } = plan.driving;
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
   * The index table's own rule, run on the index builder as the caller, and what leads the
   * statement after it. False where nothing can be answered and no statement is to be sent.
   *
   * The leading column is the first column of the table's kind that the keeper copies from the
   * row. What the rule added is read by a look at the builder's parts before and after:
   * - one value on the leading column leads, written as an equals; several are refused by name;
   * - nothing on it: the caller's own values on that column lead as they came, one as an equals
   *   and several as a list; a list that is empty answers no rows, and none at all is refused by name;
   * - a part that holds a query is refused by name.
   */
  private async led(table: Table<any>, plan: Plan, indexQb: QueryBuilder<any>): Promise<boolean> {
    const indexTable = plan.shape.indexTable;
    const refuse = (reason: string): never => {
      throw new PropertyReadRefusedError(table.name, plan.shape.column, reason);
    };
    const partIds = (): string[] => indexQb.graph.successors(indexQb.rootId) || [];
    const before = partIds();
    await this.runtime.addColumnQueries(indexTable, indexQb);
    const added = partIds().filter((id) => !before.includes(id));
    for (const id of added) {
      if (this.holdsAQuery(indexQb, id)) {
        refuse(`the rule of its index table adds a query, which is not served`);
      }
    }
    if (plan.shape.scoping.length === 0) {
      return true;
    }

    const lead = plan.shape.scoping[0].derived;
    const onTheLead = (ids: string[]) =>
      ids.filter((id) => {
        const node: any = indexQb.graph.node(id);
        return node.type === 'CONDITION' && String(node.field) === lead;
      });
    const theRules = onTheLead(added);
    const leading = theRules.length > 0 ? theRules : onTheLead(before);
    if (leading.length === 0) {
      refuse(
        `nothing says whose rows are read: neither the rule of its index table nor a condition at its root gives a value for '${plan.shape.scoping[0].base}'`
      );
    }

    for (const id of leading) {
      const node: any = indexQb.graph.node(id);
      if (node.empty) {
        return false;
      }
      if (node.operator !== '=' && node.operator !== 'IN') {
        refuse(`'${plan.shape.scoping[0].base}' is given as an equals or as a list of values`);
      }
      const values: unknown[] = Array.isArray(node.value) ? node.value : [node.value];
      if (theRules.length > 0 && values.length > 1) {
        refuse(`the rule of its index table gives several values for '${lead}' at once, which is not served`);
      }
      if (values.length === 1) {
        // One value is written as an equals: the read index is then sought by it as one range.
        indexQb.replaceCondition(
          id,
          { field: node.field, operator: '=', value: values[0] as any },
          node.caseSensitive !== false
        );
      }
    }

    return true;
  }

  /** The type a property is registered with for a kind; refused by a typed error where it is not, or does not stand. */
  private async registeredType(
    table: Table<any>,
    shape: PropertyIndexShape,
    kind: string,
    property: string
  ): Promise<PropertyIndexType> {
    const registered: IndexedProperty[] = await this.runtime.systemRows(
      shape.propertiesTable,
      new QueryBuilder<IndexedProperty>(shape.propertiesTable.name)
        .condition({ field: 'kind', operator: '=', value: kind })
        .condition({ field: 'property', operator: 'IN', value: [property] as any })
    );
    const found = registered.filter((candidate) => candidate.property === property)[0];
    if (!found || found.state === 'removing') {
      throw new PropertyNotIndexedError(table.name, shape.column, kind, property);
    }
    if (found.state !== 'standing') {
      throw new PropertyIndexNotStandingError(table.name, shape.column, kind, property);
    }

    return found.propertyType;
  }

  /**
   * The conditions that say "past this index row" in an order: one disjunct for each part of the
   * order, equal on every earlier part and strictly past on this one. A copy that holds nothing
   * stands first in a part read smallest first and last in one read largest first.
   */
  private past(order: OrderPart[], indexRow: any): any[] {
    const stored = (value: unknown): unknown =>
      value !== null && typeof value === 'object' && typeof (value as { toDate?: unknown }).toDate === 'function'
        ? (value as { toDate: () => Date }).toDate()
        : value ?? null;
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

  /** The id of the one part `add` puts under a builder's root. */
  private addedPart(qb: QueryBuilder<any>, add: () => void): string {
    const before: string[] = qb.graph.successors(qb.rootId) || [];
    add();
    return (qb.graph.successors(qb.rootId) || []).filter((id: string) => !before.includes(id))[0];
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
