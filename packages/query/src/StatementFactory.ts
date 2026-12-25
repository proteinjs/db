import { isInstanceOf } from '@proteinjs/util';
import { QueryBuilder } from './QueryBuilder';

export interface Statement {
  sql: string;
  params?: any[]; // For Knex
  namedParams?: {
    // For Spanner
    params: Record<string, any>;
    types: Record<string, string>;
  };
}

export interface ParameterizationConfig {
  useParams?: boolean; // Enable parameterization
  useNamedParams?: boolean; // Use named parameters (for Spanner), otherwise use '?' (for Knex)
}

/** A named param's declared driver type: a scalar type name, or an array of one. */
export type ParamType = string | { type: 'array'; child: { type: string } };

export interface StatementConfig extends ParameterizationConfig {
  dbName?: string;
  resolveFieldName?: (tableName: string, propertyName: string) => string;
  getColumnType?: (tableName: string, columnPropertyName: string) => string;
  getDriverColumnType?: (tableName: string, columnPropertyName: string) => string;
  handleCaseSensitivity?: (tableName: string, columnName: string, caseSensitive: boolean) => string;
  /**
   * The driver's SQL for truncating a datetime column to a bucket unit (QueryBuilder.timeBucket) —
   * e.g. Spanner `TIMESTAMP_TRUNC(col, DAY, 'UTC')`, MySQL `DATE(col)`. `resolvedColumnName`
   * arrives already resolved and quoted. Optional: drivers without it reject time-bucketed
   * queries loudly at statement generation.
   */
  dateTruncExpression?: (resolvedColumnName: string, unit: 'day' | 'hour' | 'minute') => string;
  /**
   * The driver's SQL standing in for a bound param's placeholder, by the param's driver type —
   * e.g. a JSON column bound as `PARSE_JSON(@p, wide_number_mode=>'round')` over a STRING param
   * on a driver whose JSON type refuses raw JSON params. Shapes the SQL only: the param's value
   * and declared type reach the driver unchanged, for its own wire step to convert. Named params
   * only (the placeholder is `@name`); optional — without it the placeholder binds bare.
   */
  paramExpression?: (placeholder: string, type: ParamType) => string;
  /**
   * The driver's text for the index a read names (`QueryBuilder.forceIndex`), set into the read's
   * statement right after the table's name — e.g. `@{FORCE_INDEX=<name>}`. `indexName`
   * arrives checked as a plain name. Optional: a driver without it has no word for naming an index,
   * and a read that names one is refused at statement generation.
   */
  forceIndexExpression?: (indexName: string) => string;
  /**
   * The driver's text for a read whose query inside asks to be matched by one read of each side
   * (`QueryBuilder.oneReadOfEachSide`), set at the start of the read's statement — e.g. a statement
   * hint that names the join. Optional: a driver without it has no word for it, and the statement is
   * written without it.
   */
  oneReadOfEachSideExpression?: () => string;
}

interface Column {
  name: string;
  type: string;
  nullable?: boolean;
}

interface ColumnRename {
  currentName: string;
  newName: string;
}

interface ForeignKey {
  table: string; // table that is referenced
  column: string; // column that is referenced
  referencedByColumn: string; // column the constraint is applied to
}

interface Index {
  name?: string;
  columns: string | string[];
  unique?: boolean;
  /** The columns of `columns` the index stores largest first (for a time: newest first). */
  desc?: string[];
}

export interface AlterTableParams {
  tableName: string;
  columnsToAdd?: Column[];
  foreignKeysToDrop?: ForeignKey[];
  foreignKeysToAdd?: ForeignKey[];
  columnRenames?: ColumnRename[];
}

