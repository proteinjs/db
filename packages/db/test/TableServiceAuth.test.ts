import { SourceRepository } from '@proteinjs/reflection';
import { UserAuth } from '@proteinjs/user-auth';
import { Logger } from '@proteinjs/logger';
import { QueryBuilder } from '@proteinjs/db-query';
import { Serializer } from '@proteinjs/serializer';
import { QueryBuilderFactory } from '../src/QueryBuilderFactory';
import { Table } from '../src/Table';
import { withRecordColumns, Record } from '../src/Record';
import { DynamicReferenceColumn, ReferenceColumn, StringColumn } from '../src/Columns';
import { Reference } from '../src/reference/Reference';
import { TableAuth } from '../src/auth/TableAuth';
import { TableServiceAuth } from '../src/auth/TableServiceAuth';
import { HeldQueryOptions } from '../src/Db';
import { TransactionRunner } from '../src/transaction/TransactionRunner';

/**
 * Covers the service-path (RPC) table auth gate:
 * - per-operation `service` grants (query stays open while writes are role-gated)
 * - `canDelete` honoring the `delete` grant (not `query` — the pre-fix behavior let any
 *   authenticated user delete from read-only tables)
 * - `auth.serviceProtectedColumns`: columns that can never be SET via the service path,
 *   rejected with a clean `ServiceError` (message passes through to the client verbatim)
 * - denials cross the wire as a `ServiceError` naming the table and operation — a denied query
 *   must be distinguishable from an empty one at the surface that shows it (the admin Sessions
 *   table read "no rows" while every query behind it was denied, 2026-08). A boolean `false`
 *   here collapses into the generic run-service denial.
 *
 * - a transaction's operations are held to the same gate, each to its own table's door: the
 *   transaction runner's service declaration asks `TableServiceAuth` for every operation of a request,
 *   and for the read of every row the request declares it waits for
 *
 * `UserAuth` reads from a static repo; tests stub it directly per identity — no server needed.
 */

interface Doc extends Record {
  title: string;
  owner?: string | null;
}

/** Mirrors the flow run-graph tables: reads authenticated, writes admin-only. */
class ServerWrittenTable extends Table<Doc> {
  public name = 'server_written_test';
  public auth: Table<Doc>['auth'] = {
    db: { all: 'authenticated' },
    service: { query: 'authenticated', insert: ['admin'], update: ['admin'], delete: ['admin'] },
  };
  public columns = withRecordColumns<Doc>({
    title: new StringColumn('title'),
    owner: new StringColumn('owner'),
  });
}

/** Mirrors the chat table: client-writable, but `owner` is reserved to server code. */
class ProtectedColumnTable extends Table<Doc> {
  public name = 'protected_column_test';
  public auth: Table<Doc>['auth'] = {
    db: { all: 'authenticated' },
    service: { all: 'authenticated' },
    serviceProtectedColumns: ['owner'],
  };
  public columns = withRecordColumns<Doc>({
    title: new StringColumn('title'),
    owner: new StringColumn('owner'),
  });
}

/**
 * Mirrors the admin tables surfaced in the settings menu (user, invite, session, migration):
 * NO auth block at all — the default-deny contract makes them admin-only through the service path.
 */
class NoAuthTable extends Table<Doc> {
  public name = 'no_auth_test';
  public columns = withRecordColumns<Doc>({
    title: new StringColumn('title'),
    owner: new StringColumn('owner'),
  });
}

/**
 * Mirrors the user table's shape: doors keyed to an abstract PERMISSION resolved through the
 * consumer mapping, with a service-protected column reserved to a dedicated service.
 */
class PermissionGatedTable extends Table<Doc> {
  public name = 'permission_gated_test';
  public auth: Table<Doc>['auth'] = {
    service: {
      query: { permission: 'users' },
      update: { permission: 'users' },
    },
    serviceProtectedColumns: ['owner'],
  };
  public columns = withRecordColumns<Doc>({
    title: new StringColumn('title'),
    owner: new StringColumn('owner'),
  });
}

/** Read-only intent: only `query` granted (the canDelete-regression shape). */
class ReadOnlyTable extends Table<Doc> {
  public name = 'read_only_test';
  public auth: Table<Doc>['auth'] = {
    db: { query: 'authenticated' },
    service: { query: 'authenticated' },
  };
  public columns = withRecordColumns<Doc>({
    title: new StringColumn('title'),
    owner: new StringColumn('owner'),
  });
}

/** Read through the Db by any signed-in person; the table service's door is left to the default (an admin). */
class DbOnlyTable extends Table<Doc> {
  public name = 'db_only_test';
  public auth: Table<Doc>['auth'] = {
    db: { query: 'authenticated' },
  };
  public columns = withRecordColumns<Doc>({
    title: new StringColumn('title'),
    owner: new StringColumn('owner'),
  });
}

