import { Database, Instance, protos, Snapshot, Spanner, SpannerOptions, Transaction } from '@google-cloud/spanner';
import { SessionPoolOptions } from '@google-cloud/spanner/build/src/session-pool';
import { DeadlineError } from '@google-cloud/spanner/build/src/transaction-runner';
import {
  DbDriver,
  DbDriverQueryStatementConfig,
  DbDriverDmlStatementConfig,
  Table,
  TableManager,
  tableByName,
  TransactionOptions,
  TransactionRetryExhaustedError,
  TransactionRetryPolicy,
} from '@proteinjs/db';
import { SpannerConfig } from './SpannerConfig';
import { SpannerEnvTokenAuth, SpannerEnvTokenAuthError, SPANNER_ENV_TOKEN_VAR } from './SpannerEnvTokenAuth';
import { SpannerOperationError, SpannerOperationKind } from './SpannerOperationError';
import { SpannerFailureLine } from './SpannerFailureLine';
import { SpannerLogValues } from './SpannerLogValues';
import { SpannerLivenessMonitor, type SpannerSessionPoolStats } from './SpannerLivenessMonitor';
import { Logger } from '@proteinjs/logger';
import { ParamType, Statement } from '@proteinjs/db-query';
import { SpannerSchemaOperations } from './SpannerSchemaOperations';
import { SpannerColumnTypeFactory } from './SpannerColumnTypeFactory';
import { SpannerSchemaMetadata } from './SpannerSchemaMetadata';

/** A bound parameter as a log line carries it (see SpannerDriver.describeParams): never its value. */
type ParamDescription = { type: string; length?: number; null?: true };

/** A statement's parameters as a log line carries them: by name — or the one word for a params map that could not be read at all. */
type ParamsDescription = { [param: string]: ParamDescription } | 'unreadable';

/** A caller's retry policy with its bounds read: how many attempts in all, and the wall-clock past which no attempt starts. */
type RetryBound = { attempts: number; maxMs?: number };

/**
 * An attempt the database ABORTED under a caller-bounded retry policy, thrown through the client
 * library's transaction runner in the abort's place. The runner re-runs a body on the abort's own
 * code (ABORTED, after its backoff ladder); carried in this, with no code, the abort leaves the
 * runner at once and the driver's bounded road decides what it means (runBoundedTransaction).
 * Never leaves the driver: the road unwraps it.
 */
class BoundedAttemptAbort {
  constructor(readonly abort: unknown) {}
}

/**
 * An abort the backend named no retry delay for, thrown through the client library's transaction
 * runner in the abort's place when the write names no retry policy: the abort's own code, which
 * the runner re-runs on, and the driver's short delay (SpannerDriver.boundedRetryDelayMs) where
 * the runner reads the backend's — a `google.rpc.RetryInfo` in the error's metadata; finding none
 * it waits 2^n seconds. The retry stays the runner's own, on the same session; only its wait is
 * named. Never leaves the driver: the runner re-runs on it, or carries it out as the last error
 * of its budget error, which leaves around the abort itself (`unwrap`).
 */
class PromptlyRetriedAbort {
  /** The metadata entry a backend names an abort's retry delay in, and the runner reads its wait from. */
  private static readonly RETRY_INFO = 'google.rpc.retryinfo-bin';
  readonly code = 10;
  readonly metadata: { get(key: string): Uint8Array[] };

  constructor(
    readonly abort: unknown,
    delayMs: number
  ) {
    const retryDelay = { seconds: Math.floor(delayMs / 1_000), nanos: (delayMs % 1_000) * 1_000_000 };
    const retryInfo = protos.google.rpc.RetryInfo.encode({ retryDelay }).finish();
    this.metadata = { get: (key) => (key === PromptlyRetriedAbort.RETRY_INFO ? [retryInfo] : []) };
  }

  /** The backend named a retry delay on `abort` itself: the runner waits exactly that, and the driver names none. */
  static delayNamedByBackend(abort: unknown): boolean {
    const { metadata } = abort as { metadata?: { get?(key: string): unknown[] | undefined } };
    return (metadata?.get?.(PromptlyRetriedAbort.RETRY_INFO)?.length ?? 0) > 0;
  }

  /**
   * What the runner threw, as it leaves the driver: its budget error is the one it builds around
   * the last error it was shown — rebuilt around the abort itself, exactly as the runner builds
   * it, where that last error is this.
   */
  static unwrap(thrown: unknown): unknown {
    const last: unknown = thrown instanceof DeadlineError ? thrown.errors[0] : undefined;
    return last instanceof PromptlyRetriedAbort
      ? new DeadlineError(last.abort as DeadlineError['errors'][number])
      : thrown;
  }
}

/**
 * Google Spanner driver for ProteinJs Db
 */
export class SpannerDriver implements DbDriver {
  private static SPANNER?: Spanner;
  /** Set iff the process-wide client was built on an env-delivered token (see envTokenAuthOverride). */
  private static ENV_TOKEN_AUTH?: SpannerEnvTokenAuth;
  private static SPANNER_INSTANCE?: Instance;
  private static SPANNER_DB?: Database;
  private static LIVENESS_MONITOR: SpannerLivenessMonitor;
  /**
   * Channel-death recycle accounting (2026-08-06 overnight wedge). Ops are tagged with the
   * generation of the client they started on; only same-generation outcomes touch the counter,
   * so a burst of deadline failures from the OLD (recycled) channel can never spuriously
   * recycle the fresh one.
   */
  private static CLIENT_GENERATION = 0;
  private static CONSECUTIVE_DEADLINE_FAILURES = 0;
  /**
   * The default wall-clock budget the client library's transaction runner re-runs an aborted
   * `runTransactionAsync` body within — the library's own default, made explicit so the budget the
   * driver runs under is visible in one place. `SpannerConfig.transactionRetryTimeoutMs` overrides
   * it (see transactionRetryTimeoutMs()); a budget that runs out surfaces as the runner's
   * DeadlineError carrying the last abort (see runRetriedTransaction).
   */
  private static readonly DEFAULT_TRANSACTION_RETRY_TIMEOUT_MS = 3_600_000;
  /** The per-operation deadline when `SpannerConfig.operationDeadlineMs` is unset (see getOperationDeadlineMs). */
  private static readonly DEFAULT_OPERATION_DEADLINE_MS = 60_000;
  /** Spanner's quota on query parameters per statement (see getStatementParameterLimit). */
  private static readonly STATEMENT_PARAMETER_LIMIT = 950;
  /**
   * The driver's own short ladder between the attempts of an aborted transaction —
   * `BASE · 2^(attempt−1)` capped at `MAX`, plus up to `JITTER` — where the client library's own
   * is 2^n seconds. Between the attempts of a caller-bounded retry policy (runBoundedTransaction):
   * a best-effort write re-tries promptly and loses promptly. And, when the write names no
   * policy, as the wait the client library's runner is named for an abort the backend named no
   * delay for (abortShownToTheRunner): a durable write still has its whole retry budget to land
   * in, and no longer waits seconds for a conflict that is over in less.
   */
  private static readonly BOUNDED_RETRY_BASE_DELAY_MS = 100;
  private static readonly BOUNDED_RETRY_MAX_DELAY_MS = 1_000;
  private static readonly BOUNDED_RETRY_JITTER_MS = 100;
  /**
   * How far the wait the runner is named keeps doubling on the emulator (emulatorRetryDelayMs):
   * the client library's own ceiling — its runner never waits more than 2^5 seconds between
   * attempts.
   */
  private static readonly EMULATOR_RETRY_MAX_DELAY_MS = 32_000;
  /**
   * Every transaction the driver currently drives, keyed by that attempt's transaction handle:
   * its attempt number, and whether it runs under a caller-bounded retry policy — how the failure
   * path (operationFailure) knows a statement ran inside a driver-driven transaction, which
   * attempt it was, and who decides on an abort (the client library's runner, or the driver's
   * bounded road). Process-wide like the Database the transactions come from; an entry dies with
   * its handle.
   */
  private static readonly RUNNER_ATTEMPTS = new WeakMap<Transaction, { attempt: number; bounded: boolean }>();
  /**
   * The statement lane of every transaction handle: the tail of the statements issued on it, in
   * issue order. A read-write transaction is a SEQUENCE on the wire — the client numbers every
   * request it sends on a transaction (`seqno`) at the moment the call is made, and Spanner
   * refuses a DML whose number arrives after a higher one (`INVALID_ARGUMENT: Request has an
   * out-of-order seqno`), failing the caller's statement and with it the transaction; a first
   * statement not yet answered also leaves the transaction's id unknown, so a concurrent second
   * BEGINS a transaction of its own. Callers compose freely (`Promise.all` of updates inside a
   * transaction body is a natural shape); the driver owns the order: every statement issued on a
   * handle is handed to the wire once the statement before it has been answered. Process-wide
   * like the handles; an entry dies with its handle.
   */
  private static readonly STATEMENT_LANES = new WeakMap<Transaction, Promise<unknown>>();
  private logger = new Logger({ name: this.constructor.name });
  private config: SpannerConfig;
  public getTable: ((name: string) => Table<any>) | undefined;

