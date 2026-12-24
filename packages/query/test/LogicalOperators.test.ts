import { QueryBuilder } from '../src/QueryBuilder';

describe('QueryBuilder - Logical Operator Support', () => {
  interface Employee {
    id: number;
    name: string;
    age: number;
    salary: number;
    department: string;
  }

  const dbName = 'test';
  const tableName = 'Employee';

  test('logicalGroup - Complex triple nested logical operations with aggregates', () => {
    const qb = new QueryBuilder<Employee>(tableName)
      .logicalGroup('AND', [
        {
          operator: 'OR',
          children: [
            {
              operator: 'AND',
              children: [
                { field: 'department', operator: '=', value: 'Engineering' },
                { field: 'name', operator: 'LIKE', value: '%John%' },
              ],
            },
            { field: 'department', operator: '=', value: 'Product' },
          ],
        },
        {
          operator: 'AND',
          children: [
            { field: 'age', operator: '>', value: 30 },
            { field: 'age', operator: '<', value: 50 },
          ],
        },
        {
          operator: 'OR',
          children: [
            { field: 'salary', operator: '>', value: 50000 },
            { field: 'salary', operator: '<=', value: 100000 },
          ],
        },
      ])
      .aggregate({ function: 'MAX', field: 'age' })
      .groupBy(['department']);

    // Standard SQL output
    expect(qb.toSql({ dbName }).sql).toBe(
      "SELECT MAX(`age`) FROM `test`.`Employee` WHERE (((`department` = 'Engineering' AND `name` LIKE '%John%') OR `department` = 'Product') AND (`age` > 30 AND `age` < 50) AND (`salary` > 50000 OR `salary` <= 100000)) GROUP BY `department`;"
    );

    // SQL output with positional parameters
    let result = qb.toSql({ dbName, useParams: true });
    expect(result.sql).toBe(
      'SELECT MAX(`age`) FROM `test`.`Employee` WHERE (((`department` = ? AND `name` LIKE ?) OR `department` = ?) AND (`age` > ? AND `age` < ?) AND (`salary` > ? OR `salary` <= ?)) GROUP BY `department`;'
    );
    expect(result.params).toEqual(['Engineering', '%John%', 'Product', 30, 50, 50000, 100000]);

    // SQL output with named parameters and types
    result = qb.toSql({ dbName, useParams: true, useNamedParams: true });
    expect(result.sql).toBe(
      'SELECT MAX(`age`) FROM `test`.`Employee` WHERE (((`department` = @param0 AND `name` LIKE @param1) OR `department` = @param2) AND (`age` > @param3 AND `age` < @param4) AND (`salary` > @param5 OR `salary` <= @param6)) GROUP BY `department`;'
    );
    expect(result.namedParams?.params).toEqual({
      param0: 'Engineering',
      param1: '%John%',
      param2: 'Product',
      param3: 30,
      param4: 50,
      param5: 50000,
      param6: 100000,
    });
    expect(result.namedParams?.types).toEqual({
      param0: 'string',
      param1: 'string',
      param2: 'string',
      param3: 'number',
      param4: 'number',
      param5: 'number',
      param6: 'number',
    });
  });

  test('and/or - Complex triple nested logical operations with aggregates', () => {
    const qb = new QueryBuilder<Employee>(tableName);
    qb.and([
      qb.or([
        qb.and([
          qb.condition({ field: 'department', operator: '=', value: 'Engineering' }),
          qb.condition({ field: 'name', operator: 'LIKE', value: '%John%' }),
        ]),
        qb.condition({ field: 'department', operator: '=', value: 'Product' }),
      ]),
      qb.and([
        qb.condition({ field: 'age', operator: '>', value: 30 }),
        qb.condition({ field: 'age', operator: '<', value: 50 }),
      ]),
      qb.or([
        qb.condition({ field: 'salary', operator: '>', value: 50000 }),
        qb.condition({ field: 'salary', operator: '<=', value: 100000 }),
      ]),
    ])
      .aggregate({ function: 'MAX', field: 'age' })
      .groupBy(['department']);

    // Standard SQL output
    let result = qb.toSql({ dbName });
    expect(result.sql).toBe(
      "SELECT MAX(`age`) FROM `test`.`Employee` WHERE (((`department` = 'Engineering' AND `name` LIKE '%John%') OR `department` = 'Product') AND (`age` > 30 AND `age` < 50) AND (`salary` > 50000 OR `salary` <= 100000)) GROUP BY `department`;"
    );

    // SQL output with positional parameters
    result = qb.toSql({ dbName, useParams: true });
    expect(result.sql).toBe(
      'SELECT MAX(`age`) FROM `test`.`Employee` WHERE (((`department` = ? AND `name` LIKE ?) OR `department` = ?) AND (`age` > ? AND `age` < ?) AND (`salary` > ? OR `salary` <= ?)) GROUP BY `department`;'
    );
    expect(result.params).toEqual(['Engineering', '%John%', 'Product', 30, 50, 50000, 100000]);

    // SQL output with named parameters and types
    result = qb.toSql({ dbName, useParams: true, useNamedParams: true });
    expect(result.sql).toBe(
      'SELECT MAX(`age`) FROM `test`.`Employee` WHERE (((`department` = @param0 AND `name` LIKE @param1) OR `department` = @param2) AND (`age` > @param3 AND `age` < @param4) AND (`salary` > @param5 OR `salary` <= @param6)) GROUP BY `department`;'
    );
    expect(result.namedParams?.params).toEqual({
      param0: 'Engineering',
      param1: '%John%',
      param2: 'Product',
      param3: 30,
      param4: 50,
      param5: 50000,
      param6: 100000,
    });
    expect(result.namedParams?.types).toEqual({
      param0: 'string',
      param1: 'string',
      param2: 'string',
      param3: 'number',
      param4: 'number',
      param5: 'number',
      param6: 'number',
    });
  });

  test('mixed and/or and logicalGroup and condition - Complex triple nested logical operations with aggregates', () => {
    const qb = new QueryBuilder<Employee>(tableName);
    qb.and([
      qb.or([
        qb.and([
          qb.condition({ field: 'department', operator: '=', value: 'Engineering' }),
          qb.condition({ field: 'name', operator: 'LIKE', value: '%John%' }),
        ]),
        qb.condition({ field: 'department', operator: '=', value: 'Product' }),
      ]),
      qb.logicalGroup('AND', [
        { field: 'age', operator: '>', value: 30 },
        qb.condition({ field: 'age', operator: '<', value: 50 }),
      ]),
      qb.or([
        { field: 'salary', operator: '>', value: 50000 },
        { field: 'salary', operator: '<=', value: 100000 },
      ]),
    ])
      .aggregate({ function: 'MAX', field: 'age' })
      .groupBy(['department']);

    // Standard SQL output
    let result = qb.toSql({ dbName });
    expect(result.sql).toBe(
      "SELECT MAX(`age`) FROM `test`.`Employee` WHERE (((`department` = 'Engineering' AND `name` LIKE '%John%') OR `department` = 'Product') AND (`age` > 30 AND `age` < 50) AND (`salary` > 50000 OR `salary` <= 100000)) GROUP BY `department`;"
    );

    // SQL output with positional parameters
    result = qb.toSql({ dbName, useParams: true });
    expect(result.sql).toBe(
      'SELECT MAX(`age`) FROM `test`.`Employee` WHERE (((`department` = ? AND `name` LIKE ?) OR `department` = ?) AND (`age` > ? AND `age` < ?) AND (`salary` > ? OR `salary` <= ?)) GROUP BY `department`;'
    );
    expect(result.params).toEqual(['Engineering', '%John%', 'Product', 30, 50, 50000, 100000]);

    // SQL output with named parameters and types
    result = qb.toSql({ dbName, useParams: true, useNamedParams: true });
    expect(result.sql).toBe(
      'SELECT MAX(`age`) FROM `test`.`Employee` WHERE (((`department` = @param0 AND `name` LIKE @param1) OR `department` = @param2) AND (`age` > @param3 AND `age` < @param4) AND (`salary` > @param5 OR `salary` <= @param6)) GROUP BY `department`;'
    );
    expect(result.namedParams?.params).toEqual({
      param0: 'Engineering',
      param1: '%John%',
      param2: 'Product',
      param3: 30,
      param4: 50,
      param5: 50000,
      param6: 100000,
    });
    expect(result.namedParams?.types).toEqual({
      param0: 'string',
      param1: 'string',
      param2: 'string',
      param3: 'number',
      param4: 'number',
      param5: 'number',
      param6: 'number',
    });
  });

  test('a condition taken out of the root leaves the statement, and the next group takes up the condition that stands before it', () => {
    const qb = new QueryBuilder<Employee>(tableName);
    qb.condition({ field: 'department', operator: '=', value: 'Engineering' });
    qb.condition({ field: 'age', operator: '>', value: 30 });
    qb.condition({ field: 'salary', operator: '>', value: 50000 });
    const [department, , salary] = qb.graph.successors(qb.rootId) as string[];

    qb.removeRootCondition(salary);
    // A group that is handed the builder takes up its last open place: the condition on age, not the one that left.
    qb.or([{ field: 'name', operator: '=', value: 'Ada' }, qb]);

    expect(qb.toSql({ dbName }).sql).toBe(
      "SELECT * FROM `test`.`Employee` WHERE `department` = 'Engineering' AND (`name` = 'Ada' OR `age` > 30);"
    );
    // What is no condition under the root is not taken out: a condition inside a group, and a group.
    const [, group] = qb.graph.successors(qb.rootId) as string[];
    const [inTheGroup] = qb.graph.successors(group) as string[];
    expect(() => qb.removeRootCondition(inTheGroup)).toThrow(/no condition under this builder's root/);
    expect(() => qb.removeRootCondition(group)).toThrow(/no condition under this builder's root/);
    expect(qb.graph.hasNode(department)).toBe(true);
  });

  test('a question in two steps is written as one CASE among the conditions, its values bound in the order written; a group that is handed the builder takes it up as it takes up a condition; one of whose steps asks nothing is not written', () => {
    const qb = new QueryBuilder<Employee>(tableName)
      .condition({ field: 'department', operator: '=', value: 'Engineering' })
      .caseWhen({
        when: { field: 'age', operator: '=', value: 30 },
        then: {
          operator: 'OR',
          children: [
            { field: 'salary', operator: '>', value: 50000 },
            { field: 'name', operator: '=', value: 'Ada' },
          ],
        },
        otherwise: true,
      });

    expect(qb.toSql({ dbName }).sql).toBe(
      "SELECT * FROM `test`.`Employee` WHERE `department` = 'Engineering' AND CASE WHEN `age` = 30 THEN (`salary` > 50000 OR `name` = 'Ada') ELSE TRUE END;"
    );
    const bound = qb.toSql({ dbName, useParams: true });
    expect(bound.sql).toBe(
      'SELECT * FROM `test`.`Employee` WHERE `department` = ? AND CASE WHEN `age` = ? THEN (`salary` > ? OR `name` = ?) ELSE TRUE END;'
    );
    expect(bound.params).toEqual(['Engineering', 30, 50000, 'Ada']);
    // It says which rows and nothing else: a write can be run from such a query.
    expect(qb.saysOnlyWhichRows()).toBe(true);

    // A row that its first step does not hold for is left out here, and the whole stands inside a group.
    const grouped = new QueryBuilder<Employee>(tableName);
    grouped.or([
      grouped.condition({ field: 'department', operator: '=', value: 'Product' }),
      grouped.caseWhen({
        when: { field: 'age', operator: '>', value: 30 },
        then: { field: 'salary', operator: '>', value: 50000 },
        otherwise: false,
      }),
    ]);
    expect(grouped.toSql({ dbName }).sql).toBe(
      "SELECT * FROM `test`.`Employee` WHERE (`department` = 'Product' OR CASE WHEN `age` > 30 THEN `salary` > 50000 ELSE FALSE END);"
    );

    const asksNothing = new QueryBuilder<Employee>(tableName).caseWhen({
      when: { field: 'age', operator: '=', value: 30 },
      then: { operator: 'OR', children: [] },
      otherwise: true,
    });
    expect(() => asksNothing.toSql({ dbName })).toThrow(/a question in two steps of which one asks nothing/);
  });
});