export class StatementFactory<T> {
  insert(tableName: string, data: Partial<T>, config: StatementConfig): Statement {
    const paramManager = new StatementParamManager(config);
    const props = Object.keys(data);
    const values = props.map((prop) =>
      paramManager.parameterize(
        data[prop as keyof T],
        config.getDriverColumnType ? config.getDriverColumnType(tableName, prop) : typeof data[prop as keyof T]
      )
    );
    const sql = `INSERT INTO ${config.dbName ? `\`${config.dbName}\`.` : ''}\`${tableName}\` (\`${props.join('`, `')}\`) VALUES (${values.join(', ')});`;
    return { sql, ...paramManager.getParams() };
  }

  /**
   * One INSERT of several rows — `INSERT INTO t (a, b) VALUES (r1a, r1b), (r2a, r2b);` — the
   * multi-row form of {@link insert}. The column list is the union of the rows' keys, in the order
   * they are first seen; a row that carries no value for a listed column binds NULL there, which is
   * what the database stores for a column an insert leaves out (this factory's DDL declares no
   * column defaults), so each row lands exactly as its own single-row insert would. Rows bind in
   * the order given and every value is a parameter of its own: the statement carries
   * `columns × rows` parameters, which a caller chunks against its driver's bound.
   */
  insertMany(tableName: string, rows: Partial<T>[], config: StatementConfig): Statement {
    if (rows.length === 0) {
      throw new Error(`insertMany requires at least one row (table: ${tableName})`);
    }

    const paramManager = new StatementParamManager(config);
    const props: string[] = [];
    for (const row of rows) {
      for (const prop of Object.keys(row)) {
        if (!props.includes(prop)) {
          props.push(prop);
        }
      }
    }
    const tuples = rows.map((row) => {
      const values = props.map((prop) => {
        const value = Object.prototype.hasOwnProperty.call(row, prop) ? row[prop as keyof T] : null;
        return paramManager.parameterize(
          value,
          config.getDriverColumnType ? config.getDriverColumnType(tableName, prop) : typeof value
        );
      });
      return `(${values.join(', ')})`;
    });
    const sql = `INSERT INTO ${config.dbName ? `\`${config.dbName}\`.` : ''}\`${tableName}\` (\`${props.join('`, `')}\`) VALUES ${tuples.join(', ')};`;
    return { sql, ...paramManager.getParams() };
  }

  update(tableName: string, data: Partial<T>, queryBuilder: QueryBuilder<T>, config: StatementConfig): Statement {
    const paramManager = new StatementParamManager(config);
    const props = Object.keys(data);
    const setClauses = props
      .map(
        (prop) =>
          `\`${prop}\` = ${paramManager.parameterize(
            data[prop as keyof T],
            config.getDriverColumnType ? config.getDriverColumnType(tableName, prop) : typeof data[prop as keyof T]
          )}`
      )
      .join(', ');
    const whereClause = queryBuilder.toWhereClause(config, paramManager);
    const sql = `UPDATE ${config.dbName ? `\`${config.dbName}\`.` : ''}\`${tableName}\`${this.secondNameOf(queryBuilder)} SET ${setClauses} ${whereClause.sql};`;
    return { sql, ...paramManager.getParams() };
  }

  delete(tableName: string, queryBuilder: QueryBuilder<T>, config: StatementConfig): Statement {
    const paramManager = new StatementParamManager(config);
    const whereClause = queryBuilder.toWhereClause(config, paramManager);
    const sql = `DELETE FROM ${config.dbName ? `\`${config.dbName}\`.` : ''}\`${tableName}\`${this.secondNameOf(queryBuilder)} ${whereClause.sql};`;
    return { sql, ...paramManager.getParams() };
  }

  createTable(
    tableName: string,
    columns: Column[],
    primaryKey?: string | string[],
    foreignKeys?: ForeignKey[]
  ): Statement {
    const columnsSql = columns
      .map((column) => `\`${column.name}\` ${column.type}${column.nullable === false ? ' NOT NULL' : ''}`)
      .join(', ');
    const primaryKeySql = primaryKey
      ? typeof primaryKey === 'string'
        ? `PRIMARY KEY (\`${primaryKey}\`)`
        : `PRIMARY KEY (${primaryKey.map((pk) => `\`${pk}\``).join(', ')})`
      : '';
    const foreignKeysSql = foreignKeys
      ? foreignKeys
          .map(
            (foreignKey) =>
              `CONSTRAINT ${StatementUtil.getForeignKeyName(tableName, foreignKey)} FOREIGN KEY (\`${foreignKey.referencedByColumn}\`) REFERENCES \`${foreignKey.table}\`(\`${foreignKey.column}\`)`
          )
          .join(', ')
      : '';
    const sql = `
      CREATE TABLE \`${tableName}\` (
        ${columnsSql}
        ${foreignKeysSql ? ', ' + foreignKeysSql : ''}
      ) ${primaryKeySql}`;
    return { sql };
  }

  alterTable({
    tableName,
    columnsToAdd = [],
    foreignKeysToDrop = [],
    foreignKeysToAdd = [],
    columnRenames = [],
  }: AlterTableParams): Statement[] {
    const addColumnsSql = columnsToAdd.map(
      (column) =>
        `ALTER TABLE \`${tableName}\` ADD COLUMN \`${column.name}\` ${column.type}${column.nullable === false ? ' NOT NULL' : ''}`
    );
    const dropForeignKeysSql = foreignKeysToDrop.map((foreignKey) => this.dropForeignKey(tableName, foreignKey).sql);
    const addForeignKeysSql = foreignKeysToAdd.map(
      (foreignKey) =>
        `ALTER TABLE \`${tableName}\` ADD CONSTRAINT ${StatementUtil.getForeignKeyName(tableName, foreignKey)} FOREIGN KEY (\`${foreignKey.referencedByColumn}\`) REFERENCES \`${foreignKey.table}\`(\`${foreignKey.column}\`)`
    );
    const renameColumnsSql = columnRenames.map(
      (rename) => `ALTER TABLE \`${tableName}\` RENAME COLUMN \`${rename.currentName}\` TO \`${rename.newName}\``
    );
    const sql = [...addColumnsSql, ...dropForeignKeysSql, ...addForeignKeysSql, ...renameColumnsSql];
    return sql.map((sqlPart) => ({ sql: sqlPart }));
  }

  dropForeignKey(tableName: string, foreignKey: ForeignKey): Statement {
    return {
      sql: `ALTER TABLE \`${tableName}\` DROP CONSTRAINT ${StatementUtil.getForeignKeyName(tableName, foreignKey)}`,
    };
  }

  /**
   * The statement that makes an index. A column the index stores largest first (`Index.desc`) is
   * written with `DESC` after its name; an index that names none is written as it always was.
   */
  createIndex(index: Index, tableName: string): Statement {
    const largestFirst = index.desc ?? [];
    const columns = (typeof index.columns === 'string' ? [index.columns] : index.columns)
      .map((column) => `\`${column}\`${largestFirst.indexOf(column) !== -1 ? ' DESC' : ''}`)
      .join(', ');
    const sql = `CREATE${index.unique ? ' UNIQUE' : ''} INDEX ${StatementUtil.getIndexName(tableName, index)} ON \`${tableName}\`(${columns})`;
    return { sql };
  }

  dropIndex(index: Index, tableName: string): Statement {
    const sql = `DROP INDEX ${StatementUtil.getIndexName(tableName, index)}`;
    return { sql };
  }

  /**
   * What follows the table an update or a delete names: ` AS t0` where its query names the table by that second
   * name ({@link QueryBuilder.secondNameOfItsTable}), and nothing where it does not.
   */
  private secondNameOf(queryBuilder: QueryBuilder<T>): string {
    const secondName = queryBuilder.secondNameOfItsTable();
    return secondName ? ` AS ${secondName}` : '';
  }
}