  constructor(config: SpannerConfig, getTable?: (name: string) => Table<any>) {
    this.config = config;
    this.getTable = getTable;
  }

  /**
   * The session-pool gauge (P4a), read-only — the five numbers that make pool exhaustion
   * observable, for external observers (the ops monitors platform). `borrowed` counts sessions
   * genuinely checked out; in-flight creations are reported separately as `pending` (see
   * SpannerSessionPoolStats). Undefined until the process has connected a Database (no pool
   * exists to gauge yet).
   */
  static getSessionPoolStats(): SpannerSessionPoolStats | undefined {
    if (!SpannerDriver.SPANNER_DB) {
      return undefined;
    }
    return SpannerDriver.LIVENESS_MONITOR.poolStats();
  }

  private getSpanner(): Spanner {
    if (!SpannerDriver.SPANNER) {
      // gRPC channel keepalive (2026-07-11 flow-hang investigation): a call in flight on a dead
      // transport (NAT/VPN/middlebox drop with no RST) waits forever with zero open sockets and
      // no error, wedging whatever await rides it. Keepalive pings during ACTIVE calls detect the
      // dead channel within ~40s and fail the call over to gRPC's reconnect + retry machinery.
      // Deliberately NOT `permit_without_calls`: idle-channel pings are treated as protocol abuse
      // by some servers — the Spanner emulator in CI answered them with RST_STREAM(2) "Protocol
      // error", killing every suite (2026-07-21 publish failure). Active-call pings still cover
      // the wedge (the failure mode IS a hung in-flight call); a dead idle channel just pays one
      // ~40s detection on its first call instead. Set SPANNER_GRPC_KEEPALIVE_TIME_MS=0 to disable
      // keepalive entirely; callers may also override via spannerOptions.
      const keepaliveTimeMs = Number(process.env.SPANNER_GRPC_KEEPALIVE_TIME_MS ?? 30_000);
      const keepalive =
        keepaliveTimeMs > 0
          ? {
              'grpc.keepalive_time_ms': keepaliveTimeMs,
              'grpc.keepalive_timeout_ms': Number(process.env.SPANNER_GRPC_KEEPALIVE_TIMEOUT_MS || 10_000),
              'grpc.keepalive_permit_without_calls': 0,
            }
          : {};
      if (this.config.spannerOptions) {
        // Env-delivered token auth (the sandbox dev-server leg): with CLOUDSDK_AUTH_ACCESS_TOKEN
        // present, the client is built on that bearer token via the vendor's auth override —
        // see envTokenAuthOverride(). Absent, the merge below is exactly the ADC construction it
        // always was; explicit spannerOptions still win the merge, unchanged.
        SpannerDriver.SPANNER = new Spanner(
          Object.assign(
            { projectId: this.config.projectId },
            keepalive,
            this.emulatorChannelOptions(),
            this.envTokenAuthOverride(),
            this.config.spannerOptions
          )
        );
      } else {
        SpannerDriver.SPANNER = new Spanner(
          Object.assign(
            { projectId: this.config.projectId },
            keepalive,
            this.emulatorChannelOptions(),
            this.envTokenAuthOverride()
          )
        );
      }
    }

    return SpannerDriver.SPANNER;
  }

  private getSpannerInstance(): Instance {
    if (!SpannerDriver.SPANNER_INSTANCE) {
      SpannerDriver.SPANNER_INSTANCE = this.getSpanner().instance(this.config.instanceName);
    }

    return SpannerDriver.SPANNER_INSTANCE;
  }

  private getSpannerDb(): Database {
    if (!SpannerDriver.SPANNER_DB) {
      // The pool hangs off the Database handle: `database()`'s second argument is where pool
      // options enter (the Spanner client constructor carries none) — see sessionPoolOptions().
      SpannerDriver.SPANNER_DB = this.getSpannerInstance().database(
        this.config.databaseName,
        this.sessionPoolOptions()
      );
      // The monitor's start() is also the Database's one 'error'-channel owner (the session
      // pool forwards its errors to the Database emitter; unlistened, Node's unhandled-'error'
      // crash takes the process down). It stays attached through recycle — a stopped monitor
      // swallows the abandoned client's teardown errors.
      SpannerDriver.LIVENESS_MONITOR = new SpannerLivenessMonitor(SpannerDriver.SPANNER_DB).start();
    }

    return SpannerDriver.SPANNER_DB;
  }

  getDbName() {
    return this.config.databaseName;
  }

  getTableManager(): TableManager {
    const columnTypeFactory = new SpannerColumnTypeFactory();
    const schemaOperations = new SpannerSchemaOperations(this);
    const schemaMetadata = new SpannerSchemaMetadata(this, false);
    // Said of this driver's transactions, which a property index rests on: they are serializable,
    // and one the database aborts is run again from the start of its body, as the caller's retry
    // policy says (runRetriedTransaction).
    return new TableManager(this, columnTypeFactory, schemaOperations, schemaMetadata).keepingPropertyIndexes();
  }

  /**
   * Retrieves spanner specific types for columns.
   * @param tableName Table name as it is represented in the db
   * @param columnName Column name as it is represented in the db
   * @returns
   */
  getColumnType(tableName: string, columnName: string): string {
    const table = this.getTable ? this.getTable(tableName) : tableByName(tableName);
    const column = Object.values(table.columns).find((col) => col.name === columnName);

    if (!column) {
      throw new Error(`Column ${columnName} does not exist in table ${table.name}`);
    }

    const type = new SpannerColumnTypeFactory().getType(column, true);

    if (!type) {
      throw new Error(`Type was not resolved for column ${columnName} in table ${table.name}`);
    }

    return type;
  }

  /**
   * Spanner is case sensitive by default.
   * If we want to query without case sensitivity, wrap the column name with the `LOWER()` function.
   * @returns identifier to be used in SQL statement, may instead be an expression if using case insensitivity
   */
  handleCaseSensitivity(tableName: string, columnName: string, caseSensitive: boolean): string {
    if (caseSensitive) {
      return columnName;
    }

    const isStringColType = this.getColumnType(tableName, columnName) === 'string';

    if (isStringColType) {
      return `LOWER(${columnName})`;
    }

    return columnName;
  }

  async createDbIfNotExists(): Promise<void> {
    if (await this.dbExists(this.getDbName())) {
      return;
    }

    await this.createDb(this.getDbName());
  }

  /**
   * Create the named database in one operation. `ddl` statements ride the create as
   * `CreateDatabase.extra_statements` — applied in order, atomically with the creation (if any
   * statement fails, the database is not created) — so a database can be born with its full
   * schema without a second schema-update operation.
   */
  async createDb(name: string, options?: { ddl?: string[] }): Promise<void> {
    const [database, operation] = await this.getSpannerInstance().createDatabase(name, {
      extraStatements: options?.ddl ?? [],
      // Admin-handle hygiene (see adminDbHandle): the client constructs the returned handle
      // BEFORE the create operation completes — a default eager pool races the operation and
      // crashes on NOT_FOUND.
      poolOptions: { min: 0 },
    });
    database.on('error', () => undefined);
    await operation.promise();
    await database.close().catch(() => undefined);
  }

  /** Drop the named database (client `Database.delete()` — closes the handle, then drops). */
  async dropDb(name: string): Promise<void> {
    await this.adminDbHandle(name).delete();
  }

  async dbExists(databaseName: string): Promise<boolean> {
    const database = this.adminDbHandle(databaseName);
    try {
      const [exists] = await database.exists();
      return exists;
    } finally {
      await database.close().catch(() => undefined);
    }
  }

  /**
   * A Database handle for admin operations (exists/drop): admin RPCs ride the admin client, not
   * sessions, so the pool is configured to hold ZERO sessions — the default pool eagerly fills
   * in the handle's constructor and emits process-crashing unlistened 'error' events when the
   * database does not exist, which is the NORMAL case for these operations. Its error channel is
   * owned for the same reason.
   */
  private adminDbHandle(name: string): Database {
    const database = this.getSpannerInstance().database(name, { min: 0 });
    database.on('error', () => undefined);
    return database;
  }

  /**
   * Execute a query: on `transaction` where one is handed (a read-write transaction, or the
   * read-only snapshot of {@link runInReadSnapshot}), else as a single-use read of the database.
   */
  async runQuery(
    generateStatement: (config: DbDriverQueryStatementConfig) => Statement,
    transaction?: Transaction | Snapshot
  ): Promise<any[]> {
    const callSiteStack = this.callSiteStack(this.runQuery);
    return await this.executeQuery(generateStatement, transaction || this.getSpannerDb(), callSiteStack);
  }