interface Note extends Record {
  title: string;
  /** A row of this table. */
  under?: Reference<Note> | null;
  /** A row of the table read through the Db alone (`DbOnlyTable`). */
  about?: Reference<Doc> | null;
  /** A row of the table the record names beside it (`onTable`). */
  on?: Reference<Doc> | null;
  onTable?: string | null;
}

/** A person's own rows, each able to name other rows: one of this table, one of `DbOnlyTable`, one of a table the row names. */
class NamingRowsTable extends Table<Note> {
  public name = 'naming_rows_test';
  public auth: Table<Note>['auth'] = {
    db: { all: 'authenticated' },
    service: { all: 'authenticated' },
  };
  public columns = withRecordColumns<Note>({
    title: new StringColumn('title'),
    under: new ReferenceColumn<Note>('under', this.name, false),
    about: new ReferenceColumn<Doc>('about', new DbOnlyTable().name, false),
    on: new DynamicReferenceColumn<Doc>('on_row', 'on_table'),
    onTable: new StringColumn('on_table'),
  });
}

/** Written and deleted through the service by any signed-in person; the service declares no door for a read of it. */
class WrittenNotReadTable extends Table<Doc> {
  public name = 'written_not_read_test';
  public auth: Table<Doc>['auth'] = {
    db: { all: 'authenticated' },
    service: { insert: 'authenticated', update: 'authenticated', delete: 'authenticated' },
  };
  public columns = withRecordColumns<Doc>({
    title: new StringColumn('title'),
    owner: new StringColumn('owner'),
  });
}

type UserAuthInternals = {
  userRepo?: { getUser: () => { email: string; roles: string[] } };
  permissionRolesMapping?: { getRoles: (permission: string) => string[] | undefined };
};

const setUser = (roles: string[]) => {
  (UserAuth as unknown as UserAuthInternals).userRepo = {
    getUser: () => ({ email: 'user@test.local', roles }),
  };
};

const setMapping = (mapping: { [permission: string]: string[] }) => {
  (UserAuth as unknown as UserAuthInternals).permissionRolesMapping = {
    getRoles: (permission: string) => mapping[permission],
  };
};

const auth = () => new TableServiceAuth();

type RegistryInternals = { objectCache: { [qualifiedName: string]: unknown[] } };
/** The tables the process declares, as `tableByName` reads them. */
const registry = () => (SourceRepository.get() as unknown as RegistryInternals).objectCache;

/** A denial must be a client-safe ServiceError naming the table and operation. */
const expectDenied = (fn: () => unknown, message: string) => {
  let thrown: any;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  expect(thrown?.name).toBe('ServiceError');
  expect(thrown?.message).toBe(message);
};

describe('TableServiceAuth — per-operation service grants', () => {
  afterEach(() => {
    (UserAuth as unknown as UserAuthInternals).userRepo = undefined;
  });

  it('authenticated non-admin: reads allowed, writes denied on a server-written table', () => {
    setUser([]);
    const table = new ServerWrittenTable();
    expect(auth().canAccess('query', [table, {}])).toBe(true);
    expect(auth().canAccess('get', [table, { id: 'x' }])).toBe(true);
    expect(auth().canAccess('getRowCount', [table, {}])).toBe(true);
    expectDenied(
      () => auth().canAccess('insert', [table, { title: 't' }]),
      'User is not authorized to insert records into table: server_written_test'
    );
    expectDenied(
      () => auth().canAccess('update', [table, { id: 'x', title: 't' }]),
      'User is not authorized to update records in table: server_written_test'
    );
    expectDenied(
      () => auth().canAccess('delete', [table, { id: 'x' }]),
      'User is not authorized to delete records from table: server_written_test'
    );
  });

  it('admin: writes allowed on a server-written table', () => {
    setUser(['admin']);
    const table = new ServerWrittenTable();
    expect(auth().canAccess('insert', [table, { title: 't' }])).toBe(true);
    expect(auth().canAccess('update', [table, { id: 'x', title: 't' }])).toBe(true);
    expect(auth().canAccess('delete', [table, { id: 'x' }])).toBe(true);
  });

  it('delete requires the delete grant — a query-only table is not deletable', () => {
    setUser([]);
    const table = new ReadOnlyTable();
    expect(auth().canAccess('query', [table, {}])).toBe(true);
    expectDenied(
      () => auth().canAccess('delete', [table, { id: 'x' }]),
      'User is not authorized to delete records from table: read_only_test'
    );
  });
});

