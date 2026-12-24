import { QueryBuilder } from '../src/QueryBuilder';

describe('QueryBuilder - Select tests', () => {
  interface Employee {
    id: number;
    name: string;
    age: number;
    country: string;
  }

  const dbName = 'test';
  const tableName = 'Employee';

  test('Select *', () => {
    const queryObject = {
      name: 'John Doe',
      country: 'USA',
    };

    const qb = QueryBuilder.fromObject<Employee>(queryObject, tableName);

    // Standard SQL output
    let result = qb.toSql({ dbName });
    const expectedSQL = "SELECT * FROM `test`.`Employee` WHERE `name` = 'John Doe' AND `country` = 'USA';";
    expect(result.sql).toBe(expectedSQL);

    // SQL output with positional parameters
    result = qb.toSql({ dbName, useParams: true });
    expect(result.sql).toContain('SELECT * FROM `test`.`Employee` WHERE `name` = ? AND `country` = ?;');
    expect(result.params).toEqual(['John Doe', 'USA']);

    // SQL output with named parameters and types
    result = qb.toSql({ dbName, useParams: true, useNamedParams: true });
    expect(result.sql).toContain('SELECT * FROM `test`.`Employee` WHERE `name` = @param0 AND `country` = @param1;');
    expect(result.namedParams?.params).toEqual({ param0: 'John Doe', param1: 'USA' });
    expect(result.namedParams?.types).toEqual({ param0: 'string', param1: 'string' });
  });

  test('Select name, age', () => {
    const queryObject = {
      name: 'John Doe',
      country: 'USA',
    };

    const qb = QueryBuilder.fromObject<Employee>(queryObject, tableName).select({ fields: ['name', 'age'] });

    // Standard SQL output
    let result = qb.toSql({ dbName });
    const expectedSQL = "SELECT `name`, `age` FROM `test`.`Employee` WHERE `name` = 'John Doe' AND `country` = 'USA';";
    expect(result.sql).toBe(expectedSQL);

    // SQL output with positional parameters
    result = qb.toSql({ dbName, useParams: true });
    expect(result.sql).toContain('SELECT `name`, `age` FROM `test`.`Employee` WHERE `name` = ? AND `country` = ?;');
    expect(result.params).toEqual(['John Doe', 'USA']);

    // SQL output with named parameters and types
    result = qb.toSql({ dbName, useParams: true, useNamedParams: true });
    expect(result.sql).toContain(
      'SELECT `name`, `age` FROM `test`.`Employee` WHERE `name` = @param0 AND `country` = @param1;'
    );
    expect(result.namedParams?.params).toEqual({ param0: 'John Doe', param1: 'USA' });
    expect(result.namedParams?.types).toEqual({ param0: 'string', param1: 'string' });
  });

  test('Select indexes', () => {
    const qb = new QueryBuilder('STATISTICS').condition({ field: 'TABLE_NAME', operator: '=', value: tableName });

    // Standard SQL output
    let result = qb.toSql({ dbName: 'INFORMATION_SCHEMA' });
    expect(result.sql).toBe("SELECT * FROM `INFORMATION_SCHEMA`.`STATISTICS` WHERE `TABLE_NAME` = 'Employee';");

    // SQL output with positional parameters
    result = qb.toSql({ dbName: 'INFORMATION_SCHEMA', useParams: true });
    expect(result.sql).toContain('SELECT * FROM `INFORMATION_SCHEMA`.`STATISTICS` WHERE `TABLE_NAME` = ?;');
    expect(result.params).toEqual(['Employee']);

    // SQL output with named parameters and types
    result = qb.toSql({ dbName: 'INFORMATION_SCHEMA', useParams: true, useNamedParams: true });
    expect(result.sql).toContain('SELECT * FROM `INFORMATION_SCHEMA`.`STATISTICS` WHERE `TABLE_NAME` = @param0;');
    expect(result.namedParams?.params).toEqual({ param0: 'Employee' });
    expect(result.namedParams?.types).toEqual({ param0: 'string' });
  });

  // A stand-in for a driver's own words for the index a read names: a hint written after the table's name.
  const forceIndexExpression = (indexName: string) => `@{FORCE_INDEX=${indexName}}`;

  test('Select through a named index: the name follows the table in the driver’s own words, and a read that names none is written as it always was', () => {
    const olderFirst = () =>
      new QueryBuilder<Employee>(tableName)
        .forceIndex('Employee_by_country')
        .condition({ field: 'country', operator: '=', value: 'USA' })
        .sort([{ field: 'age', desc: true }])
        .paginate({ start: 0, end: 10 });

    expect(olderFirst().toSql({ forceIndexExpression }).sql).toBe(
      "SELECT * FROM `Employee`@{FORCE_INDEX=Employee_by_country} WHERE `country` = 'USA' ORDER BY `age` DESC LIMIT 10 OFFSET 0;"
    );
    // Named again, the later name stands.
    expect(
      olderFirst()
        .forceIndex('Employee_by_age')
        .toSql({ dbName, forceIndexExpression, useParams: true, useNamedParams: true }).sql
    ).toBe(
      'SELECT * FROM `test`.`Employee`@{FORCE_INDEX=Employee_by_age} WHERE `country` = @param0 ORDER BY `age` DESC LIMIT 10 OFFSET 0;'
    );
    // A read that names no index is written without one, whatever the driver gives.
    expect(
      new QueryBuilder<Employee>(tableName)
        .condition({ field: 'country', operator: '=', value: 'USA' })
        .toSql({ dbName, forceIndexExpression }).sql
    ).toBe("SELECT * FROM `test`.`Employee` WHERE `country` = 'USA';");
  });

  test('a read that names its index is refused, and no statement is written, where the driver gives no words for it or the name is not a plain name', () => {
    expect(() => new QueryBuilder<Employee>(tableName).forceIndex('Employee_by_country').toSql({ dbName })).toThrow(
      "Query on Employee names the index it reads through ('Employee_by_country'), but the driver's statement config provides no forceIndexExpression"
    );
    expect(() =>
      new QueryBuilder<Employee>(tableName)
        .forceIndex('Employee_by_country} @{JOIN_METHOD=HASH_JOIN')
        .toSql({ dbName, forceIndexExpression })
    ).toThrow('the name of the index a read reads through is not a plain name');
  });

  test('a part that names a property of a column is never written into a statement: refused by name in a condition, in a group, in a sort and in a query inside a condition', () => {
    const employees = () => new QueryBuilder<Employee>(tableName);
    const byNickname = () =>
      employees().condition({ field: 'name', property: 'nickname', operator: '=', value: 'vee' });

    expect(() => byNickname().toSql({ dbName })).toThrow("names the property 'nickname' of 'name' in a condition");
    expect(() =>
      employees()
        .or([
          { field: 'name', property: 'nickname', operator: '=', value: 'vee' },
          { field: 'age', operator: '>', value: 30 },
        ])
        .toWhereClause({ dbName })
    ).toThrow("names the property 'nickname' of 'name' in a condition");
    expect(() =>
      employees()
        .sort([{ field: 'name', property: 'nickname', desc: true }])
        .toSql({ dbName })
    ).toThrow("names the property 'nickname' of 'name' in a sort");
    expect(() =>
      employees()
        .condition({ field: 'id', operator: 'IN', value: byNickname().select({ fields: ['id'] }) })
        .toSql({ dbName })
    ).toThrow("names the property 'nickname' of 'name' in a condition");
    // The same read with the property's own column in its place is written.
    expect(employees().condition({ field: 'name', operator: '=', value: 'vee' }).toSql({ dbName }).sql).toBe(
      "SELECT * FROM `test`.`Employee` WHERE `name` = 'vee';"
    );
  });
});