  /**
   * Run `fn` with one read-only snapshot of the database, a strong read at the moment it is taken:
   * every query `fn` hands it ({@link runQuery}) reads the database as it stood then. The snapshot
   * is ended, and its session returned to the pool, when `fn` settles, whether it resolved or
   * threw.
   */
  async runInReadSnapshot<T>(fn: (snapshot: Snapshot) => Promise<T>): Promise<T> {
    const [snapshot] = await this.getSpannerDb().getSnapshot();
    try {
      return await fn(snapshot);
    } finally {
      snapshot.end();
    }
  }

  private async executeQuery(
    generateStatement: (config: DbDriverQueryStatementConfig) => Statement,
    runner: Database | Transaction | Snapshot,
    callSiteStack?: string
  ): Promise<any[]> {
    const { sql, namedParams } = generateStatement({
      useParams: true,
      useNamedParams: true,
      prefixTablesWithDb: false,
      getDriverColumnType: this.getColumnType.bind(this),
      handleCaseSensitivity: this.handleCaseSensitivity.bind(this),
      // GoogleSQL day/hour/minute truncation for QueryBuilder.timeBucket. UTC deliberately:
      // bucket boundaries must be stable regardless of the serving process's TZ (hour/minute-grain
      // callers render the UTC buckets in the operator's local time).
      dateTruncExpression: (resolvedColumnName: string, unit: 'day' | 'hour' | 'minute') =>
        `TIMESTAMP_TRUNC(${resolvedColumnName}, ${unit === 'minute' ? 'MINUTE' : unit === 'hour' ? 'HOUR' : 'DAY'}, 'UTC')`,
      paramExpression: this.paramExpression,
      // GoogleSQL's table hint for the index a read names (QueryBuilder.forceIndex): the read goes
      // through that index and no other.
      forceIndexExpression: (indexName: string) => `@{FORCE_INDEX=${indexName}}`,
      // GoogleSQL's statement hint for a read whose query inside asks to be matched by one read of
      // each side (QueryBuilder.oneReadOfEachSide): a hash join reads each side once, where an apply
      // join asks the query inside again for every row.
      oneReadOfEachSideExpression: () => '@{JOIN_METHOD=HASH_JOIN}',
    });

    const startTime = process.hrtime.bigint();

    try {
      this.writeStatementLine(() =>
        this.logger.debug({ message: `Executing query`, obj: { sql, ...this.loggedParams(namedParams) } })
      );
      const wire = this.wireParams(namedParams);
      const [rows] = await this.inStatementOrder(runner, () =>
        this.withDeadline(
          'spanner query',
          sql,
          runner.run({
            sql,
            params: wire.params,
            types: wire.types,
            // The gRPC deadline is what actually cancels the RPC on a dead channel: the stream
            // errors, the library ends the snapshot, and the borrowed session RETURNS to the
            // pool. The withDeadline race alone would fail the caller but leak the session.
            gaxOptions: this.queryGaxOptions(runner),
          })
        )
      );
      const durationMs = Number(process.hrtime.bigint() - startTime) / 1_000_000;
      this.logger.debug({
        message: `Query executed`,
        obj: { sql, durationMs, rowCount: rows.length },
      });
      return rows.map((row) => row.toJSON());
    } catch (error: any) {
      const durationMs = Number(process.hrtime.bigint() - startTime) / 1_000_000;
      throw this.operationFailure('query', sql, namedParams, error, durationMs, callSiteStack, runner);
    }
  }

  /**
   * Execute a write operation. On `transaction` it rides that transaction; without one it is a
   * single-statement transaction of its own, re-run on an abort as `options.retry` says (see
   * runRetriedTransaction).
   *
   * @returns number of affected rows
   */
  async runDml(
    generateStatement: (config: DbDriverDmlStatementConfig) => Statement,
    transaction?: Transaction,
    options?: TransactionOptions
  ): Promise<number> {
    const callSiteStack = this.callSiteStack(this.runDml);
    if (transaction) {
      return await this.executeDml(generateStatement, transaction, callSiteStack);
    }

    return await this.runRetriedTransaction(
      'spanner dml transaction',
      (transaction) => this.executeDml(generateStatement, transaction, callSiteStack),
      options
    );
  }

  private async executeDml(
    generateStatement: (config: DbDriverDmlStatementConfig) => Statement,
    runner: Transaction,
    callSiteStack?: string
  ): Promise<number> {
    const { sql, namedParams } = generateStatement({
      useParams: true,
      useNamedParams: true,
      prefixTablesWithDb: false,
      getDriverColumnType: this.getColumnType.bind(this),
      paramExpression: this.paramExpression,
    });

    const startTime = process.hrtime.bigint();

    try {
      this.writeStatementLine(() =>
        this.logger.debug({ message: `Executing dml`, obj: { sql, ...this.loggedParams(namedParams) } })
      );
      // DML rides the unary ExecuteBatchDml RPC (`batchUpdate`), never streaming `runUpdate`
      // (ExecuteStreamingSql). The client's streaming transport TRANSPARENTLY RE-SENDS a DML
      // whose response was lost: gax wraps every server-streaming call in retry-request, which
      // silently replays on ANY pre-response error. Seqno replay protection only covers the
      // same-transaction geometry; the geometries it cannot cover are where the 2026-08-13
      // splice incident lived — an inline-begin replay BEGINS A FRESH TRANSACTION per attempt
      // (abandoned applied-but-uncommitted siblings churn locks and collide with rows committed
      // by other paths: spurious `6 ALREADY_EXISTS` under pool pressure), and the stream-
      // resumption layer re-mints a NEW seqno into the SAME transaction after inline-begin
      // learned its id (unprotected even on real Spanner). The unary RPC has none of that
      // machinery — see dmlGaxOptions() for the per-backend retry policy on it.
      const wire = this.wireParams(namedParams);
      const [rowCounts] = await this.inStatementOrder(runner, () =>
        this.withDeadline(
          'spanner dml',
          sql,
          runner.batchUpdate([{ sql, params: wire.params, types: wire.types }], {
            gaxOptions: this.dmlGaxOptions(),
          })
        )
      );
      const rowCount = rowCounts[0] ?? 0;
      const durationMs = Number(process.hrtime.bigint() - startTime) / 1_000_000;
      this.logger.debug({
        message: `Dml executed`,
        obj: { sql, durationMs, rowCount },
      });
      return rowCount;
    } catch (error: any) {
      const durationMs = Number(process.hrtime.bigint() - startTime) / 1_000_000;
      throw this.operationFailure('dml', sql, namedParams, error, durationMs, callSiteStack, runner);
    }
  }

  /**
   * Issue a statement on `runner` in its turn: a transaction handle's statements go to the wire
   * in issue order, each once the one before it has been ANSWERED (see STATEMENT_LANES) — a
   * statement that failed still yields its turn, so a rejected statement never blocks the next
   * (the runner decides what a failure means). A Database handle (a single-use read) has no
   * sequence and sends at once, and so does a read-only snapshot, whose reads wait on no lock.
   */
  private inStatementOrder<T>(runner: Database | Transaction | Snapshot, send: () => Promise<T>): Promise<T> {
    if (!(runner instanceof Transaction)) {
      return send();
    }
    const ahead = SpannerDriver.STATEMENT_LANES.get(runner) ?? Promise.resolve();
    const turn = ahead.then(send, send);
    SpannerDriver.STATEMENT_LANES.set(
      runner,
      turn.then(
        () => undefined,
        () => undefined
      )
    );
    return turn;
  }

  /**
   * A data op's failure, logged ONCE with its cause and rethrown as the driver's typed error
   * (`SpannerOperationError`: the vendor error as `cause`, its gRPC `code` copied, the CALLER's
   * stack). The log line names what actually failed — the underlying status, the driver's
   * sentence for it, the statement's verb and table, the SQL text, the duration — and never a
   * bound value: the
   * parameters are DESCRIBED (loggedParams: names, types, lengths), here exactly as on the debug
   * line beside the op; their values ride only behind the dev-only switch (SpannerLogValues). A
   * rejection that is already one of the driver's own typed errors (the env-token auth
   * translation, an earlier wrap) is logged the same way and passes through as is.
   *
   * What is THROWN is untouched by any of that: the parameters reach the log lines and nothing
   * else, and the lines are written through writeStatementLine, so a line that cannot be built
   * or written never becomes what is thrown. The backend's own message — which echoes the value
   * it choked on, often bare — stays on the thrown error, where the client library's transaction
   * runner reads it, and rides NO line: the failure and the vendor error under it are marked
   * (SpannerFailureLine), so this line's `error`, its `cause`, and any line a caller later writes
   * about what it caught carry the status and the driver's sentence instead.
   *
   * A statement ABORTED (gRPC code 10) inside a transaction the runner drives is not a failure
   * but the runner's retry signal — Spanner's wound-wait aborted the loser of a lock conflict at
   * its statement, and the runner re-runs the body on a fresh transaction (runRetriedTransaction)
   * — so it is logged at debug with its attempt number, never at error, and never reported to the
   * liveness monitor; retriedAbort is the one classification. The typed error still carries the
   * code: the body rethrows it, and the runner's retry keys on exactly that.
   */
  private operationFailure(
    operation: SpannerOperationKind,
    sql: string,
    namedParams: Statement['namedParams'],
    error: unknown,
    durationMs: number,
    callSiteStack: string | undefined,
    runner: Database | Transaction | Snapshot
  ): Error {
    const statement = SpannerOperationError.statementShape(sql);
    const failure =
      error instanceof SpannerOperationError || error instanceof SpannerEnvTokenAuthError
        ? error
        : new SpannerOperationError(operation, statement, error, callSiteStack);
    SpannerFailureLine.mark(error, `Failed when executing ${operation}`);
    SpannerFailureLine.mark(failure, `Failed when executing ${operation}`);
    const retried = this.retriedAbort(runner, error);
    if (retried) {
      this.writeStatementLine(() =>
        this.logger.debug({
          message: retried.bounded
            ? `Transaction aborted at ${operation}; its retry policy decides whether it runs again`
            : `Transaction aborted at ${operation}; the transaction runner retries it`,
          obj: {
            attempt: retried.attempt,
            statement,
            cause: SpannerFailureLine.causeOf(error),
            sql,
            ...this.loggedParams(namedParams),
            durationMs,
          },
        })
      );
      return failure;
    }
    this.writeStatementLine(() =>
      this.logger.error({
        message: `Failed when executing ${operation}`,
        error: failure,
        obj: {
          statement,
          cause: SpannerFailureLine.causeOf(error),
          sql,
          ...this.loggedParams(namedParams),
          durationMs,
        },
      })
    );
    SpannerDriver.LIVENESS_MONITOR.reportError(error);
    return failure;
  }