describe('TableServiceAuth — permission-keyed doors (the user table shape)', () => {
  afterEach(() => {
    (UserAuth as unknown as UserAuthInternals).userRepo = undefined;
    (UserAuth as unknown as UserAuthInternals).permissionRolesMapping = undefined;
  });

  it(`grants a holder of the consumer's mapped role; denies without the role`, () => {
    const table = new PermissionGatedTable();
    setMapping({ users: ['support'] });

    setUser(['support']);
    expect(auth().canAccess('query', [table, {}])).toBe(true);
    expect(auth().canAccess('update', [table, { id: 'x', title: 't' }])).toBe(true);

    setUser(['dev']);
    expectDenied(
      () => auth().canAccess('query', [table, {}]),
      'User is not authorized to query table: permission_gated_test'
    );
  });

  it('denies everyone but admin when no mapping is registered (default deny)', () => {
    const table = new PermissionGatedTable();
    setUser(['support']);
    expectDenied(
      () => auth().canAccess('query', [table, {}]),
      'User is not authorized to query table: permission_gated_test'
    );

    setUser(['admin']);
    expect(auth().canAccess('query', [table, {}])).toBe(true);
  });

  it('operations without a grant stay closed even for permission holders (and admin)', () => {
    const table = new PermissionGatedTable();
    setMapping({ users: ['support'] });
    setUser(['support']);
    expectDenied(
      () => auth().canAccess('insert', [table, { title: 't' }]),
      'User is not authorized to insert records into table: permission_gated_test'
    );
    // An auth block with no grant for the operation is a deliberate lock, not an admin default —
    // the audit-table shape (role_grant_event) depends on this.
    setUser(['admin']);
    expectDenied(
      () => auth().canAccess('delete', [table, { id: 'x' }]),
      'User is not authorized to delete records from table: permission_gated_test'
    );
  });

  it('the protected column stays unwritable even for a permission holder with the update grant', () => {
    const table = new PermissionGatedTable();
    setMapping({ users: ['support'] });
    setUser(['support']);
    expectDenied(
      () => auth().canAccess('update', [table, { id: 'x', owner: 'someone' }]),
      "Column 'owner' cannot be written via the db service on table: permission_gated_test"
    );
  });
});

