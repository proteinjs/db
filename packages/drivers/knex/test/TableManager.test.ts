import { ObjectColumn, PropertyIndexSchema, Table, withRecordColumns } from '@proteinjs/db';
import { tableManagerTests } from '@proteinjs/db/test';
import { KnexDriver } from '@proteinjs/db-driver-knex';
import { KnexColumnTypeFactory } from '../src/KnexColumnTypeFactory';
import { getDropTestTable } from './util/getDropTestTable';
import '../generated/test/index';

const knexDriver = new KnexDriver({
  host: 'localhost',
  user: 'root',
  password: '',
  dbName: 'test',
});

describe('Table Manager Tests', () => {
  tableManagerTests(knexDriver, getDropTestTable(knexDriver), new KnexColumnTypeFactory().getType)();

  /**
   * This driver's own part of a property index (`ColumnOptions.propertyIndex`): its package never
   * says that its transactions keep a row and its index rows in order
   * (`TableManager.keepingPropertyIndexes`), so a table that declares one does not load here.
   */
  describe('a table that declares a property index', () => {
    const dropTable = getDropTestTable(knexDriver);
    const declaring: Table<any> = new (class extends Table<any> {
      name = 'db_test_tm_fact_sheet';
      columns = withRecordColumns<any>({
        facts: new ObjectColumn('facts', { propertyIndex: {} }),
      });
    })();
    /** The table and the two tables the library makes for its declaration. */
    const itsTables = () => [declaring, ...new PropertyIndexSchema().derivedTablesOf(declaring)];
    const dropItsTables = async () => {
      for (const table of itsTables().reverse()) {
        await dropTable(table);
      }
    };

    beforeEach(dropItsTables);
    afterEach(dropItsTables);

    test('it is refused at load, by the table and the column, and none of its tables is made', async () => {
      const tableManager = knexDriver.getTableManager();

      await expect(tableManager.loadTable(declaring)).rejects.toThrow(
        `(${declaring.name}) propertyIndex cannot be declared on 'facts': this driver does not support a property index`
      );
      for (const table of itsTables()) {
        expect(await tableManager.tableExists(table)).toBe(false);
      }
    });
  });
});