  /**
   * The one classification of a retried abort: the statement ran on a transaction the driver
   * drives (marked with its attempt by runUnderRunner) and the backend answered ABORTED (gRPC
   * code 10) — the code the client library's runner retries, or the driver's bounded road
   * decides on. Any other rejection, and an ABORTED on a transaction nobody retries (a
   * caller-managed handle, a single-use read), is a failure.
   */
  private retriedAbort(
    runner: Database | Transaction | Snapshot,
    error: unknown
  ): { attempt: number; bounded: boolean } | undefined {
    const driven = SpannerDriver.RUNNER_ATTEMPTS.get(runner as Transaction);
    if (driven === undefined || !SpannerDriver.isAbort(error)) {
      return undefined;
    }
    return driven;
  }

  /** The database aborted the transaction: gRPC ABORTED (code 10), on the vendor error or the typed error that carries it. */
  private static isAbort(error: unknown): boolean {
    return (error as { code?: unknown } | null | undefined)?.code === 10;
  }

  /**
   * The caller's frames at a public door (`runQuery` / `runDml`), captured synchronously on entry —
   * before the vendor client's own frames take over — so a failure's stack locates the code that
   * issued the statement (as far as the callers' compile targets let V8 walk the await chain).
   */
  private callSiteStack(door: Function): string | undefined {
    const holder: { stack?: string } = {};
    Error.captureStackTrace(holder, door);
    const frames = holder.stack?.replace(/^Error\n?/, '');
    return frames || undefined;
  }

  /**
   * Execute a transaction, re-run on an abort as `options.retry` says (see runRetriedTransaction).
   * @param fn all db operations within this function will be part of this transaction
   * @returns the return of the `fn`
   */
  async runTransaction<T>(fn: (transaction: Transaction) => Promise<T>, options?: TransactionOptions): Promise<T> {
    return await this.runRetriedTransaction('spanner transaction', fn, options);
  }

  /**
   * The per-operation deadline every query, DML statement, commit and rollback runs under —
   * `SpannerConfig.operationDeadlineMs`, 60 s when unset — and the one place the driver reads it:
   * the deadline this reports is the deadline the driver enforces (see withDeadline). Not the
   * transaction retry budget (transactionRetryTimeoutMs), which bounds re-runs of an aborted
   * transaction as a whole.
   */
  getOperationDeadlineMs(): number {
    return this.config.operationDeadlineMs ?? SpannerDriver.DEFAULT_OPERATION_DEADLINE_MS;
  }

  /**
   * The backend refusing a row because a row with the same key is already there: gRPC
   * ALREADY_EXISTS (code 6) on a data operation — Spanner answers it for a primary-key collision
   * and for a unique index's refusal alike, and the typed error this driver throws carries the
   * code (`SpannerOperationError`). Nothing else is this class: not a FAILED_PRECONDITION, not an
   * ABORTED the transaction runner retries, not a deadline.
   */
  isDuplicateKeyError(error: unknown): boolean {
    return (error as { code?: unknown } | null | undefined)?.code === 6;
  }

  /**
   * Spanner bounds one statement at 950 query parameters (its documented quota, the same on the
   * emulator): a multi-row insert binding `columns × rows` of them is sized by this
   * (`Db.insertMany`), so a wide batch goes as the fewest statements under the bound.
   */
  getStatementParameterLimit(): number {
    return SpannerDriver.STATEMENT_PARAMETER_LIMIT;
  }

  /**
   * One read-write transaction — the shape both `runTransaction` and the single-statement
   * `runDml` ride — re-run when the database aborts it as the CALLER's retry policy says
   * (`options.retry`, a `TransactionRetryPolicy`):
   *
   * - No policy: the client library's runner re-runs the body inside the driver's budget
   *   (transactionRetryTimeoutMs, an hour unless configured) — right for a durable write, which
   *   must land however long the conflict lasts (runUnderRunner). The runner waits the delay the
   *   backend named on the abort; where it named none, the driver names its own short one in
   *   place of the runner's 2^n seconds (abortShownToTheRunner).
   * - A bounded policy (`'none'`, or `{ attempts, maxMs }`): the driver's own road
   *   (runBoundedTransaction) — each attempt one single-attempt run under the runner, a short
   *   backoff of the driver's own between them, and past the bound the last abort reaches the
   *   caller typed (`TransactionRetryExhaustedError`), never re-run behind its back. The road a
   *   best-effort write names: one that the next write of its kind supersedes anyway.
   *
   * A policy that cannot be read (a non-whole or zero attempts, a non-positive maxMs) is refused
   * at the call, before any attempt.
   */
  private async runRetriedTransaction<T>(
    op: string,
    fn: (transaction: Transaction) => Promise<T>,
    options?: TransactionOptions
  ): Promise<T> {
    const bound = this.retryBound(options?.retry);
    if (!bound) {
      return await this.runUnderRunner(op, fn);
    }
    return await this.runBoundedTransaction(op, fn, bound);
  }

  /**
   * The bounded road (see runRetriedTransaction): attempt after attempt, each a single-attempt
   * run under the client library's runner (runUnderRunner with `bounded`, which hands an abort
   * back as BoundedAttemptAbort instead of letting the runner re-run it), until one commits or
   * the bound is reached — `attempts` made in all, or the next attempt would start past `maxMs`
   * from the first one's start. Between attempts the driver's own short ladder
   * (boundedRetryDelayMs). The refusal is the typed `TransactionRetryExhaustedError`, carrying
   * the attempts made, the elapsed wall-clock and the last abort; logged at debug, once — the
   * caller chose the bound and handles the refusal, so it is the caller's line to write at
   * whatever level its own outcome warrants. Any error that is not an abort leaves as it is,
   * exactly as on the runner's road.
   */
  private async runBoundedTransaction<T>(
    op: string,
    fn: (transaction: Transaction) => Promise<T>,
    bound: RetryBound
  ): Promise<T> {
    const startTime = process.hrtime.bigint();
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.runUnderRunner(op, fn, { attempt });
      } catch (error) {
        if (!(error instanceof BoundedAttemptAbort)) {
          throw error;
        }
        const elapsedMs = Number(process.hrtime.bigint() - startTime) / 1_000_000;
        const delayMs = this.boundedRetryDelayMs(attempt);
        const pastTheBudget = bound.maxMs !== undefined && elapsedMs + delayMs >= bound.maxMs;
        if (attempt >= bound.attempts || pastTheBudget) {
          const lastAbort = error.abort;
          this.logger.debug({
            message: `Transaction aborted and not retried further; its retry policy is spent: ${op}`,
            obj: {
              attempts: attempt,
              allowedAttempts: bound.attempts,
              maxMs: bound.maxMs,
              elapsedMs,
              statement: lastAbort instanceof SpannerOperationError ? lastAbort.statement : undefined,
              cause: SpannerFailureLine.causeOf(lastAbort),
            },
          });
          throw new TransactionRetryExhaustedError(op, attempt, elapsedMs, lastAbort);
        }
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }

