import { QueryBuilder } from '../src/QueryBuilder';

describe('QueryBuilder - Sub Query Support', () => {
  interface Employee {
    id: number;
    name?: string;
    department: string;
    salary: number;
    yearsOfExperience: number;
    manager?: number;
  }

  interface Badge {
    id: number;
    employee: number;
    holder: string;
    year: number;
    issued: Date;
  }

  interface Revoked {
    id: number;
    badge: number;
    year: number;
  }

  /** A table that holds one row for each employee it names: a desk, an absence. */
  interface OfAnEmployee {
    employee: number;
    room: string;
    year: number;
  }

  const dbName = 'test';
  const tableName = 'Employee';

  // Subquery as a condition
  test('Subquery as a condition using IN operator', () => {
    const subQb = new QueryBuilder<Employee>(tableName).condition({
      field: 'department',
      operator: '=',
      value: 'Engineering',
    });
    const qb = new QueryBuilder<Employee>(tableName).condition({
      field: 'id',
      operator: 'IN',
      value: subQb,
    });

    // Standard SQL output for subquery
    let result = qb.toSql({ dbName });
    expect(result.sql).toBe(
      "SELECT * FROM `test`.`Employee` WHERE `id` IN (SELECT * FROM `test`.`Employee` WHERE `department` = 'Engineering');"
    );

    // SQL output with positional parameters for subquery
    result = qb.toSql({ dbName, useParams: true });
    expect(result.sql).toContain(
      'SELECT * FROM `test`.`Employee` WHERE `id` IN (SELECT * FROM `test`.`Employee` WHERE `department` = ?);'
    );
    expect(result.params).toEqual(['Engineering']);

    // SQL output with named parameters and types for subquery
    result = qb.toSql({ dbName, useParams: true, useNamedParams: true });
    expect(result.sql).toContain(
      'SELECT * FROM `test`.`Employee` WHERE `id` IN (SELECT * FROM `test`.`Employee` WHERE `department` = @sq0_param0);'
    );
    expect(result.namedParams?.params).toEqual({ sq0_param0: 'Engineering' });
    expect(result.namedParams?.types).toEqual({ sq0_param0: 'string' });
  });

  test('Complex query with deeply nested, complex subquery', () => {
    // Complex subquery without subqueries, using logical operators
    const complexSubQuery = new QueryBuilder<Employee>(tableName)
      .and([
        { field: 'department', operator: '=', value: 'HR' },
        { field: 'yearsOfExperience', operator: '>', value: 5 },
        { field: 'salary', operator: '<', value: 60000 },
      ])
      .or([
        { field: 'department', operator: '=', value: 'IT' },
        { field: 'salary', operator: '>=', value: 80000 },
      ]);

    // Main query with nested logical groups, incorporating the complexSubQuery
    const mainQuery = new QueryBuilder<Employee>(tableName).or([
      { field: 'department', operator: '=', value: 'Engineering' },
      {
        operator: 'AND',
        children: [
          { field: 'salary', operator: '>', value: 50000 },
          {
            operator: 'OR',
            children: [
              { field: 'yearsOfExperience', operator: '<=', value: 3 },
              { field: 'id', operator: 'IN', value: complexSubQuery },
            ],
          },
        ],
      },
    ]);

    // Standard SQL output for the main query
    let result = mainQuery.toSql({ dbName });
    const expectedSql =
      "SELECT * FROM `test`.`Employee` WHERE (`department` = 'Engineering' OR (`salary` > 50000 AND (`yearsOfExperience` <= 3 OR `id` IN (SELECT * FROM `test`.`Employee` WHERE (`department` = 'HR' AND `yearsOfExperience` > 5 AND `salary` < 60000) AND (`department` = 'IT' OR `salary` >= 80000)))));";
    expect(result.sql).toBe(expectedSql);

    // SQL output with positional parameters
    result = mainQuery.toSql({ dbName, useParams: true });
    expect(result.sql).toContain(
      'SELECT * FROM `test`.`Employee` WHERE (`department` = ? OR (`salary` > ? AND (`yearsOfExperience` <= ? OR `id` IN (SELECT * FROM `test`.`Employee` WHERE (`department` = ? AND `yearsOfExperience` > ? AND `salary` < ?) AND (`department` = ? OR `salary` >= ?)))));'
    );
    expect(result.params).toEqual(['Engineering', 50000, 3, 'HR', 5, 60000, 'IT', 80000]);

    // SQL output with named parameters and types
    result = mainQuery.toSql({ dbName, useParams: true, useNamedParams: true });
    const expectedParams = {
      param0: 'Engineering',
      param1: 50000,
      param2: 3,
      sq0_param0: 'HR',
      sq0_param1: 5,
      sq0_param2: 60000,
      sq0_param3: 'IT',
      sq0_param4: 80000,
    };
    expect(result.sql).toContain(
      'SELECT * FROM `test`.`Employee` WHERE (`department` = @param0 OR (`salary` > @param1 AND (`yearsOfExperience` <= @param2 OR `id` IN (SELECT * FROM `test`.`Employee` WHERE (`department` = @sq0_param0 AND `yearsOfExperience` > @sq0_param1 AND `salary` < @sq0_param2) AND (`department` = @sq0_param3 OR `salary` >= @sq0_param4)))));'
    );
    expect(result.namedParams?.params).toEqual(expectedParams);
    expect(result.namedParams?.types).toEqual({
      param0: 'string',
      param1: 'number',
      param2: 'number',
      sq0_param0: 'string',
      sq0_param1: 'number',
      sq0_param2: 'number',
      sq0_param3: 'string',
      sq0_param4: 'number',
    });
  });

  test('Triple-nested subquery: query -> subquery -> sub-subquery', () => {
    // Innermost sub-subquery: high-paid Support employees
    const subSubQb = new QueryBuilder<Employee>(tableName).and([
      { field: 'department', operator: '=', value: 'Support' },
      { field: 'salary', operator: '>', value: 70000 },
    ]);

    // Middle subquery: employees with ≥2 years AND whose id is in subSubQb
    const subQb = new QueryBuilder<Employee>(tableName).and([
      { field: 'yearsOfExperience', operator: '>=', value: 2 },
      { field: 'id', operator: 'IN', value: subSubQb },
    ]);

    // Outer (main) query: Engineering employees whose id is in subQb
    const qb = new QueryBuilder<Employee>(tableName).and([
      { field: 'department', operator: '=', value: 'Engineering' },
      { field: 'id', operator: 'IN', value: subQb },
    ]);

    // Standard SQL
    let result = qb.toSql({ dbName });
    const expectedSql =
      "SELECT * FROM `test`.`Employee` WHERE (`department` = 'Engineering' AND `id` IN (SELECT * FROM `test`.`Employee` WHERE (`yearsOfExperience` >= 2 AND `id` IN (SELECT * FROM `test`.`Employee` WHERE (`department` = 'Support' AND `salary` > 70000)))));";
    expect(result.sql).toBe(expectedSql);

    // Positional params
    result = qb.toSql({ dbName, useParams: true });
    expect(result.sql).toContain(
      'SELECT * FROM `test`.`Employee` WHERE (`department` = ? AND `id` IN (SELECT * FROM `test`.`Employee` WHERE (`yearsOfExperience` >= ? AND `id` IN (SELECT * FROM `test`.`Employee` WHERE (`department` = ? AND `salary` > ?)))));'
    );
    expect(result.params).toEqual(['Engineering', 2, 'Support', 70000]);

    // Named params with types — align to your nested prefixing scheme (sq0 for middle, sq0_sq0 for inner)
    result = qb.toSql({ dbName, useParams: true, useNamedParams: true });
    expect(result.sql).toContain(
      'SELECT * FROM `test`.`Employee` WHERE (`department` = @param0 AND `id` IN (SELECT * FROM `test`.`Employee` WHERE (`yearsOfExperience` >= @sq0_param0 AND `id` IN (SELECT * FROM `test`.`Employee` WHERE (`department` = @sq0_sq0_param0 AND `salary` > @sq0_sq0_param1)))));'
    );
    expect(result.namedParams?.params).toEqual({
      param0: 'Engineering', // outer
      sq0_param0: 2, // middle (yearsOfExperience)
      sq0_sq0_param0: 'Support', // inner (department)
      sq0_sq0_param1: 70000, // inner (salary)
    });
    expect(result.namedParams?.types).toEqual({
      param0: 'string',
      sq0_param0: 'number',
      sq0_sq0_param0: 'string',
      sq0_sq0_param1: 'number',
    });
  });

  test('Throws error when using same QueryBuilder instance for subquery', () => {
    const qb = new QueryBuilder<Employee>(tableName);
    const invalidCondition: any = {
      field: 'id',
      operator: 'IN',
      value: qb, // Intentionally passing the same QueryBuilder instance
    };
    const action = () => qb.condition(invalidCondition);
    expect(action).toThrowError(new Error('Must use a new QueryBuilder instance for subquery'));
  });

  // A not-in of a query means "a row is left out when the query holds a row with its value". It is written as
  // NOT EXISTS, and the statement's own table is named by a second name: t0, and t1 for a query inside it.
  test("A not-in of a query is written as a not-exists that names the statement's table by its second name", () => {
    // Employees of one department who hold no badge of one year
    const badgesOfTheYear = new QueryBuilder<Badge>('Badge')
      .select({ fields: ['employee'] })
      .condition({ field: 'year', operator: '=', value: 2026 });
    const qb = new QueryBuilder<Employee>(tableName)
      .condition({ field: 'department', operator: '=', value: 'Engineering' })
      .condition({ field: 'id', operator: 'NOT IN', value: badgesOfTheYear });

    // Values in place
    let result = qb.toSql({ dbName });
    expect(result.sql).toBe(
      "SELECT * FROM `test`.`Employee` AS t0 WHERE `department` = 'Engineering' AND NOT EXISTS (SELECT 1 FROM `test`.`Badge` WHERE `employee` = t0.`id` AND `year` = 2026);"
    );

    // Bound by place
    result = qb.toSql({ dbName, useParams: true });
    expect(result.sql).toBe(
      'SELECT * FROM `test`.`Employee` AS t0 WHERE `department` = ? AND NOT EXISTS (SELECT 1 FROM `test`.`Badge` WHERE `employee` = t0.`id` AND `year` = ?);'
    );
    expect(result.params).toEqual(['Engineering', 2026]);

    // Bound by name, with types, and no database's name in front
    result = qb.toSql({ useParams: true, useNamedParams: true });
    expect(result.sql).toBe(
      'SELECT * FROM `Employee` AS t0 WHERE `department` = @param0 AND NOT EXISTS (SELECT 1 FROM `Badge` WHERE `employee` = t0.`id` AND `year` = @sq0_param0);'
    );
    expect(result.namedParams?.params).toEqual({ param0: 'Engineering', sq0_param0: 2026 });
    expect(result.namedParams?.types).toEqual({ param0: 'string', sq0_param0: 'number' });
  });

  test("A not-in of a query of the same table reads the inner table bare and the statement's own row by its second name", () => {
    // Employees who manage nobody in one department
    const managersInTheDepartment = new QueryBuilder<Employee>(tableName)
      .select({ fields: ['manager'] })
      .condition({ field: 'department', operator: '=', value: 'Engineering' });
    const qb = new QueryBuilder<Employee>(tableName).condition({
      field: 'id',
      operator: 'NOT IN',
      value: managersInTheDepartment,
    });

    let result = qb.toSql({ dbName });
    expect(result.sql).toBe(
      "SELECT * FROM `test`.`Employee` AS t0 WHERE NOT EXISTS (SELECT 1 FROM `test`.`Employee` WHERE `manager` = t0.`id` AND `department` = 'Engineering');"
    );

    result = qb.toSql({ dbName, useParams: true });
    expect(result.sql).toBe(
      'SELECT * FROM `test`.`Employee` AS t0 WHERE NOT EXISTS (SELECT 1 FROM `test`.`Employee` WHERE `manager` = t0.`id` AND `department` = ?);'
    );
    expect(result.params).toEqual(['Engineering']);

    result = qb.toSql({ useParams: true, useNamedParams: true });
    expect(result.sql).toBe(
      'SELECT * FROM `Employee` AS t0 WHERE NOT EXISTS (SELECT 1 FROM `Employee` WHERE `manager` = t0.`id` AND `department` = @sq0_param0);'
    );
    expect(result.namedParams?.params).toEqual({ sq0_param0: 'Engineering' });
    expect(result.namedParams?.types).toEqual({ sq0_param0: 'string' });
  });

  test('Two not-ins and an in between them name their parameters by one count in the order written', () => {
    // Employees with no badge of one year, with a desk in one room, and with no absence of another year
    const ofAnEmployee = (table: string) => new QueryBuilder<OfAnEmployee>(table).select({ fields: ['employee'] });
    const qb = new QueryBuilder<Employee>(tableName)
      .condition({
        field: 'id',
        operator: 'NOT IN',
        value: ofAnEmployee('Badge').condition({ field: 'year', operator: '=', value: 2026 }),
      })
      .condition({
        field: 'id',
        operator: 'IN',
        value: ofAnEmployee('Desk').condition({ field: 'room', operator: '=', value: 'A1' }),
      })
      .condition({
        field: 'id',
        operator: 'NOT IN',
        value: ofAnEmployee('Absence').condition({ field: 'year', operator: '=', value: 2025 }),
      });

    let result = qb.toSql({ dbName });
    expect(result.sql).toBe(
      "SELECT * FROM `test`.`Employee` AS t0 WHERE NOT EXISTS (SELECT 1 FROM `test`.`Badge` WHERE `employee` = t0.`id` AND `year` = 2026) AND `id` IN (SELECT `employee` FROM `test`.`Desk` WHERE `room` = 'A1') AND NOT EXISTS (SELECT 1 FROM `test`.`Absence` WHERE `employee` = t0.`id` AND `year` = 2025);"
    );

    result = qb.toSql({ dbName, useParams: true });
    expect(result.sql).toBe(
      'SELECT * FROM `test`.`Employee` AS t0 WHERE NOT EXISTS (SELECT 1 FROM `test`.`Badge` WHERE `employee` = t0.`id` AND `year` = ?) AND `id` IN (SELECT `employee` FROM `test`.`Desk` WHERE `room` = ?) AND NOT EXISTS (SELECT 1 FROM `test`.`Absence` WHERE `employee` = t0.`id` AND `year` = ?);'
    );
    expect(result.params).toEqual([2026, 'A1', 2025]);

    result = qb.toSql({ useParams: true, useNamedParams: true });
    expect(result.sql).toBe(
      'SELECT * FROM `Employee` AS t0 WHERE NOT EXISTS (SELECT 1 FROM `Badge` WHERE `employee` = t0.`id` AND `year` = @sq0_param0) AND `id` IN (SELECT `employee` FROM `Desk` WHERE `room` = @sq1_param0) AND NOT EXISTS (SELECT 1 FROM `Absence` WHERE `employee` = t0.`id` AND `year` = @sq2_param0);'
    );
    expect(result.namedParams?.params).toEqual({ sq0_param0: 2026, sq1_param0: 'A1', sq2_param0: 2025 });
    expect(result.namedParams?.types).toEqual({ sq0_param0: 'number', sq1_param0: 'string', sq2_param0: 'number' });
  });

  test('A not-in of a query inside a group is written at its place', () => {
    const qb = new QueryBuilder<Employee>(tableName).or([
      { field: 'department', operator: '=', value: 'Engineering' },
      {
        operator: 'AND',
        children: [
          { field: 'salary', operator: '>', value: 50000 },
          { field: 'id', operator: 'NOT IN', value: new QueryBuilder<Badge>('Badge').select({ fields: ['employee'] }) },
        ],
      },
    ]);

    let result = qb.toSql({ dbName });
    expect(result.sql).toBe(
      "SELECT * FROM `test`.`Employee` AS t0 WHERE (`department` = 'Engineering' OR (`salary` > 50000 AND NOT EXISTS (SELECT 1 FROM `test`.`Badge` WHERE `employee` = t0.`id`)));"
    );

    result = qb.toSql({ dbName, useParams: true });
    expect(result.sql).toBe(
      'SELECT * FROM `test`.`Employee` AS t0 WHERE (`department` = ? OR (`salary` > ? AND NOT EXISTS (SELECT 1 FROM `test`.`Badge` WHERE `employee` = t0.`id`)));'
    );
    expect(result.params).toEqual(['Engineering', 50000]);

    result = qb.toSql({ useParams: true, useNamedParams: true });
    expect(result.sql).toBe(
      'SELECT * FROM `Employee` AS t0 WHERE (`department` = @param0 OR (`salary` > @param1 AND NOT EXISTS (SELECT 1 FROM `Badge` WHERE `employee` = t0.`id`)));'
    );
    expect(result.namedParams?.params).toEqual({ param0: 'Engineering', param1: 50000 });
    expect(result.namedParams?.types).toEqual({ param0: 'string', param1: 'number' });
  });

  test('A not-in inside the inner query of a not-in gives each level its own second name', () => {
    // Employees who hold no badge that was not revoked in one year
    const revokedInTheYear = new QueryBuilder<Revoked>('Revoked')
      .select({ fields: ['badge'] })
      .condition({ field: 'year', operator: '=', value: 2026 });
    const badgesNotRevoked = new QueryBuilder<Badge>('Badge')
      .select({ fields: ['employee'] })
      .condition({ field: 'id', operator: 'NOT IN', value: revokedInTheYear });
    const qb = new QueryBuilder<Employee>(tableName).condition({
      field: 'id',
      operator: 'NOT IN',
      value: badgesNotRevoked,
    });

    let result = qb.toSql({ dbName });
    expect(result.sql).toBe(
      'SELECT * FROM `test`.`Employee` AS t0 WHERE NOT EXISTS (SELECT 1 FROM `test`.`Badge` AS t1 WHERE `employee` = t0.`id` AND NOT EXISTS (SELECT 1 FROM `test`.`Revoked` WHERE `badge` = t1.`id` AND `year` = 2026));'
    );

    result = qb.toSql({ dbName, useParams: true });
    expect(result.sql).toBe(
      'SELECT * FROM `test`.`Employee` AS t0 WHERE NOT EXISTS (SELECT 1 FROM `test`.`Badge` AS t1 WHERE `employee` = t0.`id` AND NOT EXISTS (SELECT 1 FROM `test`.`Revoked` WHERE `badge` = t1.`id` AND `year` = ?));'
    );
    expect(result.params).toEqual([2026]);

    result = qb.toSql({ useParams: true, useNamedParams: true });
    expect(result.sql).toBe(
      'SELECT * FROM `Employee` AS t0 WHERE NOT EXISTS (SELECT 1 FROM `Badge` AS t1 WHERE `employee` = t0.`id` AND NOT EXISTS (SELECT 1 FROM `Revoked` WHERE `badge` = t1.`id` AND `year` = @sq0_sq0_param0));'
    );
    expect(result.namedParams?.params).toEqual({ sq0_sq0_param0: 2026 });
    expect(result.namedParams?.types).toEqual({ sq0_sq0_param0: 'number' });
  });

  test("An in whose inner query holds a not-in gives that inner query its second name, and the statement's own table none", () => {
    // Employees who hold a badge that was never revoked
    const badgesNeverRevoked = new QueryBuilder<Badge>('Badge').select({ fields: ['employee'] }).condition({
      field: 'id',
      operator: 'NOT IN',
      value: new QueryBuilder<Revoked>('Revoked').select({ fields: ['badge'] }),
    });
    const qb = new QueryBuilder<Employee>(tableName).condition({
      field: 'id',
      operator: 'IN',
      value: badgesNeverRevoked,
    });

    let result = qb.toSql({ dbName });
    expect(result.sql).toBe(
      'SELECT * FROM `test`.`Employee` WHERE `id` IN (SELECT `employee` FROM `test`.`Badge` AS t1 WHERE NOT EXISTS (SELECT 1 FROM `test`.`Revoked` WHERE `badge` = t1.`id`));'
    );

    result = qb.toSql({ dbName, useParams: true });
    expect(result.sql).toBe(
      'SELECT * FROM `test`.`Employee` WHERE `id` IN (SELECT `employee` FROM `test`.`Badge` AS t1 WHERE NOT EXISTS (SELECT 1 FROM `test`.`Revoked` WHERE `badge` = t1.`id`));'
    );
    expect(result.params).toEqual([]);

    result = qb.toSql({ useParams: true, useNamedParams: true });
    expect(result.sql).toBe(
      'SELECT * FROM `Employee` WHERE `id` IN (SELECT `employee` FROM `Badge` AS t1 WHERE NOT EXISTS (SELECT 1 FROM `Revoked` WHERE `badge` = t1.`id`));'
    );
    expect(result.namedParams?.params).toEqual({});
  });

  test("A field compared through the driver's own text keeps that text around the outer column", () => {
    // Each table names its own columns, and the driver writes a text column that is compared without case in a text
    // of its own
    const columns: { [table: string]: { [property: string]: string } } = {
      Employee: { name: 'full_name' },
      Badge: { holder: 'holder_name' },
    };
    const config = {
      resolveFieldName: (table: string, property: string) => columns[table][property],
      handleCaseSensitivity: (_table: string, column: string, caseSensitive: boolean) =>
        caseSensitive ? column : `LOWER(${column})`,
    };
    const qb = new QueryBuilder<Employee>(tableName).condition(
      { field: 'name', operator: 'NOT IN', value: new QueryBuilder<Badge>('Badge').select({ fields: ['holder'] }) },
      undefined,
      false
    );

    expect(qb.toSql(config).sql).toBe(
      'SELECT * FROM `Employee` AS t0 WHERE NOT EXISTS (SELECT 1 FROM `Badge` WHERE `holder_name` = LOWER(t0.`full_name`));'
    );
    expect(qb.toSql({ ...config, useParams: true }).sql).toBe(
      'SELECT * FROM `Employee` AS t0 WHERE NOT EXISTS (SELECT 1 FROM `Badge` WHERE `holder_name` = LOWER(t0.`full_name`));'
    );
    expect(qb.toSql({ ...config, useParams: true, useNamedParams: true }).sql).toBe(
      'SELECT * FROM `Employee` AS t0 WHERE NOT EXISTS (SELECT 1 FROM `Badge` WHERE `holder_name` = LOWER(t0.`full_name`));'
    );
  });

  test.each<[string, () => QueryBuilder<Badge>]>([
    [
      'selects no column',
      () => new QueryBuilder<Badge>('Badge').condition({ field: 'year', operator: '=', value: 2026 }),
    ],
    ['selects none of its columns by name', () => new QueryBuilder<Badge>('Badge').select({ fields: [] })],
    ['selects two columns', () => new QueryBuilder<Badge>('Badge').select({ fields: ['employee', 'year'] })],
    [
      'holds an aggregate',
      () =>
        new QueryBuilder<Badge>('Badge')
          .select({ fields: ['employee'] })
          .aggregate({ function: 'COUNT', resultProp: 'n' }),
    ],
    ['holds a group', () => new QueryBuilder<Badge>('Badge').select({ fields: ['employee'] }).groupBy(['employee'])],
    [
      'holds a time bucket',
      () =>
        new QueryBuilder<Badge>('Badge')
          .select({ fields: ['employee'] })
          .timeBucket({ field: 'issued', unit: 'day', resultProp: 'day' }),
    ],
    ['holds a sort', () => new QueryBuilder<Badge>('Badge').select({ fields: ['employee'] }).sort([{ field: 'year' }])],
    [
      'holds a page',
      () => new QueryBuilder<Badge>('Badge').select({ fields: ['employee'] }).paginate({ start: 0, end: 10 }),
    ],
  ])('A not-in of a query that %s is refused and no statement is written', (_shape, inner) => {
    const config = { dbName, dateTruncExpression: (column: string, unit: string) => `TRUNC(${column}, '${unit}')` };
    const qb = new QueryBuilder<Employee>(tableName).condition({ field: 'id', operator: 'NOT IN', value: inner() });
    expect(() => qb.toSql(config)).toThrow(/a query handed to NOT IN is .* no statement was written$/);
  });

  test('A not-in refuses a builder that was read from a text in the words every query inside a statement is refused in', () => {
    const readFromAText = new QueryBuilder<Badge>('Badge').select({ fields: ['employee'] }).markReadFromText();
    const qb = new QueryBuilder<Employee>(tableName).condition({
      field: 'id',
      operator: 'NOT IN',
      value: readFromAText,
    });
    expect(() => qb.toSql({ dbName })).toThrow(
      new Error(
        'QueryBuilder: a query inside a statement is one the running code made, not one read from a text — no statement was written'
      )
    );
  });

  test('A query inside a condition names the index of its own table, as the read that holds it does', () => {
    // A stand-in for a driver's own words for the index a read names: a hint written after the table's name.
    const forceIndexExpression = (indexName: string) => `@{FORCE_INDEX=${indexName}}`;
    const engineers = new QueryBuilder<Employee>(tableName)
      .forceIndex('Employee_by_department')
      .select({ fields: ['id'] })
      .condition({ field: 'department', operator: '=', value: 'Engineering' });
    const qb = new QueryBuilder<Employee>(tableName)
      .forceIndex('Employee_by_salary')
      .condition({ field: 'salary', operator: '>', value: 100 })
      .condition({ field: 'id', operator: 'IN', value: engineers });

    const result = qb.toSql({ forceIndexExpression, useParams: true, useNamedParams: true });
    expect(result.sql).toBe(
      'SELECT * FROM `Employee`@{FORCE_INDEX=Employee_by_salary} WHERE `salary` > @param0 AND `id` IN (SELECT `id` FROM `Employee`@{FORCE_INDEX=Employee_by_department} WHERE `department` = @sq0_param0);'
    );
    expect(result.namedParams?.params).toEqual({ param0: 100, sq0_param0: 'Engineering' });
  });

  test('A query inside a condition that asks to be matched by one read of each side: the statement around it says so once, at its own start, in its driver’s words; a driver with no such word writes the statement without it; and the asking query, written alone, says nothing', () => {
    // A stand-in for a driver's own words: a text set before the statement.
    const oneReadOfEachSideExpression = () => '@{EACH_SIDE_ONCE}';
    const engineers = () =>
      new QueryBuilder<Employee>(tableName)
        .select({ fields: ['id'] })
        .condition({ field: 'department', operator: '=', value: 'Engineering' });
    const paidOver100 = (inside: QueryBuilder<Employee>) =>
      new QueryBuilder<Employee>(tableName)
        .condition({ field: 'salary', operator: '>', value: 100 })
        .condition({ field: 'id', operator: 'IN', value: inside });
    const theIds = "SELECT `id` FROM `Employee` WHERE `department` = 'Engineering'";
    const theStatement = `SELECT * FROM \`Employee\` WHERE \`salary\` > 100 AND \`id\` IN (${theIds});`;

    expect(paidOver100(engineers().oneReadOfEachSide()).toSql({ oneReadOfEachSideExpression }).sql).toBe(
      `@{EACH_SIDE_ONCE} ${theStatement}`
    );
    // Two queries down, and asked twice: the outermost statement says it, once, and nothing inside it does.
    const twoDown = paidOver100(
      paidOver100(engineers().oneReadOfEachSide().oneReadOfEachSide()).select({ fields: ['id'] })
    );
    expect(twoDown.toSql({ oneReadOfEachSideExpression }).sql).toBe(
      `@{EACH_SIDE_ONCE} SELECT * FROM \`Employee\` WHERE \`salary\` > 100 AND \`id\` IN (SELECT \`id\` FROM \`Employee\` WHERE \`salary\` > 100 AND \`id\` IN (${theIds}));`
    );

    // A driver with no word for it; a query inside that does not ask; the asking query written alone.
    expect(paidOver100(engineers().oneReadOfEachSide()).toSql({}).sql).toBe(theStatement);
    expect(paidOver100(engineers()).toSql({ oneReadOfEachSideExpression }).sql).toBe(theStatement);
    expect(engineers().oneReadOfEachSide().toSql({ oneReadOfEachSideExpression }).sql).toBe(`${theIds};`);
  });

  test('A not-in of a query inside a step of a question in two steps is refused and no statement is written; beside the question it is written as before', () => {
    const holdsNoBadge = () => ({
      field: 'id' as const,
      operator: 'NOT IN' as const,
      value: new QueryBuilder<Badge>('Badge').select({ fields: ['employee'] }),
    });
    const anEngineer = { field: 'department' as const, operator: '=' as const, value: 'Engineering' };
    const employees = () => new QueryBuilder<Employee>(tableName);
    // In the second step, in the first step, and inside a group that is a step.
    const questions = [
      () => employees().caseWhen({ when: anEngineer, then: holdsNoBadge(), otherwise: true }),
      () => employees().caseWhen({ when: holdsNoBadge(), then: anEngineer, otherwise: false }),
      () =>
        employees().caseWhen({
          when: anEngineer,
          then: { operator: 'OR', children: [{ field: 'salary', operator: '>', value: 50000 }, holdsNoBadge()] },
          otherwise: true,
        }),
    ];
    for (const question of questions) {
      // A read's statement, and the conditions alone as an update and a delete write them.
      expect(() => question().toSql({ dbName })).toThrow(
        /a NOT IN of a query .* never inside a question in two steps .* no statement was written$/
      );
      expect(() => question().toWhereClause({ dbName })).toThrow(
        /a NOT IN of a query .* never inside a question in two steps .* no statement was written$/
      );
    }

    // Among the query's own conditions, beside a question in two steps, the not-in is written with the second name.
    const beside = employees()
      .caseWhen({ when: anEngineer, then: { field: 'salary', operator: '>', value: 50000 }, otherwise: true })
      .condition(holdsNoBadge());
    expect(beside.toSql({ dbName }).sql).toBe(
      "SELECT * FROM `test`.`Employee` AS t0 WHERE CASE WHEN `department` = 'Engineering' THEN `salary` > 50000 ELSE TRUE END AND NOT EXISTS (SELECT 1 FROM `test`.`Badge` WHERE `employee` = t0.`id`);"
    );
  });
});
