import {
  withRecordColumns,
  Record,
  BooleanColumn,
  DateColumn,
  IntegerColumn,
  Reference,
  ReferenceColumn,
  StringColumn,
  Table,
} from '@proteinjs/db';

export interface Employee extends Record {
  name: string;
  department?: string;
  jobTitle?: string | null;
  isRemote?: boolean;
  startDate?: Date;
  object?: string;
}

export class EmployeeTestTable extends Table<Employee> {
  name = 'db_test_employee';
  columns: Table<Employee>['columns'] = withRecordColumns<Employee>({
    name: new StringColumn('name'),
    department: new StringColumn('department'),
    isRemote: new BooleanColumn('is_remote'),
    jobTitle: new StringColumn('job_title'),
    startDate: new DateColumn('start_date'),
    object: new StringColumn('object'),
  });
}

export interface ReservedWordTest extends Record {
  name: string;
  order?: string;
  select?: string;
  join?: string;
}

export class ReservedWordTestTable extends Table<ReservedWordTest> {
  name = 'db_test_reserved_word';
  columns: Table<ReservedWordTest>['columns'] = withRecordColumns<ReservedWordTest>({
    name: new StringColumn('name'),
    order: new StringColumn('order'),
    select: new StringColumn('select'),
    join: new StringColumn('join'),
  });
}

export interface Badge extends Record {
  /** The employee who holds the badge. A badge nobody holds has no value here. */
  employee?: Reference<Employee> | null;
  year?: number;
}

/**
 * A child table as they are commonly declared: its reference column carries the exact name of the table it points
 * at. So a statement on the employee table that reads this table inside one of its conditions meets a column named
 * as the statement's own table.
 */
export class BadgeTestTable extends Table<Badge> {
  name = 'db_test_badge';
  columns: Table<Badge>['columns'] = withRecordColumns<Badge>({
    employee: new ReferenceColumn<Employee>('db_test_employee', 'db_test_employee', false),
    year: new IntegerColumn('year'),
  });
}

export const crudTestTables = {
  Employee: new EmployeeTestTable() as Table<Employee>,
  ReservedWordTest: new ReservedWordTestTable() as Table<ReservedWordTest>,
  Badge: new BadgeTestTable() as Table<Badge>,
};