  /**
   * One read-write transaction under the client library's runner, committed on success and
   * rolled back on failure. Every await inside the run function is deadline-bounded (statements,
   * commit, rollback): the run function therefore ALWAYS settles, which is what makes
   * runTransactionAsync's own `finally` release the transaction's session back to the pool on a
   * dead channel. Stalls in the wrapper itself (session acquisition / begin / commit) happen
   * OUTSIDE the statements' instrumentation, so the whole round trip is deadline-wrapped too.
   *
   * The runner RETRIES an aborted attempt (transactionRetryTimeoutMs()): the body runs again on a
   * fresh transaction, and the abort that ended the previous attempt was a retry signal, not a
   * failure — each attempt's transaction is marked with its attempt number so the failure path
   * logs that abort at debug (operationFailure via retriedAbort). Only the runner giving up — its
   * budget spent, thrown as its DeadlineError carrying the last abort — is the failure, logged
   * here at error with that cause, once. With no policy, the abort reaches the runner as
   * abortShownToTheRunner says — with the driver's short delay where the backend named none, and
   * a line at info — and what the runner throws leaves with the abort itself
   * (PromptlyRetriedAbort.unwrap).
   *
   * Under a caller-bounded policy (`bounded`: the attempt number the bounded road is on), the
   * runner never re-runs: an abort leaves the body as BoundedAttemptAbort — no code, so the runner
   * throws it at once, no attempt and no backoff of its own — for runBoundedTransaction to decide
   * on. What else the body throws leaves exactly as it does without the policy.
   */
  private async runUnderRunner<T>(
    op: string,
    fn: (transaction: Transaction) => Promise<T>,
    bounded?: { attempt: number }
  ): Promise<T> {
    let attempt = bounded ? bounded.attempt - 1 : 0;
    const bodyErrors = new Set<unknown>();
    const budgetMs = this.transactionRetryTimeoutMs();
    const startTime = process.hrtime.bigint();
    try {
      return await this.withDeadline(
        op,
        '(runTransactionAsync)',
        this.getSpannerDb().runTransactionAsync({ timeout: budgetMs }, async (transaction) => {
          attempt += 1;
          SpannerDriver.RUNNER_ATTEMPTS.set(transaction, { attempt, bounded: bounded !== undefined });
          try {
            const result = await fn(transaction);
            await this.commit(transaction);
            return result;
          } catch (error) {
            bodyErrors.add(error);
            await this.rollbackQuietly(transaction);
            if (bounded && SpannerDriver.isAbort(error)) {
              const handedBack = new BoundedAttemptAbort(error);
              bodyErrors.add(handedBack);
              throw handedBack;
            }
            throw SpannerDriver.isAbort(error) ? this.abortShownToTheRunner(op, error, attempt, startTime) : error;
          }
        })
      );
    } catch (thrown) {
      const error = PromptlyRetriedAbort.unwrap(thrown);
      // What the BODY threw is the caller's own error, or a failure this driver already marked at
      // its door (a statement, the commit). Anything else was raised by the client library around
      // the body — beginning the transaction, acquiring a session, its retry budget (whose error
      // carries the last abort) — and words itself as the backend did.
      if (!bodyErrors.has(error)) {
        SpannerFailureLine.mark(error, `Transaction failed: ${op}`);
      }
      if (error instanceof DeadlineError) {
        const lastAbort: unknown = error.errors[0];
        this.logger.error({
          message: `Transaction retry budget exhausted: ${op}`,
          error,
          obj: {
            attempts: attempt,
            budgetMs,
            statement: lastAbort instanceof SpannerOperationError ? lastAbort.statement : undefined,
            cause: SpannerFailureLine.causeOf(lastAbort),
            durationMs: Number(process.hrtime.bigint() - startTime) / 1_000_000,
          },
        });
      }
      throw error;
    }
  }

  /**
   * Deadline-bounded commit: a commit hanging on a dead channel would otherwise keep the
   * transaction's run function pending forever, and with it the session (runTransactionAsync
   * only releases the session once the run function settles).
   */
  private async commit(transaction: Transaction): Promise<void> {
    try {
      await this.withDeadline(
        'spanner commit',
        '(commit)',
        transaction.commit({ gaxOptions: { timeout: this.getOperationDeadlineMs() } })
      );
    } catch (error) {
      // Rethrown as it is — the runner reads it; marked, so no line prints the backend's words.
      throw SpannerFailureLine.mark(error, 'Transaction commit failed');
    }
  }

  /**
   * Release a transaction whose work errored. The client library's runner does NOT roll back on
   * non-retryable errors — it just rethrows — so a thrown `fn` (e.g. an application rollback, or
   * a failed statement) left the read-write transaction OPEN until session timeout. Real Spanner
   * tolerates that (locks expire); the emulator serializes on its single read-write transaction,
   * so one leaked transaction blocks every subsequent DDL with FAILED_PRECONDITION ("a
   * read-write transaction is already in progress") — poisoning whole test runs. Rollback of an
   * already-invalid transaction (e.g. ABORTED, about to be retried by the runner with a fresh
   * transaction, or one whose commit was already called) is expected to fail; that failure is
   * logged at debug and swallowed so the ORIGINAL error — the one that carries retry semantics —
   * always propagates. Deadline-bounded like commit: an unbounded rollback on a dead channel
   * would keep the run function (and its session) pending forever.
   */
  private async rollbackQuietly(transaction: Transaction): Promise<void> {
    try {
      await this.withDeadline(
        'spanner rollback',
        '(rollback)',
        transaction.rollback({ timeout: this.getOperationDeadlineMs() })
      );
    } catch (rollbackError: any) {
      SpannerFailureLine.mark(rollbackError, 'Transaction rollback failed');
      this.logger.debug({ message: `Rollback after transaction error failed`, obj: { rollbackError } });
    }
  }

  /**
   * The one choke point every query/dml/transaction op awaits through. Two jobs:
   *
   * 1. Stall diagnostics (2026-07-10 flow-hang investigation): logs ops still pending at 30s
   *    and 120s with the op and statement.
   * 2. OP DEADLINE (2026-08-06 overnight wedge): an op that has not settled by
   *    `operationDeadlineMs` (default 60s) FAILS with an error naming the deadline instead of
   *    hanging forever on a dead gRPC channel. This race covers hangs the gRPC deadline cannot
   *    see (session-pool acquisition, library internals before the RPC starts); the
   *    wire-level cancellation + session return is the gRPC deadline attached per call
   *    (`gaxOptions.timeout`, same value) — see the call sites. Deadline failures feed the
   *    channel-death recycle counter; any success resets it.
   */
  private withDeadline<T>(op: string, sql: string, promise: PromiseLike<T>): Promise<T> {
    // Pool gauge (P4a): every op passes through here, so this is where waiting-on-the-pool
    // becomes visible (throttled inside the monitor). The monitor exists by now — all ops
    // require getSpannerDb() first.
    SpannerDriver.LIVENESS_MONITOR.logPoolPressure();
    const deadlineMs = this.getOperationDeadlineMs();
    const generation = SpannerDriver.CLIENT_GENERATION;
    let settled = false;
    const logStall = (afterMs: number) =>
      this.logger.error({
        message: `Spanner op stalled: ${op}`,
        obj: { afterMs, sql: String(sql).slice(0, 200), pool: SpannerDriver.LIVENESS_MONITOR.poolStats() },
      });
    const t1 = setTimeout(() => {
      if (!settled) {
        logStall(30_000);
      }
    }, 30_000);
    const t2 = setTimeout(() => {
      if (!settled) {
        logStall(120_000);
      }
    }, 120_000);
    t1.unref?.();
    t2.unref?.();
    return new Promise<T>((resolve, reject) => {
      const clear = () => {
        settled = true;
        clearTimeout(t1);
        clearTimeout(t2);
        clearTimeout(deadlineTimer);
      };
      const deadlineTimer = setTimeout(() => {
        if (settled) {
          return;
        }
        clear();
        this.logger.error({
          message: `Spanner op exceeded its ${deadlineMs}ms deadline: ${op} — failing the op`,
          obj: { sql: String(sql).slice(0, 200), pool: SpannerDriver.LIVENESS_MONITOR.poolStats() },
        });
        this.recordDeadlineFailure(generation);
        // Deliberately no grpc `code` on this error: the liveness monitor's probe/exit
        // escalation stays owned by genuine grpc errors; hang-shaped death is owned by the
        // recycle counter.
        // The driver's own words, nothing of the backend's: a line about it prints it as it is.
        reject(
          SpannerFailureLine.driverWorded(
            new Error(
              `Spanner op exceeded its ${deadlineMs}ms deadline: ${op} (configure via SpannerConfig.operationDeadlineMs)`
            )
          )
        );
      }, deadlineMs);
      deadlineTimer.unref?.();
      Promise.resolve(promise).then(
        (value) => {
          if (settled) {
            return; // deadline already failed the caller; the library handles the late settle
          }
          clear();
          this.recordOpSuccess(generation);
          resolve(value);
        },
        (error) => {
          if (settled) {
            return;
          }
          clear();
          // A grpc DEADLINE_EXCEEDED (code 4) is the same dead-channel signal arriving via the
          // per-call gRPC deadline — classification for the one counter, not a second path.
          if (error?.code === 4) {
            this.recordDeadlineFailure(generation);
          }
          // Every query/dml/transaction op rejects through here, so this is the one place
          // env-token auth failures (UNAUTHENTICATED) become the typed rotation error.
          reject(this.translateAuthFailure(error));
        }
      );
    });
  }