export class StatementUtil {
  static getIndexName(tableName: string, index: Index) {
    return index.name
      ? index.name
      : `${tableName}_${typeof index.columns === 'string' ? index.columns : index.columns.join('_')}${index.unique ? '_unique' : ''}`;
  }

  static getForeignKeyName(tableName: string, foreignKey: ForeignKey) {
    return `${tableName}_${foreignKey.referencedByColumn}_to_${foreignKey.table}_${foreignKey.column}_foreign`;
  }
}

/** Moment → Date for binding (moment's own cross-instance detection flag; see parameterize). */
const momentToDate = (value: any): any =>
  value !== null &&
  typeof value === 'object' &&
  (value as { _isAMomentObject?: boolean })._isAMomentObject === true &&
  typeof (value as { toDate?: () => Date }).toDate === 'function'
    ? (value as { toDate: () => Date }).toDate()
    : value;

export class StatementParamManager {
  private params: any[] = [];
  private paramNames: Record<string, any> = {};
  private paramTypes: Record<string, any> = {};
  private paramCounter = 0;
  private subQueryCounter = 0;

  /**
   * `depth` is how many queries the query whose values these are is written inside: none for a statement's own
   * query. A query written inside that one stands one deeper ({@link QueryBuilder.toSql}).
   */
  constructor(
    private config: StatementConfig,
    public readonly depth: number = 0
  ) {}

