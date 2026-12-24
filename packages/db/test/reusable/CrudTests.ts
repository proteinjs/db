import { QueryBuilder } from '@proteinjs/db-query';
import { DbDriver, Db, Record, Reference, Table, DefaultTransactionContextFactory } from '@proteinjs/db';
import { DbTestEnvironment } from '../util/DbTestEnvironment';
import { crudTestTables, Badge, Employee, ReservedWordTest } from '../util/tables/crudTestTables';
import { columnTypesTestTables, TestRecord } from '../util/tables/columnTypesTestTables';

export const crudTests = (
  driver: DbDriver,
  transactionContextFactory: DefaultTransactionContextFactory,
  dropTable: (table: Table<any>) => Promise<void>
) => {
  return () => {
    const db = new Db(driver, undefined, transactionContextFactory);
    const testEnv = new DbTestEnvironment(driver, dropTable);

    beforeAll(async () => await testEnv.beforeAll(), 120000);
    afterAll(async () => await testEnv.afterAll(), 120000);

    test('Insert', async () => {
      const testEmployee: Omit<Employee, keyof Record> = { name: 'Veronica' };
      const emplyeeTable: Table<Employee> = crudTestTables.Employee;
      const insertedEmployee = await db.insert(emplyeeTable, testEmployee);
      const fetchedEmployee = await db.get(emplyeeTable, { id: insertedEmployee.id });
      expect(fetchedEmployee).toBeTruthy();
      await db.delete(emplyeeTable, { id: fetchedEmployee.id });
    });

    test('Insert many: every row lands with its defaults, as its own single insert would', async () => {
      const emplyeeTable: Table<Employee> = crudTestTables.Employee;
      const rows: Omit<Employee, keyof Record>[] = [
        { name: 'Veronica', department: 'Cake Factory' },
        { name: 'Ada', department: 'Cake Factory', jobTitle: null, isRemote: true },
        { name: 'Sean' },
      ];
      const inserted = await db.insertMany(emplyeeTable, rows);
      expect(inserted.map((employee) => employee.name)).toEqual(['Veronica', 'Ada', 'Sean']);
      const qb = new QueryBuilder<Employee>(emplyeeTable.name).condition({
        field: 'id',
        operator: 'IN',
        value: inserted.map((employee) => employee.id),
      });
      const fetched = await db.query(emplyeeTable, qb);
      expect(fetched.length).toBe(3);
      const byName = new Map(fetched.map((employee) => [employee.name, employee]));
      expect(byName.get('Veronica')?.department).toBe('Cake Factory');
      // A column one row carries and another leaves out stores NULL for the row without it —
      // the stored value of a single-row insert that left it out.
      expect(byName.get('Veronica')?.jobTitle).toBeNull();
      expect(byName.get('Ada')?.isRemote).toBe(true);
      expect(byName.get('Sean')?.department).toBeNull();
      for (const employee of fetched) {
        expect(employee.created).toBeTruthy();
        expect(employee.updated).toBeTruthy();
      }
      await db.delete(emplyeeTable, qb);
    });

    test('Update', async () => {
      const testEmployee: Omit<Employee, keyof Record> = { name: 'Veronica' };
      const emplyeeTable: Table<Employee> = crudTestTables.Employee;
      const insertedEmployee = await db.insert(emplyeeTable, testEmployee);
      const updateCount = await db.update(
        emplyeeTable,
        {
          name: 'Veronican',
          department: 'Cake Factory',
          object:
            '{"cookie":{"originalMaxAge":5184000000,"expires":"2024-07-08T06:16:07.134Z","httpOnly":true,"path":"/"},"passport":{"user":"someone@example.com"}}',
        },
        { id: insertedEmployee.id }
      );
      expect(updateCount).toBe(1);
      const fetchedEmployee = await db.get(emplyeeTable, { id: insertedEmployee.id });
      expect(fetchedEmployee.name).toBe('Veronican');
      expect(fetchedEmployee.department).toBe('Cake Factory');
      await db.delete(emplyeeTable, { id: fetchedEmployee.id });
    });

    test('Delete', async () => {
      const testEmployee: Omit<Employee, keyof Record> = { name: 'Veronica' };
      const emplyeeTable: Table<Employee> = crudTestTables.Employee;
      const insertedEmployee = await db.insert(emplyeeTable, testEmployee);
      let fetchedEmployee = await db.get(emplyeeTable, { id: insertedEmployee.id });
      expect(fetchedEmployee).toBeTruthy();
      const deleteCount = await db.delete(emplyeeTable, { id: fetchedEmployee.id });
      expect(deleteCount).toBe(1);
      fetchedEmployee = await db.get(emplyeeTable, { id: insertedEmployee.id });
      expect(fetchedEmployee).toBeFalsy();
    });

    test('Query', async () => {
      const testEmployee1: Omit<Employee, keyof Record> = { name: 'Veronica', department: 'Cake Factory' };
      const testEmployee2: Omit<Employee, keyof Record> = { name: 'Brent', department: 'Cake Factory' };
      const testEmployee3: Omit<Employee, keyof Record> = { name: 'Sean', department: 'Pug Playhouse' };
      const emplyeeTable: Table<Employee> = crudTestTables.Employee;
      const fetchedEmployee1 = await db.insert(emplyeeTable, testEmployee1);
      const fetchedEmployee2 = await db.insert(emplyeeTable, testEmployee2);
      const fetchedEmployee3 = await db.insert(emplyeeTable, testEmployee3);
      const fetchedEmployees = await db.query(emplyeeTable, { department: 'Cake Factory' });
      expect(fetchedEmployees.length).toBe(2);
      expect(fetchedEmployees[0].name).toBe('Veronica');
      expect(fetchedEmployees[1].name).toBe('Brent');
      const qb = new QueryBuilder<Employee>(emplyeeTable.name).condition({
        field: 'id',
        operator: 'IN',
        value: [fetchedEmployee1.id, fetchedEmployee2.id, fetchedEmployee3.id],
      });
      await db.delete(emplyeeTable, qb);
    });

    test('Get row count', async () => {
      const testEmployee1: Omit<Employee, keyof Record> = { name: 'Veronica', department: 'Cake Factory' };
      const testEmployee2: Omit<Employee, keyof Record> = { name: 'Brent', department: 'Cake Factory' };
      const testEmployee3: Omit<Employee, keyof Record> = { name: 'Sean', department: 'Pug Playhouse' };
      const emplyeeTable: Table<Employee> = crudTestTables.Employee;
      const fetchedEmployee1 = await db.insert(emplyeeTable, testEmployee1);
      const fetchedEmployee2 = await db.insert(emplyeeTable, testEmployee2);
      const fetchedEmployee3 = await db.insert(emplyeeTable, testEmployee3);
      const rowCount = await db.getRowCount(emplyeeTable, { department: 'Cake Factory' });
      expect(rowCount).toBe(2);
      const qb = new QueryBuilder<Employee>(emplyeeTable.name).condition({
        field: 'id',
        operator: 'IN',
        value: [fetchedEmployee1.id, fetchedEmployee2.id, fetchedEmployee3.id],
      });
      await db.delete(emplyeeTable, qb);
    });

    test('Insert with null values', async () => {
      const testEmployee: Omit<Employee, keyof Record> = {
        name: 'Veronica',
        department: 'Cake Factory',
        jobTitle: null,
        isRemote: false,
      };
      const emplyeeTable: Table<Employee> = crudTestTables.Employee;
      const insertedEmployee = await db.insert(emplyeeTable, testEmployee);
      const fetchedEmployee = await db.get(emplyeeTable, { id: insertedEmployee.id });

      expect(fetchedEmployee).toBeTruthy();
      expect(fetchedEmployee.jobTitle).toBeNull();

      await db.delete(emplyeeTable, { id: fetchedEmployee.id });
    });

    test('Update with null values', async () => {
      const testEmployee: Omit<Employee, keyof Record> = {
        name: 'Cassidy',
        jobTitle: 'Cowboy',
        isRemote: false,
      };
      const emplyeeTable: Table<Employee> = crudTestTables.Employee;
      const insertedEmployee = await db.insert(emplyeeTable, testEmployee);
      const fetchedEmployee = await db.get(emplyeeTable, { id: insertedEmployee.id });
      expect(fetchedEmployee).toBeTruthy();

      const nullUpdateCount = await db.update(emplyeeTable, { jobTitle: null }, { id: insertedEmployee.id });
      expect(nullUpdateCount).toBe(1);
      await db.delete(emplyeeTable, { id: fetchedEmployee.id });
    });

    test('Query with null values', async () => {
      const testEmployee: Omit<Employee, keyof Record> = {
        name: 'Cassidy',
        jobTitle: null,
        isRemote: false,
      };
      const emplyeeTable: Table<Employee> = crudTestTables.Employee;
      const insertedEmployee = await db.insert(emplyeeTable, testEmployee);

      const qb = new QueryBuilder<Employee>(emplyeeTable.name)
        .condition({
          field: 'jobTitle',
          operator: 'IS NULL',
        })
        .condition({ field: 'id', operator: '=', value: insertedEmployee.id });
      const rows = await db.query(emplyeeTable, qb);
      expect(rows.length).toEqual(1);
      await db.delete(emplyeeTable, { id: insertedEmployee.id });
    });

    test('Query with IN and NOT IN operators, including null values', async () => {
      const testEmployee1: Omit<Employee, keyof Record> = { name: 'Veronica', jobTitle: 'Engineer' };
      const testEmployee2: Omit<Employee, keyof Record> = { name: 'Zenyatta', jobTitle: null };
      const testEmployee3: Omit<Employee, keyof Record> = { name: 'Cassidy', jobTitle: 'Cowboy' };
      const emplyeeTable: Table<Employee> = crudTestTables.Employee;
      const insertedEmployee1 = await db.insert(emplyeeTable, testEmployee1);
      const insertedEmployee2 = await db.insert(emplyeeTable, testEmployee2);
      const insertedEmployee3 = await db.insert(emplyeeTable, testEmployee3);

      const inQuery = new QueryBuilder<Employee>(emplyeeTable.name).condition({
        field: 'jobTitle',
        operator: 'IN',
        value: ['Engineer', null],
      });
      const inResults = await db.query(emplyeeTable, inQuery);
      expect(inResults.length).toBe(1);
      expect(inResults.some((emp) => emp.jobTitle === 'Engineer')).toBe(true);

      const notInQuery = new QueryBuilder<Employee>(emplyeeTable.name).condition({
        field: 'jobTitle',
        operator: 'NOT IN',
        value: ['Engineer', null],
      });
      const notInResults = await db.query(emplyeeTable, notInQuery);
      expect(notInResults.length).toBe(0);

      // Clean up
      const qb = new QueryBuilder<Employee>(emplyeeTable.name).condition({
        field: 'id',
        operator: 'IN',
        value: [insertedEmployee1.id, insertedEmployee2.id, insertedEmployee3.id],
      });
      await db.delete(emplyeeTable, qb);
    });

    test('Query with BETWEEN operator', async () => {
      const testEmployee1: Omit<Employee, keyof Record> = {
        name: 'Veronica',
        jobTitle: 'Engineer',
        startDate: new Date('1997-10-24T00:00:00Z'),
      };
      const testEmployee2: Omit<Employee, keyof Record> = {
        name: 'Kiriko',
        jobTitle: null,
        startDate: new Date('2022-10-04T00:00:00Z'),
      };
      const testEmployee3: Omit<Employee, keyof Record> = {
        name: 'Cassidy',
        jobTitle: 'Cowboy',
        startDate: new Date('2016-05-24T00:00:00Z'),
      };
      const emplyeeTable: Table<Employee> = crudTestTables.Employee;

      const insertedEmployee1 = await db.insert(emplyeeTable, testEmployee1);
      const insertedEmployee2 = await db.insert(emplyeeTable, testEmployee2);
      const insertedEmployee3 = await db.insert(emplyeeTable, testEmployee3);

      const betweenQuery = new QueryBuilder<Employee>(emplyeeTable.name).condition({
        field: 'startDate',
        operator: 'BETWEEN',
        value: ['2000-06-05T00:00:00Z', '2024-06-05T00:00:00Z'],
      });
      const betweenResults = await db.query(emplyeeTable, betweenQuery);
      expect(betweenResults.length).toBe(2);
      expect(betweenResults.some((emp) => emp.name === 'Kiriko')).toBe(true);
      expect(betweenResults.some((emp) => emp.name === 'Cassidy')).toBe(true);

      // Clean up
      const qb = new QueryBuilder<Employee>(emplyeeTable.name).condition({
        field: 'id',
        operator: 'IN',
        value: [insertedEmployee1.id, insertedEmployee2.id, insertedEmployee3.id],
      });
      await db.delete(emplyeeTable, qb);
    });

    test('Query with sort', async () => {
      const testEmployee1: Omit<Employee, keyof Record> = {
        name: 'Veronica',
        jobTitle: 'Engineer',
      };
      const testEmployee2: Omit<Employee, keyof Record> = {
        name: 'Kiriko',
        jobTitle: null,
      };
      const testEmployee3: Omit<Employee, keyof Record> = {
        name: 'Cassidy',
        jobTitle: 'Cowboy',
      };
      const emplyeeTable: Table<Employee> = crudTestTables.Employee;

      const insertedEmployee1 = await db.insert(emplyeeTable, testEmployee1);
      const insertedEmployee2 = await db.insert(emplyeeTable, testEmployee2);
      const insertedEmployee3 = await db.insert(emplyeeTable, testEmployee3);

      const sortQuery = new QueryBuilder<Employee>(emplyeeTable.name).sort([
        { field: 'name', byValues: ['Cassidy', 'Veronica', 'Kiriko'] },
      ]);
      const sortResults = await db.query(emplyeeTable, sortQuery);

      // Assertions
      expect(sortResults.length).toBe(3);
      expect(sortResults[0].name).toBe('Cassidy');
      expect(sortResults[1].name).toBe('Veronica');
      expect(sortResults[2].name).toBe('Kiriko');

      // Clean up
      const qb = new QueryBuilder<Employee>(emplyeeTable.name).condition({
        field: 'id',
        operator: 'IN',
        value: [insertedEmployee1.id, insertedEmployee2.id, insertedEmployee3.id],
      });
      await db.delete(emplyeeTable, qb);
    });

    test('Sort by values over a boolean column, then a second ordering', async () => {
      // The rows where the flag holds first; false and never-set (NULL) rows are ONE group after them,
      // each group by the second criterion. The CASE parameter binds with the column's own type.
      const emplyeeTable: Table<Employee> = crudTestTables.Employee;
      const remote = await db.insert(emplyeeTable, { name: 'Veronica', isRemote: true });
      const onSite = await db.insert(emplyeeTable, { name: 'Cassidy', isRemote: false });
      const unsaid = await db.insert(emplyeeTable, { name: 'Kiriko' });

      const sortQuery = new QueryBuilder<Employee>(emplyeeTable.name)
        .condition({ field: 'id', operator: 'IN', value: [remote.id, onSite.id, unsaid.id] })
        .sort([
          { field: 'isRemote', byValues: [true] },
          { field: 'name', desc: false },
        ]);
      const sortResults = await db.query(emplyeeTable, sortQuery);

      expect(sortResults.map((employee) => employee.name)).toEqual(['Veronica', 'Cassidy', 'Kiriko']);

      // Clean up
      const qb = new QueryBuilder<Employee>(emplyeeTable.name).condition({
        field: 'id',
        operator: 'IN',
        value: [remote.id, onSite.id, unsaid.id],
      });
      await db.delete(emplyeeTable, qb);
    });

    test('Sort by values over an integer column', async () => {
      const table: Table<TestRecord> = columnTypesTestTables.Test;
      const first = await db.insert(table, { integerColumn: 1, stringColumn: 'one' });
      const second = await db.insert(table, { integerColumn: 2, stringColumn: 'two' });
      const third = await db.insert(table, { integerColumn: 3, stringColumn: 'three' });

      const sortQuery = new QueryBuilder<TestRecord>(table.name)
        .condition({ field: 'id', operator: 'IN', value: [first.id, second.id, third.id] })
        .sort([{ field: 'integerColumn', byValues: [3, 1] }]);
      const sortResults = await db.query(table, sortQuery);

      expect(sortResults.map((record) => record.integerColumn)).toEqual([3, 1, 2]);

      // Clean up
      const qb = new QueryBuilder<TestRecord>(table.name).condition({
        field: 'id',
        operator: 'IN',
        value: [first.id, second.id, third.id],
      });
      await db.delete(table, qb);
    });

    test('CRUD operations with undefined values', async () => {
      const testEmployee1: Omit<Employee, keyof Record> = { name: 'Veronica', jobTitle: 'Software Engineer' };
      const testEmployee2: Omit<Employee, keyof Record> = { name: 'Brent', jobTitle: undefined };
      const emplyeeTable: Table<Employee> = crudTestTables.Employee;

      // Insert operation with undefined values
      await expect(db.insert(emplyeeTable, testEmployee2)).rejects.toThrow();

      // Insert valid employee
      const insertedEmployee1 = await db.insert(emplyeeTable, testEmployee1);

      // Attempt to build query with undefined value
      expect(() => {
        new QueryBuilder<Employee>(emplyeeTable.name).condition({ field: 'jobTitle', operator: '=', value: undefined });
      }).toThrow();

      // Attempt to query
      await expect(db.query(emplyeeTable, { id: insertedEmployee1, jobTitle: undefined })).rejects.toThrow();

      // Update operation with undefined values
      await expect(db.update(emplyeeTable, { id: insertedEmployee1.id, jobTitle: undefined })).rejects.toThrow();

      // Attempt to delete
      await expect(db.delete(emplyeeTable, { id: insertedEmployee1, jobTitle: undefined })).rejects.toThrow();

      // Clean up
      const deleteValidQuery = new QueryBuilder<Employee>(emplyeeTable.name).condition({
        field: 'id',
        operator: 'IN',
        value: [insertedEmployee1.id],
      });
      await db.delete(emplyeeTable, deleteValidQuery);
    });

    test('Insert with reserved words', async () => {
      const testRecord: Omit<ReservedWordTest, keyof Record> = { name: 'Test Name', order: '1', select: 'Option 1' };
      const table: Table<ReservedWordTest> = crudTestTables.ReservedWordTest;
      const insertedRecord = await db.insert(table, testRecord);
      const fetchedRecord = await db.get(table, { id: insertedRecord.id });
      expect(fetchedRecord).toBeTruthy();
      await db.delete(table, { id: fetchedRecord.id });
    });

    test('Update with reserved words', async () => {
      const testRecord: Omit<ReservedWordTest, keyof Record> = { name: 'Test Name', order: '1', select: 'Option 1' };
      const table: Table<ReservedWordTest> = crudTestTables.ReservedWordTest;
      const insertedRecord = await db.insert(table, testRecord);
      const updateCount = await db.update(
        table,
        {
          name: 'Updated Name',
          order: '2',
          join: 'Join Option',
        },
        { id: insertedRecord.id }
      );
      expect(updateCount).toBe(1);
      const fetchedRecord = await db.get(table, { id: insertedRecord.id });
      expect(fetchedRecord.name).toBe('Updated Name');
      expect(fetchedRecord.order).toBe('2');
      expect(fetchedRecord.join).toBe('Join Option');
      await db.delete(table, { id: fetchedRecord.id });
    });

    test('Delete with reserved words', async () => {
      const testRecord: Omit<ReservedWordTest, keyof Record> = { name: 'Test Name', order: '1', select: 'Option 1' };
      const table: Table<ReservedWordTest> = crudTestTables.ReservedWordTest;
      const insertedRecord = await db.insert(table, testRecord);
      let fetchedRecord = await db.get(table, { id: insertedRecord.id });
      expect(fetchedRecord).toBeTruthy();
      const deleteCount = await db.delete(table, { id: fetchedRecord.id });
      expect(deleteCount).toBe(1);
      fetchedRecord = await db.get(table, { id: insertedRecord.id });
      expect(fetchedRecord).toBeFalsy();
    });

    test('Query with reserved words', async () => {
      const testRecord1: Omit<ReservedWordTest, keyof Record> = { name: 'Test Name 1', order: '1', select: 'Option 1' };
      const testRecord2: Omit<ReservedWordTest, keyof Record> = { name: 'Test Name 2', order: '1', select: 'Option 1' };
      const testRecord3: Omit<ReservedWordTest, keyof Record> = { name: 'Test Name 3', order: '2', select: 'Option 2' };
      const table: Table<ReservedWordTest> = crudTestTables.ReservedWordTest;
      const insertedRecord1 = await db.insert(table, testRecord1);
      const insertedRecord2 = await db.insert(table, testRecord2);
      const insertedRecord3 = await db.insert(table, testRecord3);
      const fetchedRecords = await db.query(table, { order: '1', select: 'Option 1' });
      expect(fetchedRecords.length).toBe(2);
      expect(fetchedRecords[0].name).toBe('Test Name 1');
      expect(fetchedRecords[1].name).toBe('Test Name 2');
      const qb = new QueryBuilder<ReservedWordTest>(table.name).condition({
        field: 'id',
        operator: 'IN',
        value: [insertedRecord1.id, insertedRecord2.id, insertedRecord3.id],
      });
      await db.delete(table, qb);
    });

    test('Query with sort and reserved words', async () => {
      const testRecord1: Omit<ReservedWordTest, keyof Record> = { name: 'Test Name 1', order: '1', select: 'Option 1' };
      const testRecord2: Omit<ReservedWordTest, keyof Record> = { name: 'Test Name 2', order: '2', select: 'Option 2' };
      const testRecord3: Omit<ReservedWordTest, keyof Record> = { name: 'Test Name 3', order: '3', select: 'Option 3' };
      const table: Table<ReservedWordTest> = crudTestTables.ReservedWordTest;

      const insertedRecord1 = await db.insert(table, testRecord1);
      const insertedRecord2 = await db.insert(table, testRecord2);
      const insertedRecord3 = await db.insert(table, testRecord3);

      const sortQuery = new QueryBuilder<ReservedWordTest>(table.name).sort([
        { field: 'order', byValues: ['1', '2', '3'] },
      ]);
      const sortResults = await db.query(table, sortQuery);

      // Assertions
      expect(sortResults.length).toBe(3);
      expect(sortResults[0].order).toBe('1');
      expect(sortResults[1].order).toBe('2');
      expect(sortResults[2].order).toBe('3');

      // Clean up
      const qb = new QueryBuilder<ReservedWordTest>(table.name).condition({
        field: 'id',
        operator: 'IN',
        value: [insertedRecord1.id, insertedRecord2.id, insertedRecord3.id],
      });
      await db.delete(table, qb);
    });

    test('Query with reserved words and subquery', async () => {
      const testRecord1: Omit<ReservedWordTest, keyof Record> = { name: 'Test Name 1', order: '1', select: 'Option 1' };
      const testRecord2: Omit<ReservedWordTest, keyof Record> = { name: 'Test Name 2', order: '2', select: 'Option 2' };
      const table: Table<ReservedWordTest> = crudTestTables.ReservedWordTest;

      const insertedRecord1 = await db.insert(table, testRecord1);
      const insertedRecord2 = await db.insert(table, testRecord2);

      const subQb = new QueryBuilder<ReservedWordTest>(table.name).select({ fields: ['id'] }).condition({
        field: 'select',
        operator: '=',
        value: 'Option 1',
      });

      const qb = new QueryBuilder<ReservedWordTest>(table.name).condition({
        field: 'id',
        operator: 'IN',
        value: subQb,
      });

      // Execute the query
      const results = await db.query(table, qb);
      expect(results.length).toBe(1);
      expect(results[0].name).toBe('Test Name 1');

      // Clean up
      await db.delete(table, { id: insertedRecord1.id });
      await db.delete(table, { id: insertedRecord2.id });
    }, 30000);

    describe('A not-in of a query leaves out exactly the rows the query holds', () => {
      const employeeTable: Table<Employee> = crudTestTables.Employee;
      const badgeTable: Table<Badge> = crudTestTables.Badge;
      let ada: Employee;
      let brent: Employee;
      let cassidy: Employee;
      let adas2025: Badge;
      let brents2025: Badge;
      let brents2026: Badge;
      let nobodys2026: Badge;

      const names = (employees: Employee[]) => employees.map((employee) => employee.name).sort();
      const ids = (badges: Badge[]) => badges.map((badge) => badge.id).sort();
      const theseEmployees = () =>
        new QueryBuilder<Employee>(employeeTable.name).condition({
          field: 'id',
          operator: 'IN',
          value: [ada.id, brent.id, cassidy.id],
        });
      const badgesOf = (year: number) =>
        new QueryBuilder<Badge>(badgeTable.name).condition({ field: 'year', operator: '=', value: year });
      /** Employees who hold no badge of a year. The table it reads inside holds a column named as the employee table. */
      const employeesWithNoBadgeOf = (year: number) =>
        theseEmployees().condition({
          field: 'id',
          operator: 'NOT IN',
          value: badgesOf(year).select({ fields: ['employee'] }),
        });
      /** Badges of a year whose holder is none of the employees a query of the employee table answers. */
      const badgesNotHeldBy = (year: number, employees: QueryBuilder<Employee>) =>
        badgesOf(year).condition({
          field: 'employee',
          operator: 'NOT IN',
          value: employees.select({ fields: ['id'] }),
        });

      beforeAll(async () => {
        ada = await db.insert(employeeTable, { name: 'Ada', isRemote: true });
        brent = await db.insert(employeeTable, { name: 'Brent', isRemote: false });
        cassidy = await db.insert(employeeTable, { name: 'Cassidy', isRemote: false });
        const heldBy = (employee: Employee) => new Reference<Employee>(employeeTable.name, employee.id);
        adas2025 = await db.insert(badgeTable, { employee: heldBy(ada), year: 2025 });
        brents2025 = await db.insert(badgeTable, { employee: heldBy(brent), year: 2025 });
        brents2026 = await db.insert(badgeTable, { employee: heldBy(brent), year: 2026 });
        nobodys2026 = await db.insert(badgeTable, { employee: null, year: 2026 });
      }, 30000);

      afterAll(async () => {
        await db.delete(
          badgeTable,
          new QueryBuilder<Badge>(badgeTable.name).condition({
            field: 'id',
            operator: 'IN',
            value: [adas2025.id, brents2025.id, brents2026.id, nobodys2026.id],
          })
        );
        await db.delete(employeeTable, theseEmployees());
      }, 30000);

      test('it leaves out the rows the query holds and no other', async () => {
        // The badges of 2025 whose holder does not work remotely: Ada does, so hers is left out
        const remote = theseEmployees().condition({ field: 'isRemote', operator: '=', value: true });
        expect(ids(await db.query(badgeTable, badgesNotHeldBy(2025, remote)))).toEqual(ids([brents2025]));
      });

      test('an inner row with no value does not empty the answer', async () => {
        // The badges of 2026 are Brent's and one nobody holds
        expect(names(await db.query(employeeTable, employeesWithNoBadgeOf(2026)))).toEqual(['Ada', 'Cassidy']);
      });

      test('an outer row with no value is kept', async () => {
        // Of the badges of 2026, nobody's is not a remote employee's either
        const remote = theseEmployees().condition({ field: 'isRemote', operator: '=', value: true });
        expect(ids(await db.query(badgeTable, badgesNotHeldBy(2026, remote)))).toEqual(ids([brents2026, nobodys2026]));
      });

      test('a query of the same table inside answers as one of another table does', async () => {
        // The badges of 2025 whose holder holds no badge of 2026, asked of the badge table itself, are the badges of
        // 2025 whose holder is not Brent, asked through the employee table
        const heldIn2026 = badgesOf(2026)
          .condition({ field: 'employee', operator: 'IS NOT NULL' })
          .select({ fields: ['employee'] });
        const ofTheSameTable = badgesOf(2025).condition({ field: 'employee', operator: 'NOT IN', value: heldIn2026 });
        const brentAlone = theseEmployees().condition({ field: 'name', operator: '=', value: 'Brent' });
        const ofAnotherTable = badgesNotHeldBy(2025, brentAlone);

        const answered = ids(await db.query(badgeTable, ofTheSameTable));
        expect(answered).toEqual(ids([adas2025]));
        expect(answered).toEqual(ids(await db.query(badgeTable, ofAnotherTable)));
      });

      test("an inner table that holds a column named as the statement's table answers the same rows", async () => {
        // The badges of 2025 are Ada's and Brent's: no value is empty, so the rows are the ones NOT IN names
        expect(names(await db.query(employeeTable, employeesWithNoBadgeOf(2025)))).toEqual(['Cassidy']);
      });

      test('an update by such a condition changes exactly those rows', async () => {
        const updateCount = await db.update(
          employeeTable,
          { department: 'No badge of 2026' },
          employeesWithNoBadgeOf(2026)
        );
        expect(updateCount).toBe(2);
        const updated = await db.query(
          employeeTable,
          theseEmployees().condition({ field: 'department', operator: '=', value: 'No badge of 2026' })
        );
        expect(names(updated)).toEqual(['Ada', 'Cassidy']);
      });
    });

    test('Case sensitivity', async () => {
      const testEmployee: Omit<Employee, keyof Record> = {
        name: 'Veronica',
        jobTitle: 'Software ENGINEER',
        isRemote: true,
        startDate: new Date('2024-04-01T00:00:00Z'),
      };
      const emplyeeTable: Table<Employee> = crudTestTables.Employee;
      const insertedEmployee = await db.insert(emplyeeTable, testEmployee);

      const queryNameInsensitive = new QueryBuilder<Employee>(emplyeeTable.name).condition(
        {
          field: 'jobTitle',
          operator: '=',
          value: 'SOFTWARE engineer',
        },
        undefined,
        false
      );
      const nameResultsIns = await db.query(emplyeeTable, queryNameInsensitive);
      expect(nameResultsIns.length).toBe(1);

      const queryNameSensitive = new QueryBuilder<Employee>(emplyeeTable.name).condition({
        field: 'jobTitle',
        operator: '=',
        value: 'SOFTWARE ENGINEER',
      });
      const nameResultsSens = await db.query(emplyeeTable, queryNameSensitive);
      expect(nameResultsSens.length).toBe(0);

      await db.delete(emplyeeTable, { id: insertedEmployee.id });
    });
  };
};