  // ── Channel-death recycle (one owner for the process-wide client) ─────────

  private recordOpSuccess(generation: number): void {
    if (generation !== SpannerDriver.CLIENT_GENERATION) {
      return; // outcome from a recycled client says nothing about the fresh channel
    }
    SpannerDriver.CONSECUTIVE_DEADLINE_FAILURES = 0;
  }

  private recordDeadlineFailure(generation: number): void {
    if (generation !== SpannerDriver.CLIENT_GENERATION) {
      return;
    }
    SpannerDriver.CONSECUTIVE_DEADLINE_FAILURES += 1;
    if (SpannerDriver.CONSECUTIVE_DEADLINE_FAILURES < this.deadlineFailuresBeforeRecycle()) {
      return;
    }
    // Reset BEFORE recycling: the counter and generation swap happen in this same synchronous
    // frame, so a burst of ops all timing out together triggers exactly one recycle.
    SpannerDriver.CONSECUTIVE_DEADLINE_FAILURES = 0;
    this.recycleClient();
  }

  /**
   * Auth selection for the process-wide client, evaluated once per client construction:
   *
   * - `SPANNER_EMULATOR_HOST` set → no override. The vendor short-circuits auth ENTIRELY on
   *   the emulator path: it swaps in insecure channel credentials, and google-gax returns
   *   those before ever consulting auth (`GrpcClient._getCredentials`: `if (opts.sslCreds)
   *   return opts.sslCreds`) — so emulator construction stays byte-identical to before.
   * - `CLOUDSDK_AUTH_ACCESS_TOKEN` set → the env-token auth client (see SpannerEnvTokenAuth):
   *   the control-plane-minted bearer token authenticates every RPC; expiry re-reads the env /
   *   invokes `SpannerConfig.envTokenRefreshHook`; a dead token is a loud
   *   `SpannerEnvTokenAuthError`, never a silent fall-back to ADC.
   * - neither → no override; the client resolves application-default credentials exactly as it
   *   always has.
   *
   * The selection never changes mid-client: recycleClient() clears ENV_TOKEN_AUTH so only a
   * FRESH client re-selects.
   */
  private envTokenAuthOverride(): { authClient?: NonNullable<SpannerOptions['authClient']> } {
    SpannerDriver.ENV_TOKEN_AUTH = undefined;
    if (process.env.SPANNER_EMULATOR_HOST || !SpannerEnvTokenAuth.envTokenPresent()) {
      return {};
    }
    this.logger.info({
      message: `Spanner auth: env-delivered access token (${SPANNER_ENV_TOKEN_VAR}) — application-default credentials are not consulted`,
    });
    SpannerDriver.ENV_TOKEN_AUTH = new SpannerEnvTokenAuth(this.config.envTokenRefreshHook);
    // GoogleAuth caches any AuthClient verbatim (`cachedCredential = opts.authClient`) and
    // google-gax only ever duck-types it (createFromGoogleCredential → getRequestHeaders); the
    // TS surface narrows `authClient` to JSONClient, hence the one cast at this boundary.
    return {
      authClient: SpannerDriver.ENV_TOKEN_AUTH.authClient as unknown as NonNullable<SpannerOptions['authClient']>,
    };
  }

  /**
   * The env-token auth failure grammar: a grpc UNAUTHENTICATED (code 16) while the client runs
   * on an env-delivered token means the token died before its rotation reached us. The cached
   * token is dropped so the NEXT op re-mints (re-reads the env / re-invokes the refresh hook),
   * and the failure surfaces as a typed error naming the rotation path. Deliberately NO
   * fallback to application-default credentials: silently switching identities would hide that
   * rotation is due and change what the process can reach. ADC mode is untouched — without an
   * active env-token auth, every error passes through unchanged.
   */
  private translateAuthFailure(error: any): any {
    if (error?.code !== 16 || !SpannerDriver.ENV_TOKEN_AUTH) {
      return error;
    }
    SpannerDriver.ENV_TOKEN_AUTH.invalidate();
    const translated = new SpannerEnvTokenAuthError(
      `Spanner rejected the env-delivered access token (${SPANNER_ENV_TOKEN_VAR}): ${error.message}. The token has ` +
        `likely expired; the driver dropped it and will re-read the env / re-invoke SpannerConfig.envTokenRefreshHook ` +
        `on the next op. Rotate the token (re-configure the runtime env and restart, or provide envTokenRefreshHook); ` +
        `the driver never falls back to application-default credentials.`,
      error
    );
    // Its message repeats the backend's: marked, under the status of the vendor error it translates.
    SpannerFailureLine.mark(error, 'The env-delivered access token was rejected');
    return SpannerFailureLine.mark(translated, 'The env-delivered access token was rejected', error);
  }

  /**
   * Drop the process-wide Spanner client so the next op builds a fresh client/channel — the
   * categorical cure for a dead gRPC channel (Mac sleep, NAT drop) that deadlines every op.
   * The old liveness monitor is stopped so its probe/exit escalation can't kill the process
   * for a channel we just abandoned; LIVENESS_MONITOR itself stays pointed at it (stopped)
   * until getSpannerDb() installs the new client's monitor, keeping in-flight ops' error
   * paths callable.
   */
  private recycleClient(): void {
    SpannerDriver.ENV_TOKEN_AUTH = undefined; // the fresh client re-runs auth selection
    this.logger.error({
      message: `Recycling Spanner client after ${this.deadlineFailuresBeforeRecycle()} consecutive op-deadline failures (dead gRPC channel suspected) — a fresh client/channel will be created on the next op`,
    });
    SpannerDriver.CLIENT_GENERATION += 1;
    const oldMonitor = SpannerDriver.LIVENESS_MONITOR;
    const oldDb = SpannerDriver.SPANNER_DB;
    const oldSpanner = SpannerDriver.SPANNER;
    SpannerDriver.SPANNER = undefined;
    SpannerDriver.SPANNER_INSTANCE = undefined;
    SpannerDriver.SPANNER_DB = undefined;
    oldMonitor?.stop();
    // Best-effort teardown of the old client: session deletes are themselves RPCs on the very
    // channel we believe is dead — the recycle must not depend on them succeeding.
    void oldDb?.close().catch(() => undefined);
    try {
      oldSpanner?.close();
    } catch {
      // already torn down
    }
  }

  /**
   * Per-call gax options for the DML RPC (ExecuteBatchDml). The gRPC deadline (see runDml)
   * applies everywhere. The transparent-retry policy differs by backend:
   *
   * - Real Spanner: gax's default unary policy (UNAVAILABLE only) stands. A replay re-sends the
   *   identical request — same seqno, deduped in the same-transaction geometry — and in the
   *   inline-begin geometry only the transaction the client ultimately commits applies durably,
   *   so the transient-blip resilience is safe there.
   * - Emulator (SPANNER_EMULATOR_HOST — the same switch the client library keys on): a replayed
   *   inline-begin DML begins a fresh transaction per attempt, and the abandoned
   *   applied-but-uncommitted siblings are exactly what fed the splice incident's spurious
   *   failures under pool pressure. `retry: null` makes the call single-attempt: a lost response
   *   surfaces as the loss to the caller, deterministically, instead of invisible multi-
   *   transaction churn. Loopback needs no blip resilience.
   */
  private dmlGaxOptions(): { timeout: number; retry?: null } {
    const gaxOptions: { timeout: number; retry?: null } = { timeout: this.getOperationDeadlineMs() };
    if (process.env.SPANNER_EMULATOR_HOST) {
      gaxOptions.retry = null;
    }
    return gaxOptions;
  }

  /**
   * Per-call gax options for a query (ExecuteStreamingSql). The gRPC deadline (see executeQuery)
   * applies everywhere. The transport's own re-send of the call differs by backend:
   *
   * - Real Spanner: gax's default stands. A streamed call that fails before any response is sent
   *   again by the transport (twice at the most, seconds apart) — its resilience to a transient
   *   blip.
   * - Emulator (SPANNER_EMULATOR_HOST — the same switch the client library keys on), on a
   *   transaction the driver drives: `noResponseRetries: 0` makes the call single-attempt. What
   *   fails a query before any response there is an ABORT — the emulator holds one read-write
   *   transaction at a time and aborts any other, where Spanner would often make it wait — and a
   *   re-send cannot cure it: on the aborted transaction it is aborted again, and as a
   *   transaction's first statement it begins a fresh transaction of its own, seconds later
   *   either way. The abort is the runner's to act on — the whole body runs again — so it reaches
   *   the runner at once. Any other failure before a response reaches the caller at once as well,
   *   but for an unreachable emulator, which the client library's own result stream sends again
   *   by itself, with no wait of its own: emulatorChannelOptions is what spaces those.
   */
  private queryGaxOptions(runner: Database | Transaction | Snapshot): {
    timeout: number;
    retryRequestOptions?: { noResponseRetries: number };
  } {
    const gaxOptions: { timeout: number; retryRequestOptions?: { noResponseRetries: number } } = {
      timeout: this.getOperationDeadlineMs(),
    };
    if (process.env.SPANNER_EMULATOR_HOST && SpannerDriver.RUNNER_ATTEMPTS.has(runner as Transaction)) {
      gaxOptions.retryRequestOptions = { noResponseRetries: 0 };
    }
    return gaxOptions;
  }