describe('TableServiceAuth — default deny (no auth block)', () => {
  afterEach(() => {
    (UserAuth as unknown as UserAuthInternals).userRepo = undefined;
  });

  it('denies every operation to an authenticated non-admin, naming the table (never a silent false)', () => {
    setUser([]);
    const table = new NoAuthTable();
    const queryDenial = 'User is not authorized to query table: no_auth_test';
    expectDenied(() => auth().canAccess('query', [table, {}]), queryDenial);
    expectDenied(() => auth().canAccess('get', [table, { id: 'x' }]), queryDenial);
    expectDenied(() => auth().canAccess('getRowCount', [table, {}]), queryDenial);
    expectDenied(
      () => auth().canAccess('insert', [table, { title: 't' }]),
      'User is not authorized to insert records into table: no_auth_test'
    );
    expectDenied(
      () => auth().canAccess('update', [table, { id: 'x', title: 't' }]),
      'User is not authorized to update records in table: no_auth_test'
    );
    expectDenied(
      () => auth().canAccess('delete', [table, { id: 'x' }]),
      'User is not authorized to delete records from table: no_auth_test'
    );
  });

  it('allows every operation for an admin', () => {
    setUser(['admin']);
    const table = new NoAuthTable();
    expect(auth().canAccess('query', [table, {}])).toBe(true);
    expect(auth().canAccess('get', [table, { id: 'x' }])).toBe(true);
    expect(auth().canAccess('getRowCount', [table, {}])).toBe(true);
    expect(auth().canAccess('insert', [table, { title: 't' }])).toBe(true);
    expect(auth().canAccess('update', [table, { id: 'x', title: 't' }])).toBe(true);
    expect(auth().canAccess('delete', [table, { id: 'x' }])).toBe(true);
  });

  it('the multi-row insert is a server-side door only: the service refuses it, admin included', () => {
    setUser(['admin']);
    const table = new NoAuthTable();
    const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    try {
      expect(auth().canAccess('insertMany', [table, [{ title: 't' }]])).toBe(false);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('asking whether a row is within the caller’s reach is a call for the server’s own code: the service refuses it, admin included, and a transaction does not queue it', async () => {
    setUser(['admin']);
    const table = new NoAuthTable();
    const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    try {
      expect(auth().canAccess('canReach', [table, 'x'])).toBe(false);
    } finally {
      errorSpy.mockRestore();
    }
    const notQueued = [{ name: 'canReach', args: [table, 'x'] }] as unknown as Parameters<TransactionRunner['run']>[0];
    await expect(new TransactionRunner().run(notQueued)).rejects.toThrow(
      /a transaction runs only the operations a transaction queues/
    );
  });
});

describe('TableServiceAuth — updateArrayMembership / updatePreserving (update parity)', () => {
  afterEach(() => {
    (UserAuth as unknown as UserAuthInternals).userRepo = undefined;
  });

  const membership = (columnPropertyName: string) => ({
    recordId: 'x',
    columnPropertyName,
    ops: [{ op: 'add', id: 'm1', afterId: null }],
  });

  it('both verbs are gated by the update grant: denied for non-admin, allowed for admin', () => {
    setUser([]);
    const table = new ServerWrittenTable();
    const updateDenial = 'User is not authorized to update records in table: server_written_test';
    expectDenied(() => auth().canAccess('updateArrayMembership', [table, membership('title')]), updateDenial);
    expectDenied(
      () =>
        auth().canAccess('updatePreserving', [
          table,
          { id: 'x', title: 't' },
          [{ columnPropertyName: 'title', paths: ['content'] }],
        ]),
      updateDenial
    );

    setUser(['admin']);
    expect(auth().canAccess('updateArrayMembership', [table, membership('title')])).toBe(true);
    expect(
      auth().canAccess('updatePreserving', [
        table,
        { id: 'x', title: 't' },
        [{ columnPropertyName: 'title', paths: ['content'] }],
      ])
    ).toBe(true);
  });

  it('default deny (no auth block): both verbs denied for non-admin with the update denial', () => {
    setUser([]);
    const table = new NoAuthTable();
    const updateDenial = 'User is not authorized to update records in table: no_auth_test';
    expectDenied(() => auth().canAccess('updateArrayMembership', [table, membership('title')]), updateDenial);
    expectDenied(() => auth().canAccess('updatePreserving', [table, { id: 'x', title: 't' }, []]), updateDenial);
  });

  it('updateArrayMembership cannot target a serviceProtectedColumn (its payload names the column, not record fields)', () => {
    setUser([]);
    const table = new ProtectedColumnTable();
    expectDenied(
      () => auth().canAccess('updateArrayMembership', [table, membership('owner')]),
      "Column 'owner' cannot be written via the db service on table: protected_column_test"
    );
    expect(auth().canAccess('updateArrayMembership', [table, membership('title')])).toBe(true);
  });

  it('updatePreserving runs the record-shaped protected-column check on its payload', () => {
    setUser([]);
    const table = new ProtectedColumnTable();
    expectDenied(
      () => auth().canAccess('updatePreserving', [table, { id: 'x', owner: 'someone' }, []]),
      "Column 'owner' cannot be written via the db service on table: protected_column_test"
    );
    expect(auth().canAccess('updatePreserving', [table, { id: 'x', title: 't', owner: null }, []])).toBe(true);
  });
});

describe('TableServiceAuth — serviceProtectedColumns', () => {
  afterEach(() => {
    (UserAuth as unknown as UserAuthInternals).userRepo = undefined;
  });

  it('rejects a service insert that sets a protected column, with a clean ServiceError', () => {
    setUser([]);
    const table = new ProtectedColumnTable();
    // The rejection must be a ServiceError (name-tagged — instanceof is unreliable across the
    // service package's compile target) so ServiceRouter returns its message verbatim as the 400.
    let thrown: any;
    try {
      auth().canAccess('insert', [table, { title: 't', owner: 'someone' }]);
    } catch (error) {
      thrown = error;
    }
    expect(thrown?.name).toBe('ServiceError');
    expect(thrown?.message).toBe("Column 'owner' cannot be written via the db service on table: protected_column_test");
  });

  it('rejects a service update that sets a protected column', () => {
    setUser([]);
    const table = new ProtectedColumnTable();
    expect(() => auth().canAccess('update', [table, { id: 'x', owner: 'someone' }])).toThrow(
      "Column 'owner' cannot be written via the db service"
    );
  });

  it('allows service writes that leave the protected column absent or null', () => {
    setUser([]);
    const table = new ProtectedColumnTable();
    expect(auth().canAccess('insert', [table, { title: 't' }])).toBe(true);
    expect(auth().canAccess('insert', [table, { title: 't', owner: null }])).toBe(true);
    expect(auth().canAccess('update', [table, { id: 'x', title: 't2', owner: undefined }])).toBe(true);
  });

  it('never gates reads', () => {
    setUser([]);
    const table = new ProtectedColumnTable();
    expect(auth().canAccess('query', [table, { owner: 'someone' }])).toBe(true);
  });
});

describe('a transaction is held, operation by operation, to each table’s own service door', () => {
  afterEach(() => {
    (UserAuth as unknown as UserAuthInternals).userRepo = undefined;
  });

  /**
   * Whether the service layer would run a transaction of these operations for the session's person, read from the
   * runner's own declaration the way the service layer reads any service's: its `canAccess` when it declares one,
   * else its door for every signed-in person.
   */
  const mayRun = (ops: unknown[], options?: unknown): boolean => {
    const declared = new TransactionRunner().serviceMetadata?.auth as {
      canAccess?: (methodName: string, args: unknown[]) => boolean;
      allUsers?: boolean;
    };
    const args = options === undefined ? [ops] : [ops, options];
    return declared.canAccess ? declared.canAccess('run', args) : !!declared.allUsers && UserAuth.isLoggedIn();
  };

  it('a person with no role: each write to a server-written table is refused in the door’s own words, and one such operation refuses the whole request', () => {
    setUser([]);
    const table = new ServerWrittenTable();
    expectDenied(
      () => mayRun([{ name: 'insert', args: [table, { title: 't' }] }]),
      'User is not authorized to insert records into table: server_written_test'
    );
    for (const update of [
      { name: 'update', args: [table, { id: 'x', title: 't' }] },
      { name: 'updatePreserving', args: [table, { id: 'x', title: 't' }, []] },
      { name: 'updateArrayMembership', args: [table, { recordId: 'x', columnPropertyName: 'title', ops: [] }] },
    ]) {
      expectDenied(() => mayRun([update]), 'User is not authorized to update records in table: server_written_test');
    }
    expectDenied(
      () => mayRun([{ name: 'delete', args: [table, { id: 'x' }] }]),
      'User is not authorized to delete records from table: server_written_test'
    );
    expectDenied(
      () =>
        mayRun([
          { name: 'update', args: [new ProtectedColumnTable(), { id: 'x', title: 't' }] },
          { name: 'delete', args: [table, { id: 'x' }] },
        ]),
      'User is not authorized to delete records from table: server_written_test'
    );
  });

  it('a column a table closes to a service write is closed to a transaction’s write', () => {
    setUser([]);
    const table = new ProtectedColumnTable();
    for (const write of [
      { name: 'insert', args: [table, { title: 't', owner: 'someone' }] },
      { name: 'update', args: [table, { id: 'x', owner: 'someone' }] },
      { name: 'updatePreserving', args: [table, { id: 'x', owner: 'someone' }, []] },
      { name: 'updateArrayMembership', args: [table, { recordId: 'x', columnPropertyName: 'owner', ops: [] }] },
    ]) {
      expectDenied(
        () => mayRun([write]),
        "Column 'owner' cannot be written via the db service on table: protected_column_test"
      );
    }
  });

  it('what the doors admit is run: a person’s writes to a table open to them, an admin’s to a server-written one; with no one signed in, nothing', () => {
    const open = new ProtectedColumnTable();
    const aPersonsWrites = [
      { name: 'insert', args: [open, { title: 't' }] },
      { name: 'update', args: [open, { id: 'x', title: 't2', owner: null }] },
      { name: 'delete', args: [open, { id: 'x' }] },
    ];
    setUser([]);
    expect(mayRun(aPersonsWrites)).toBe(true);
    setUser(['admin']);
    expect(mayRun([{ name: 'insert', args: [new ServerWrittenTable(), { title: 't' }] }])).toBe(true);
    (UserAuth as unknown as UserAuthInternals).userRepo = undefined;
    expect(mayRun([])).toBe(false);
    expect(mayRun(aPersonsWrites)).toBe(false);
  });

  it('a write’s wait is a read of each row it declares: that row’s table is asked for its own service door, and one that refuses the person refuses the whole request', () => {
    const naming = new NamingRowsTable();
    const dbOnly = new DbOnlyTable();
    const readable = new ReadOnlyTable();
    const written = new WrittenNotReadTable();
    const row = (table: Table<any>, id: string) => new Reference<any>(table.name, id);
    const insert = (record: Partial<Note>) => [
      { name: 'insert', args: [naming, { id: 'new', title: 't', ...record }] },
    ];
    const refusedAt = (table: Table<any>) => `User is not authorized to query table: ${table.name}`;
    const declared = registry()['@proteinjs/db/Table'];
    registry()['@proteinjs/db/Table'] = [naming, dbOnly, readable, written];
    try {
      setUser([]);
      // Rows of tables the person reads through the service: the table's own, and one the record names.
      const readThroughTheService = insert({ under: row(naming, 'u'), on: row(dbOnly, 'r'), onTable: readable.name });
      expect(mayRun(readThroughTheService, { afterRows: ['u', 'r'] })).toBe(true);
      expect(mayRun([{ name: 'update', args: [naming, { id: 'u', title: 't2' }] }], { afterRows: ['u'] })).toBe(true);

      // A row of a table the Db's own door admits the person to and the service's does not: the service's is
      // asked, whether the table is the column's own, the one the record names, or the one the reference carries.
      expect(new TableAuth().canPerform(dbOnly, 'query', 'db')).toBe(true);
      for (const ops of [
        insert({ about: row(dbOnly, 'd') }),
        insert({ on: row(readable, 'd'), onTable: dbOnly.name }),
        insert({ on: row(dbOnly, 'd') }),
      ]) {
        expectDenied(() => mayRun(ops, { afterRows: ['d'] }), refusedAt(dbOnly));
        // The same row named and not waited for is read by no wait: the request is held as its operations are.
        expect(mayRun(ops)).toBe(true);
        expect(mayRun(ops, { afterRows: [] })).toBe(true);
      }

      // One such row among the rows a request declares refuses the request.
      expectDenied(
        () => mayRun(insert({ under: row(naming, 'u'), about: row(dbOnly, 'd') }), { afterRows: ['u', 'd'] }),
        refusedAt(dbOnly)
      );

      // A row the operations name in two tables is read from both: each table's door is asked.
      expectDenied(
        () => mayRun(insert({ under: row(naming, 'x'), about: row(dbOnly, 'x') }), { afterRows: ['x'] }),
        refusedAt(dbOnly)
      );

      // The row an operation targets is read by the wait like any other: its table's door for a read is asked
      // too, whichever operation targets it.
      for (const targeting of [
        { name: 'update', args: [written, { id: 'w', title: 't' }] },
        { name: 'updatePreserving', args: [written, { id: 'w', title: 't' }, []] },
        { name: 'updateArrayMembership', args: [written, { recordId: 'w', columnPropertyName: 'title', ops: [] }] },
        { name: 'delete', args: [written, { id: 'w' }] },
      ]) {
        expect(mayRun([targeting])).toBe(true);
        expectDenied(() => mayRun([targeting], { afterRows: ['w'] }), refusedAt(written));
      }

      // A declaration the wait itself refuses is refused here in the same words, never passed on to be read: an
      // id none of the operations name, a row of a table nobody declared, a declaration that is no list.
      expectDenied(
        () => mayRun(readThroughTheService, { afterRows: ['u', 'some-other-row'] }),
        'TransactionRunner: afterRows names rows none of the operations reference (some-other-row) — the write was not run'
      );
      expectDenied(
        () => mayRun(insert({ on: row(readable, 'd'), onTable: 'a_table_nobody_declared' }), { afterRows: ['d'] }),
        'Unable to find table: a_table_nobody_declared'
      );
      let noList: any;
      try {
        mayRun(readThroughTheService, { afterRows: 'u' });
      } catch (error) {
        noList = error;
      }
      expect(noList?.name).toBe('ServiceError');

      // The service's door admits an admin to that table, and so the wait's read of its row.
      setUser(['admin']);
      expect(mayRun(insert({ about: row(dbOnly, 'd') }), { afterRows: ['d'] })).toBe(true);
    } finally {
      if (declared) {
        registry()['@proteinjs/db/Table'] = declared;
      } else {
        delete registry()['@proteinjs/db/Table'];
      }
    }
  });
});

/**
 * A query that comes through the service is a DESCRIPTION of rows of the table asked: a builder read from a
 * text. The door reads it the way the Db will (`QueryBuilder.rebuiltFrom`): it has to describe a query of
 * that table, and each query inside it is a query of a table of its own, so that table's service door is
 * asked too. A query written as an object holds values. The query of an update or a delete says which rows
 * and nothing else. (The Db then builds its own builder from the same description and adds each table's
 * column queries: `DbIsSystem.test.ts` holds those cases.)
 */
describe('a query that comes through the service is a description of rows of the table asked', () => {
  let registered: unknown[] | undefined;

  const asked = new ProtectedColumnTable();
  const another = new NoAuthTable();
  const readable = new ReadOnlyTable();
  const dbOnly = new DbOnlyTable();
  /** A builder as a text gives it to the service: written and read by the serializer, every builder inside it too. */
  const read = <T>(qb: QueryBuilder<T>): QueryBuilder<T> => Serializer.deserialize(Serializer.serialize(qb));
  const of = (table: { name: string }) => new QueryBuilder<Doc>(table.name).select({ fields: ['id'] });
  const holding = (inner: unknown): QueryBuilder<Doc>[] => [
    read(new QueryBuilder<Doc>(asked.name).condition({ field: 'id', operator: 'IN', value: inner as any })),
    read(new QueryBuilder<Doc>(asked.name).condition({ field: 'id', operator: 'IN', value: ['x', inner] as any })),
    read(new QueryBuilder<Doc>(asked.name).sort([{ field: 'id', byValues: [inner] as any }])),
  ];

  beforeAll(() => {
    registered = registry()['@proteinjs/db/Table'];
    registry()['@proteinjs/db/Table'] = [asked, another, readable, dbOnly];
  });

  afterAll(() => {
    if (registered) {
      registry()['@proteinjs/db/Table'] = registered;
    } else {
      delete registry()['@proteinjs/db/Table'];
    }
  });

  beforeEach(() => {
    setUser([]);
  });

  afterEach(() => {
    (UserAuth as unknown as UserAuthInternals).userRepo = undefined;
  });

  it('a query built for another table is refused, on every road that takes a query', () => {
    const refusal = `A query built for another table cannot be run via the db service on table: ${asked.name}`;
    for (const method of ['query', 'get', 'getRowCount', 'delete']) {
      expectDenied(() => auth().canAccess(method, [asked, read(of(another))]), refusal);
    }
    expectDenied(() => auth().canAccess('update', [asked, { title: 't2' }, read(of(another))]), refusal);
  });

  it('a query inside a query is a query of a table of its own: that table’s service door is asked', () => {
    for (const query of holding(of(another))) {
      expectDenied(
        () => auth().canAccess('query', [asked, query]),
        `User is not authorized to query table: ${another.name}`
      );
    }
    for (const query of holding(of(readable))) {
      expect(auth().canAccess('query', [asked, query])).toBe(true);
    }
    expectDenied(
      () => auth().canAccess('delete', [asked, holding(of(another))[0]]),
      `User is not authorized to query table: ${another.name}`
    );
    expectDenied(
      () => auth().canAccess('update', [asked, { title: 't2' }, holding(of(another))[0]]),
      `User is not authorized to query table: ${another.name}`
    );
    expectDenied(
      () => auth().canAccess('query', [asked, holding(of({ name: 'a_table_nobody_declared' }))[0]]),
      `A query within a query names no table: it cannot be run via the db service on table: ${asked.name}`
    );
  });

  it('a query written as an object holds values, not a query', () => {
    const refusal = `A query written as an object holds values, not a query: it cannot be run via the db service on table: ${asked.name}`;
    expectDenied(() => auth().canAccess('query', [asked, { id: read(of(readable)) }]), refusal);
    expectDenied(() => auth().canAccess('query', [asked, { id: ['x', read(of(readable))] }]), refusal);
    expectDenied(() => auth().canAccess('update', [asked, { title: 't2' }, { id: read(of(readable)) }]), refusal);
  });

  it('a description no builder writes is refused in plain words', () => {
    const description = read(
      new QueryBuilder<Doc>(asked.name).condition({ field: 'title', operator: '=', value: 't' })
    );
    (description as unknown as { rootId: unknown }).rootId = '__proto__';
    expectDenied(
      () => auth().canAccess('query', [asked, description]),
      `A query that is not one a builder writes cannot be run via the db service on table: ${asked.name}`
    );
    // So is one that names a property of a column's JSON value, which only the running code names.
    const byAProperty = read(
      new QueryBuilder<Doc>(asked.name).condition({ field: 'title', property: 'heading', operator: '=', value: 't' })
    );
    expectDenied(
      () => auth().canAccess('query', [asked, byAProperty]),
      `A query that is not one a builder writes cannot be run via the db service on table: ${asked.name}`
    );
  });

  it('an update’s or a delete’s query says which rows and nothing else; a read’s may say more', () => {
    const refusal = `An update's or a delete's query says which rows and nothing else: this one cannot be run via the db service on table: ${asked.name}`;
    const rows = () => new QueryBuilder<Doc>(asked.name).condition({ field: 'title', operator: '=', value: 't' });
    const sayingMore = [
      rows().aggregate({ function: 'MAX', field: 'title', resultProp: 'latest' }),
      rows().select({ fields: ['title'] }),
      rows().groupBy(['title']),
      rows().timeBucket({ field: 'created', unit: 'day', resultProp: 'day' }),
      rows().sort([{ field: 'title' }]),
      rows().paginate({ start: 0, end: 1 }),
    ];
    for (const query of sayingMore) {
      expectDenied(() => auth().canAccess('update', [asked, { title: 't2' }, read(query)]), refusal);
      expectDenied(() => auth().canAccess('delete', [asked, read(query)]), refusal);
      expect(auth().canAccess('query', [asked, read(query)])).toBe(true);
      expect(auth().canAccess('getRowCount', [asked, read(query)])).toBe(true);
    }

    const grouped = rows().or([
      { field: 'title', operator: '=', value: 'u' },
      { field: 'id', operator: 'IN', value: of(readable) as any },
    ]);
    expect(auth().canAccess('update', [asked, { title: 't2' }, read(rows())])).toBe(true);
    expect(auth().canAccess('update', [asked, { title: 't2' }, read(grouped)])).toBe(true);
    expect(auth().canAccess('delete', [asked, read(grouped)])).toBe(true);
  });

  it('a person’s own queries of the table are admitted as before: a builder, an object, none', () => {
    const own = read(
      new QueryBuilder<Doc>(asked.name)
        .condition({ field: 'title', operator: 'IN', value: ['a', 'b'] })
        .sort([{ field: 'title', byValues: ['a'] }])
        .paginate({ start: 0, end: 10 })
    );
    expect(auth().canAccess('query', [asked, own])).toBe(true);
    expect(auth().canAccess('get', [asked, { id: 'x' }])).toBe(true);
    expect(auth().canAccess('getRowCount', [asked])).toBe(true);
    expect(auth().canAccess('update', [asked, { title: 't2', owner: null }, { id: 'x' }])).toBe(true);
    expect(auth().canAccess('delete', [asked, { id: ['x', 'y'] }])).toBe(true);
  });

  it('the database runs a builder against the table it was built for, whoever hands it over', () => {
    const factory = new QueryBuilderFactory();
    const refusal = `A query built for another table cannot be run on table: ${asked.name}`;
    const ofAnother = new QueryBuilder<Doc>(another.name);
    expect(() => factory.getQueryBuilder(asked, ofAnother)).toThrow(refusal);
    expect(() => factory.createQueryBuilder(asked, ofAnother)).toThrow(refusal);
    const own = new QueryBuilder<Doc>(asked.name);
    expect(factory.getQueryBuilder(asked, own)).toBe(own);
  });

  it('a read’s references are loaded from a table only when that table’s own service door admits the caller', () => {
    const preloading = (): HeldQueryOptions<Doc> => ({ preloadReferences: { enabled: true } });

    for (const method of ['query', 'get']) {
      const options = preloading();
      expect(auth().canAccess(method, [asked, { id: 'x' }, options])).toBe(true);
      expect(typeof options.preloadReferences!.admits).toBe('function');
      const admits = options.preloadReferences!.admits!;
      expect(admits(asked.name)).toBe(true);
      expect(admits(readable.name)).toBe(true);
      // The Db's own door admits this person to the table and the service's does not: the service's is asked.
      expect(new TableAuth().canPerform(dbOnly, 'query', 'db')).toBe(true);
      expect(admits(dbOnly.name)).toBe(false);
      expect(admits(another.name)).toBe(false);
      expect(admits('a_table_nobody_declared')).toBe(false);
    }

    // The door's answer stands, whatever the call held under that name.
    const carried: HeldQueryOptions<Doc> = { preloadReferences: { enabled: true, admits: () => true } };
    expect(auth().canAccess('query', [asked, { id: 'x' }, carried])).toBe(true);
    expect(carried.preloadReferences!.admits!(dbOnly.name)).toBe(false);

    // The door admits an admin to both tables, and so does the preload.
    setUser(['admin']);
    const admins = preloading();
    expect(auth().canAccess('query', [asked, { id: 'x' }, admins])).toBe(true);
    expect(admins.preloadReferences!.admits!(dbOnly.name)).toBe(true);
    expect(admins.preloadReferences!.admits!(another.name)).toBe(true);
    setUser([]);

    // A read that asks for no preload is handed on as it came.
    for (const untouched of ['x', 7, {}, { preloadReferences: null }, { preloadReferences: true }]) {
      const before = JSON.stringify(untouched);
      expect(auth().canAccess('query', [asked, { id: 'x' }, untouched])).toBe(true);
      expect(JSON.stringify(untouched)).toBe(before);
    }
    // A count takes no options: whatever stands in their place is neither read nor written on.
    expect(auth().canAccess('getRowCount', [asked, { id: 'x' }])).toBe(true);
    const besideACount = preloading();
    expect(auth().canAccess('getRowCount', [asked, { id: 'x' }, besideACount])).toBe(true);
    expect(besideACount.preloadReferences!.admits).toBeUndefined();
    expect(auth().canAccess('getRowCount', [asked, { id: 'x' }, readable])).toBe(true);

    // Options as a call's text reads them are the plain objects the door writes on.
    const asRead: HeldQueryOptions<Doc> = Serializer.deserialize(Serializer.serialize(preloading()));
    expect(auth().canAccess('query', [asked, { id: 'x' }, asRead])).toBe(true);
    expect(asRead.preloadReferences!.admits!(dbOnly.name)).toBe(false);

    // The answer is written onto the plain objects a call's text reads as, and onto no other object.
    const refusal = `Read options that are not a plain object cannot be run via the db service on table: ${asked.name}`;
    for (const options of [['x'], readable, { preloadReferences: ['x'] }, { preloadReferences: readable }]) {
      expectDenied(() => auth().canAccess('query', [asked, { id: 'x' }, options]), refusal);
    }
    expect('admits' in readable).toBe(false);
  });
});