  /**
   * Process and parameterize values (ie. condition values), including handling subqueries
   */
  parameterize(value: any, valueType: string): string {
    if (!isInstanceOf(value, QueryBuilder)) {
      // THE bind-boundary normalization for condition values: every bind path (named params
      // for Spanner, positional for Knex, inline formatting) passes through here, so runtime
      // date-library objects become driver-bindable exactly once. Record WRITES convert
      // Moments in DateTimeColumn.serialize; condition values never met a column serializer —
      // a wire-revived Moment (e.g. the home recents cursor `lastActivityAt < <Moment>`)
      // reached the Spanner codec raw and the query failed with INVALID_ARGUMENT: Expected
      // TIMESTAMP (2026-08-13). Duck-typed via moment's own cross-instance flag (what
      // moment.isMoment checks) — this package deliberately has no moment dependency.
      value = Array.isArray(value) ? value.map(momentToDate) : momentToDate(value);
    }
    if (isInstanceOf(value, QueryBuilder)) {
      StatementParamManager.theCodesOwnQuery(value);

      // Generate SQL for the subquery
      // What a statement says at its own start is said by the statement around this query, never inside it.
      return this.queryInside(value.toSql({ ...this.config, oneReadOfEachSideExpression: undefined }, this.depth + 1));
    } else if (this.config.useParams) {
      if (this.config.useNamedParams) {
        const paramName = `param${this.paramCounter++}`;
        const type: ParamType = Array.isArray(value) ? { type: 'array', child: { type: valueType } } : valueType;
        this.paramNames[paramName] = value;
        this.paramTypes[paramName] = type;
        const placeholder = `@${paramName}`;
        return this.config.paramExpression ? this.config.paramExpression(placeholder, type) : placeholder;
      } else {
        this.params.push(value);
        return '?';
      }
    } else {
      // Direct value formatting for non-parameterized queries
      if (value instanceof Date) {
        return value.toISOString();
      }
      return typeof value === 'string' ? `'${value}'` : String(value);
    }
  }

  /**
   * A not-in of a query, written: `NOT EXISTS` over the rows of the query's table that hold the outer row's
   * value ({@link QueryBuilder.toSqlOfTheRowsThatHold}). `outerColumn` is the outer row's column as the statement
   * writes it, under the second name of the outer table: text the writer of conditions wrote
   * ({@link QueryBuilder.toWhereClause}), set into the statement as it is and never a value a caller was handed.
   * The query is checked as every query inside a statement is, and its parameters are named, numbered and ordered
   * as those of every query inside a statement are.
   */
  noRowHolds(query: QueryBuilder<any>, outerColumn: string): string {
    StatementParamManager.theCodesOwnQuery(query);
    return `NOT EXISTS ${this.queryInside(query.toSqlOfTheRowsThatHold(outerColumn, this.config, this.depth + 1))}`;
  }

  getParams(): {
    params?: any[];
    namedParams?: {
      params: Record<string, any>;
      types: Record<string, string>;
    };
  } {
    if (this.config.useParams) {
      if (this.config.useNamedParams) {
        return { namedParams: { params: this.paramNames, types: this.paramTypes } };
      } else {
        return { params: this.params };
      }
    }

    return {};
  }

  /**
   * A query inside the statement, written: its text between brackets, and its parameters taken among the
   * statement's own.
   */
  private queryInside(subQuery: Statement): string {
    if (this.config.useParams) {
      if (this.config.useNamedParams && subQuery.namedParams) {
        // Namespace subquery param names to avoid collisions and update SQL accordingly
        const prefix = `sq${this.subQueryCounter++}_`;
        let subSql = subQuery.sql.slice(0, -1); // Remove trailing semicolon

        // Replace longer keys first to avoid double-replacement
        const keys = Object.keys(subQuery.namedParams.params).sort((a, b) => b.length - a.length);

        for (const key of keys) {
          const newName = `${prefix}${key}`;
          this.paramNames[newName] = subQuery.namedParams.params[key];
          this.paramTypes[newName] = subQuery.namedParams.types[key];

          // Replace occurrences of @key with @prefix_key in subquery SQL
          const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const regex = new RegExp(`@${escapedKey}(?=\\b)`, 'g');
          subSql = subSql.replace(regex, `@${newName}`);
        }
        return `(${subSql})`;
      } else if (subQuery.params) {
        // Append positional parameters from subquery
        this.params.push(...subQuery.params);
      }
    }
    return `(${subQuery.sql.slice(0, -1)})`; // Subquery SQL for non-parameterized config or when not using named params
  }

  /**
   * A query inside a statement is written, not bound, and reads a table of its own: it is one the running code
   * made. A builder read from a text is data, wherever it turns up as a value.
   */
  private static theCodesOwnQuery(query: unknown): void {
    if (!QueryBuilder.isTheCodesOwn(query)) {
      throw new Error(
        `QueryBuilder: a query inside a statement is one the running code made, not one read from a text — no statement was written`
      );
    }
  }
}