  /**
   * Channel options of the driver's own for the process-wide client, by backend:
   *
   * - Real Spanner: none.
   * - Emulator (SPANNER_EMULATOR_HOST — the same switch the client library keys on): a retry
   *   policy of the gRPC library's own for the two streamed read calls, for UNAVAILABLE alone:
   *   five attempts, the wait between them drawn by the library at random between nothing and a
   *   backoff that starts at 0.2 s and doubles to 2 s — a tenth of a second doubling to a second
   *   on average. A query on a transaction the driver drives is not sent again by the transport
   *   there (queryGaxOptions), and while the emulator cannot be reached the client library's own
   *   result stream sends it again at once, without a wait or a count: thousands of sends a
   *   second. With the policy each of those sends first waits out gRPC's own spaced attempts, so
   *   that loop is paced: a few sends a second. An abort is not UNAVAILABLE: it is retried by no
   *   one here and still reaches the runner at once.
   */
  private emulatorChannelOptions(): { 'grpc.service_config'?: string } {
    if (!process.env.SPANNER_EMULATOR_HOST) {
      return {};
    }
    const streamedReads = ['ExecuteStreamingSql', 'StreamingRead'].map((method) => ({
      service: 'google.spanner.v1.Spanner',
      method,
    }));
    return {
      'grpc.service_config': JSON.stringify({
        methodConfig: [
          {
            name: streamedReads,
            retryPolicy: {
              maxAttempts: 5,
              initialBackoff: '0.2s',
              maxBackoff: '2s',
              backoffMultiplier: 2,
              retryableStatusCodes: ['UNAVAILABLE'],
            },
          },
        ],
      }),
    };
  }

  /**
   * Session-pool options for the process-wide Database handle (`Instance.database()`'s second
   * argument — the only place pool options enter; the Spanner client constructor carries none).
   * An explicit `SpannerConfig.sessionPoolOptions` is the contract and always wins. Otherwise,
   * by backend:
   *
   * - Real Spanner: the vendor's defaults stand (`min: 25, incStep: 25` — an eager 25-session
   *   fill in the handle's constructor, growth in steps of 25). Production's pool is untouched.
   * - Emulator (SPANNER_EMULATOR_HOST — the same switch the client library keys on): sessions on
   *   demand, `min: 0, incStep: 1`. The emulator is local and single-tenant, and the FILL is the
   *   cost, not the sessions: every fresh Database pays a 25-session BatchCreateSessions burst on
   *   its first op, and jest's per-file module registry gives each suite a fresh driver — a
   *   340-suite package paid it ~340 times, the bursts contending under two workers until a
   *   suite's first op tripped its 60 s timeout (flow, 2026-09-05), and the emulator never reaps
   *   the 25 sessions each suite leaves behind. A suite peaks at one or two sessions; it gets
   *   them when it asks.
   */
  private sessionPoolOptions(): SessionPoolOptions | undefined {
    if (this.config.sessionPoolOptions) {
      return this.config.sessionPoolOptions;
    }
    if (process.env.SPANNER_EMULATOR_HOST) {
      return { min: 0, incStep: 1 };
    }
    return undefined;
  }

  private transactionRetryTimeoutMs(): number {
    return this.config.transactionRetryTimeoutMs ?? SpannerDriver.DEFAULT_TRANSACTION_RETRY_TIMEOUT_MS;
  }

  /**
   * A caller's retry policy as a bound the bounded road runs under — none for no policy (the
   * runner's road), one attempt for `'none'`. A policy that cannot be read is refused here, at
   * the call, before any attempt: attempts a whole number of at least 1, maxMs positive when given.
   */
  private retryBound(policy: TransactionRetryPolicy | undefined): RetryBound | undefined {
    if (policy === undefined) {
      return undefined;
    }
    if (policy === 'none') {
      return { attempts: 1 };
    }
    if (!Number.isInteger(policy.attempts) || policy.attempts < 1) {
      throw new Error(
        `A transaction retry policy's attempts must be a whole number of at least 1; got ${String(policy.attempts)}`
      );
    }
    if (policy.maxMs !== undefined && !(policy.maxMs > 0)) {
      throw new Error(`A transaction retry policy's maxMs must be a positive number; got ${String(policy.maxMs)}`);
    }
    return { attempts: policy.attempts, maxMs: policy.maxMs };
  }

  /** The driver's short wait before the attempt after `attempt` is re-run (see BOUNDED_RETRY_BASE_DELAY_MS). */
  private boundedRetryDelayMs(attempt: number): number {
    const ladder = Math.min(
      SpannerDriver.BOUNDED_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1),
      SpannerDriver.BOUNDED_RETRY_MAX_DELAY_MS
    );
    return ladder + Math.floor(Math.random() * SpannerDriver.BOUNDED_RETRY_JITTER_MS);
  }

  /**
   * The wait the runner is named after attempt `attempt` on the emulator (abortShownToTheRunner):
   * the driver's short ladder, but doubling on to the client library's own ceiling instead of
   * stopping at a second. The emulator holds one read-write transaction at a time, and each time
   * another asks for the database it aborts the holder with a chance of its own choosing (one in
   * five unless set): a transaction held open is asked again no more often than the doubling
   * asks, never once a second. A conflict there is usually over in the other transaction's few
   * local statements, long before the ladder has grown.
   */
  private emulatorRetryDelayMs(attempt: number): number {
    const ladder = Math.min(
      SpannerDriver.BOUNDED_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1),
      SpannerDriver.EMULATOR_RETRY_MAX_DELAY_MS
    );
    return ladder + Math.floor(Math.random() * SpannerDriver.BOUNDED_RETRY_JITTER_MS);
  }

  /**
   * An abort on its way to the client library's runner when the write names no retry policy. The
   * runner re-runs the body on it, on the same session, after the delay it reads on the error.
   * Where the backend named one, the abort goes as it is. Where it named none, the abort goes as
   * PromptlyRetriedAbort, naming the driver's short delay (boundedRetryDelayMs; on the emulator,
   * emulatorRetryDelayMs) in place of the runner's 2^n seconds — for as long as the caller is
   * still waiting: past the operation deadline, which has failed the caller by then
   * (withDeadline), the abort goes as it is again. One line at info says so each time, with
   * nothing of the write on it: the attempt, the delay the driver named, the time since the first
   * attempt began, and the shape of the statement the abort arrived at.
   */
  private abortShownToTheRunner(op: string, abort: unknown, attempt: number, startTime: bigint): unknown {
    const elapsedMs = Number(process.hrtime.bigint() - startTime) / 1_000_000;
    const goesAsItIs = PromptlyRetriedAbort.delayNamedByBackend(abort) || elapsedMs >= this.getOperationDeadlineMs();
    const namedDelayMs = process.env.SPANNER_EMULATOR_HOST
      ? this.emulatorRetryDelayMs(attempt)
      : this.boundedRetryDelayMs(attempt);
    const delayMs = goesAsItIs ? undefined : namedDelayMs;
    const statement = abort instanceof SpannerOperationError ? abort.statement : undefined;
    this.writeStatementLine(() =>
      this.logger.info({
        message: `Transaction aborted and retried: ${op}`,
        obj: { attempt, delayMs, elapsedMs, statement },
      })
    );
    return delayMs === undefined ? abort : new PromptlyRetriedAbort(abort, delayMs);
  }

  private deadlineFailuresBeforeRecycle(): number {
    return this.config.deadlineFailuresBeforeRecycle ?? 3;
  }

  /**
   * Bind-boundary typing, the SQL half (the wire half is wireParams()). A JSON column binds as
   * `PARSE_JSON(@p, wide_number_mode=>'round')` over a STRING param, never as a JSON-typed param:
   * Spanner parses a JSON-typed param in its default `exact` mode and refuses any number whose
   * text does not survive its own float64 canonicalization — ordinary shortest-form doubles
   * included (`0.915908`, `297.3344693281405`; their 17-digit forms are refused too), so no
   * client-side rendering is guaranteed to pass and the write fails with OUT_OF_RANGE "Input
   * number: 0.915908 cannot round-trip through string representation". `'round'` is the vendor's
   * documented remedy: Spanner stores the nearest float64 and renders it back with up to 17
   * significant digits, which parses to the identical JS double — the value round-trips exactly
   * through the client. The emulator enforces the rule on JSON literals and on PARSE_JSON, not on
   * JSON-typed params (JsonParams.test.ts applies it to the wire form by hand).
   */
  private paramExpression = (placeholder: string, type: ParamType): string =>
    type === 'json' ? `PARSE_JSON(${placeholder}, wide_number_mode=>'round')` : placeholder;

  /**
   * Bind-boundary typing, the wire half — every query/dml param passes through here on its way
   * to the client. Typing is categorical: driven by the statement's types map, which carries the
   * COLUMN type (SpannerColumnTypeFactory via getColumnType), never by the value's shape.
   *
   * FLOAT64: the client codec encodes param VALUES by their JS shape, ignoring the declared
   * param type — any integral JS number (`0`, `7`) is stringified into the INT64 wire encoding,
   * which a FLOAT64 column rejects ("Could not parse 0 as a FLOAT64"). `Spanner.float()` is the
   * client's own escape hatch: the codec unwraps it to a raw number, FLOAT64's correct encoding,
   * so `0` and `0.5` bind identically. Scalars and ARRAY<FLOAT64> elements are both wrapped;
   * non-number values (null) pass through untouched.
   *
   * JSON: the value travels as its JSON text in a STRING param — the operand of the PARSE_JSON
   * that paramExpression() stood in for its placeholder — so the param is re-typed `string`.
   * null stays null (PARSE_JSON(NULL) is NULL). The two halves are one binding: a hand-written
   * statement declaring a `json` param renders its placeholder through paramExpression() too.
   */
  private wireParams(namedParams?: Statement['namedParams']): {
    params?: { [param: string]: any };
    types?: { [param: string]: any };
  } {
    // An untyped statement (hand-written generators may carry params with no types map) has
    // nothing to key the typing on — the params pass through exactly as written.
    if (!namedParams?.types) {
      return { params: namedParams?.params, types: namedParams?.types };
    }
    const types: { [param: string]: string | { type: string; child?: { type: string } } } = { ...namedParams.types };
    const params: { [param: string]: any } = { ...namedParams.params };
    for (const [name, type] of Object.entries(types)) {
      const value = params[name];
      if (type === 'float64' && typeof value === 'number') {
        params[name] = Spanner.float(value);
      } else if (type === 'json') {
        params[name] = value === undefined || value === null ? null : JSON.stringify(value);
        types[name] = 'string';
      } else if (
        typeof type === 'object' &&
        type.type === 'array' &&
        type.child?.type === 'float64' &&
        Array.isArray(value)
      ) {
        params[name] = value.map((element) => (typeof element === 'number' ? Spanner.float(element) : element));
      }
    }
    return { params, types };
  }

  /**
   * Execute a schema write operation — one long-running operation for the WHOLE statement list
   * (`UpdateDatabaseDdl` applies the statements in order). Sequential per-statement operations
   * are what made a 37-statement prod boot take 10m31s; callers batch and pass the list.
   *
   * Partial-failure semantics (verified against the emulator; matches Spanner's documented
   * batch-DDL behavior — both phases are covered in BatchedDdl.test.ts):
   * - VALIDATION failure (schema-shape errors, checked upfront for the whole batch, in order,
   *   against the projected schema): the batch is rejected before anything applies — NOTHING
   *   lands. Strictly safer than the old serial path, which stranded the earlier statements.
   * - APPLY failure (data-dependent errors, e.g. a unique-index backfill over duplicate rows):
   *   statements BEFORE the failing one stay applied; the failing one and everything after are
   *   cancelled — the serial path's semantics.
   * Neither phase reports a positional statement index: the backend error names the offending
   * OBJECT (table/index/column). The failure log below carries the full statement list plus
   * that reason, which together locate the statement.
   */
  async runUpdateSchema(statements: string | string[]): Promise<void> {
    const statementList = Array.isArray(statements) ? statements : [statements];
    const startTime = process.hrtime.bigint();
    try {
      this.logger.debug({ message: `Executing schema update`, obj: { statements: statementList } });
      const [operation] = await this.getSpannerDb().updateSchema(statementList);
      await operation.promise();
      const durationMs = Number(process.hrtime.bigint() - startTime) / 1_000_000;
      this.logger.debug({
        message: `Schema update executed`,
        obj: { statementCount: statementList.length, durationMs },
      });
    } catch (error: any) {
      const durationMs = Number(process.hrtime.bigint() - startTime) / 1_000_000;
      SpannerFailureLine.mark(error, 'Failed when executing schema update');
      this.logger.error({
        message: `Failed when executing schema update`,
        // The status and the driver's sentence; the backend's reason (a failed backfill quotes
        // the row it met) rides the line only behind the values switch.
        obj: { statements: statementList, cause: SpannerFailureLine.causeOf(error), durationMs },
      });
      // DDL is exempt from withDeadline, so it carries its own env-token auth translation.
      throw this.translateAuthFailure(error);
    }
  }

  /**
   * The ONE door a statement's log line is written through — the owner of the rule that writing
   * a line can NEVER change what the driver throws, or whether a statement runs. A statement
   * line is written on the way to an RPC or to a `throw`, so whatever goes wrong while building
   * or writing it — a log writer that is down, a serializer meeting a value it cannot print (a
   * bigint or a throwing `toJSON`, under the values switch), a helper meeting a shape nobody
   * foresaw — is caught HERE and reported as one FIXED line that carries nothing of the
   * statement; the caller then goes on exactly as it was going to. If the logger itself is what
   * failed, the fixed line fails too and is dropped: nothing is left to write with.
   */
  private writeStatementLine(write: () => void): void {
    try {
      write();
    } catch {
      try {
        this.logger.error({ message: `Failed to write a statement log line` });
      } catch {
        // The logger itself is what failed: nothing is left to write with, and nothing here may throw.
      }
    }
  }

  /**
   * What a statement's log line carries for its bound parameters — every line the driver writes
   * about a statement, at every level: `params`, the DESCRIPTION (describeParams), and — only
   * behind the dev-only switch (SpannerLogValues) — `paramValues`, the values as bound. Total: a
   * statement whose params cannot even be reached is the one word `unreadable`.
   */
  private loggedParams(namedParams?: Statement['namedParams']): {
    params?: ParamsDescription;
    paramValues?: { [param: string]: unknown };
  } {
    try {
      return { params: this.describeParams(namedParams), ...SpannerLogValues.ofStatement(namedParams?.params) };
    } catch {
      return { params: 'unreadable' };
    }
  }

  /**
   * A statement's bound parameters as a LOG LINE carries them — the one owner of that form: each
   * parameter's NAME, its TYPE and, for strings, arrays and bytes, its LENGTH. Never a value: a
   * parameter is row content (a presented token, a credential hash, an address), and a log line
   * outlives and out-travels the row it came from. The SQL text beside it carries placeholders
   * only, so name + type + length is what locates a failure (which parameter was null, which was
   * oversized) without quoting it.
   *
   * The type is the statement's DECLARED type (the column type the statement factory stamped; an
   * array renders as `array<child>`); a parameter with no declared type — a hand-written statement
   * with no types map — is described by the KIND of its value instead (paramKind).
   *
   * TOTAL, for any input — a hand-written statement can carry anything: a parameter that cannot
   * be read is described as `unreadable` (describeParam), and a params map that cannot even be
   * walked is the one word `unreadable`.
   */
  private describeParams(namedParams?: Statement['namedParams']): ParamsDescription | undefined {
    try {
      if (!namedParams?.params) {
        return undefined;
      }
      const params: { [param: string]: unknown } = namedParams.params;
      const types: { [param: string]: ParamType | undefined } = namedParams.types ?? {};
      const described: { [param: string]: ParamDescription } = {};
      for (const name of Object.keys(params)) {
        described[name] = this.describeParam(
          () => params[name],
          () => types[name]
        );
      }
      return described;
    } catch {
      return 'unreadable';
    }
  }

  /**
   * One parameter, described: its declared type (or the kind of its value), a length for
   * strings, arrays and bytes, null named. The value and its declared type are READ in here, so
   * a read that throws — an accessor, a revoked proxy, a type nobody can print — is described as
   * `unreadable` and its neighbours still are described. A length that is not a number is no
   * length: nothing a value says about itself rides the line but that one number.
   */
  private describeParam(read: () => unknown, readDeclared: () => ParamType | undefined): ParamDescription {
    try {
      const value = read();
      const declared = readDeclared();
      const description: ParamDescription = {
        type: !declared
          ? this.paramKind(value)
          : typeof declared === 'string'
            ? declared
            : `${declared.type}<${declared.child?.type ?? 'unknown'}>`,
      };
      if (typeof value === 'string' || Array.isArray(value) || value instanceof Uint8Array) {
        const length: unknown = value.length;
        if (typeof length === 'number') {
          description.length = length;
        }
      }
      if (value === null || value === undefined) {
        description.null = true;
      }
      return description;
    } catch {
      return { type: 'unreadable' };
    }
  }

  /** The kind of a bound value, for a parameter with no declared type — a word, never the value. */
  private paramKind(value: unknown): string {
    if (value === null || value === undefined) {
      return 'null';
    }
    if (Array.isArray(value)) {
      return 'array';
    }
    if (value instanceof Date) {
      return 'date';
    }
    if (value instanceof Uint8Array) {
      return 'bytes';
    }
    return typeof value;
  }
}
