import {
  Db,
  DbDriver,
  Record,
  Table,
  TableWatcher,
  TableWatcherMap,
  Reference,
  ReferenceArray,
  DefaultTransactionContextFactory,
} from '@proteinjs/db';
import { QueryBuilder } from '@proteinjs/db-query';
import { DbTestEnvironment } from '../util/DbTestEnvironment';
import { TableWatcherRunner } from '../../src/TableWatcherRunner';
import {
  cascadeDeleteTestTables,
  GroupArr,
  GroupDyn,
  GroupRef,
  GuardedHolderArr,
  GuardedHolderDyn,
  GuardedHolderRef,
  GuardedMember,
  MemberArr,
  MemberArrRev,
  MemberDyn,
  MemberRef,
  Pilot,
  Post,
  Robot,
  Worker,
} from '../util/tables/cascadeDeleteTestTables';

type TableWatcherRunnerStatics = { tableWatcherMap: TableWatcherMap };

/** A holder row a case inserted, and the records its cascading column names. */
type InsertedHolder = { holderId: string; memberIds: string[] };

/**
 * Keeps the rows named in `keep` out of a delete of its table, the way a before-delete hook does
 * it: out of the delete's statement and out of its list of rows.
 */
class KeepingWatcher implements TableWatcher {
  constructor(
    private watched: Table<any>,
    private keep: string[]
  ) {}

  name(): string {
    return `KeepingWatcher(${this.watched.name})`;
  }

  table(): Table<Record> {
    return this.watched;
  }

  async beforeDelete<T extends Record>(
    recordsToDelete: T[],
    _initialQb: QueryBuilder<T>,
    deleteQb: QueryBuilder<T>
  ): Promise<void> {
    const kept = recordsToDelete.map((row) => row.id).filter((id) => this.keep.includes(id));
    if (kept.length === 0) {
      return;
    }
    deleteQb.condition({ field: 'id', operator: 'NOT IN', value: kept as T[keyof T][] });
    for (let i = recordsToDelete.length - 1; i >= 0; i--) {
      if (kept.includes(recordsToDelete[i].id)) {
        recordsToDelete.splice(i, 1);
      }
    }
  }
}

/**
 * Public test suite factory.
 */
export const cascadeDeleteTests = (
  driver: DbDriver,
  transactionContextFactory: DefaultTransactionContextFactory,
  dropTable: (table: Table<any>) => Promise<void>
) => {
  return () => {
    const db = new Db(driver, undefined, transactionContextFactory);
    const testEnv = new DbTestEnvironment(driver, dropTable);

    beforeAll(async () => await testEnv.beforeAll(), 120000);
    afterAll(async () => await testEnv.afterAll(), 120000);

    /**
     * -------------------- Cascade Delete (holder → referenced) --------------------
     */
    describe('Cascade Delete', () => {
      test('ReferenceColumn: deleting holder deletes referenced record', async () => {
        const memberTable = cascadeDeleteTestTables.MemberRef;
        const groupTable = cascadeDeleteTestTables.GroupRef;

        const m = await db.insert(memberTable, { name: 'Alice' });
        const g = await db.insert(groupTable, {
          groupName: 'G-Ref',
          memberRef: new Reference<MemberRef>(memberTable.name, m.id),
        });

        const delQb = new QueryBuilder<GroupRef>(groupTable.name).condition({
          field: 'id',
          operator: '=',
          value: g.id,
        });
        const deleted = await db.delete(groupTable, delQb);
        expect(deleted).toBe(1);

        const remaining = await db.query(memberTable, {});
        expect(remaining.length).toBe(0);
      });

      test('ReferenceArrayColumn: deleting holder deletes all referenced records', async () => {
        const memberTable = cascadeDeleteTestTables.MemberArr;
        const groupTable = cascadeDeleteTestTables.GroupArr;

        const m1 = await db.insert(memberTable, { name: 'Bob' });
        const m2 = await db.insert(memberTable, { name: 'Charlie' });
        const m3 = await db.insert(memberTable, { name: 'Dana' });

        const g = await db.insert(groupTable, {
          groupName: 'G-Arr',
          memberRefs: new ReferenceArray<MemberArr>(memberTable.name, [m1.id, m2.id]),
        });

        const delQb = new QueryBuilder<GroupArr>(groupTable.name).condition({
          field: 'id',
          operator: '=',
          value: g.id,
        });
        const deleted = await db.delete(groupTable, delQb);
        expect(deleted).toBe(1);

        const remaining = await db.query(memberTable, {});
        expect(remaining.length).toBe(1);
        expect(remaining[0].id).toBe(m3.id);
      });

      test('DynamicReferenceColumn: deleting holder deletes dynamically referenced record', async () => {
        const memberTable = cascadeDeleteTestTables.MemberDyn;
        const groupTable = cascadeDeleteTestTables.GroupDyn;

        const m = await db.insert(memberTable, { name: 'Dina' });
        const g = await db.insert(groupTable, {
          groupName: 'G-Dyn',
          memberDynTableName: memberTable.name,
          memberDynRef: new Reference<MemberDyn>(memberTable.name, m.id),
        });

        const delQb = new QueryBuilder<GroupDyn>(groupTable.name).condition({
          field: 'id',
          operator: '=',
          value: g.id,
        });
        const deleted = await db.delete(groupTable, delQb);
        expect(deleted).toBe(1);

        const remaining = await db.query(memberTable, {});
        expect(remaining.length).toBe(0);
      });

      /**
       * A table's before-delete watchers are asked before the rows' column cascades run, and the
       * cascades follow the list of rows as the watchers left it. So a row a watcher keeps out of
       * a delete keeps the records its column cascades to, whichever kind of reference column
       * names them; the row that was not kept loses its own; and a delete whose every row is kept
       * answers 0 and deletes nothing. With the cascades run first, a kept row stood and the
       * records it names were gone.
       */
      test('a row a before-delete watcher keeps out of a delete keeps the records its column cascades to, for each kind of reference column', async () => {
        // A holder table for each kind of cascading reference column, with a way to insert one of
        // its rows together with the records that row cascades to.
        const kinds: {
          kind: string;
          holderTable: Table<any>;
          memberTable: Table<any>;
          insertHolder: (label: string) => Promise<InsertedHolder>;
        }[] = [
          {
            kind: 'ReferenceColumn',
            holderTable: cascadeDeleteTestTables.GroupRef,
            memberTable: cascadeDeleteTestTables.MemberRef,
            insertHolder: async (label) => {
              const member = await db.insert(cascadeDeleteTestTables.MemberRef, { name: `${label}: member` });
              const holder = await db.insert(cascadeDeleteTestTables.GroupRef, {
                groupName: label,
                memberRef: new Reference<MemberRef>(cascadeDeleteTestTables.MemberRef.name, member.id),
              });
              return { holderId: holder.id, memberIds: [member.id] };
            },
          },
          {
            kind: 'ReferenceArrayColumn',
            holderTable: cascadeDeleteTestTables.GroupArr,
            memberTable: cascadeDeleteTestTables.MemberArr,
            insertHolder: async (label) => {
              const first = await db.insert(cascadeDeleteTestTables.MemberArr, { name: `${label}: first member` });
              const second = await db.insert(cascadeDeleteTestTables.MemberArr, { name: `${label}: second member` });
              const memberIds = [first.id, second.id];
              const holder = await db.insert(cascadeDeleteTestTables.GroupArr, {
                groupName: label,
                memberRefs: new ReferenceArray<MemberArr>(cascadeDeleteTestTables.MemberArr.name, memberIds),
              });
              return { holderId: holder.id, memberIds };
            },
          },
          {
            kind: 'DynamicReferenceColumn',
            holderTable: cascadeDeleteTestTables.GroupDyn,
            memberTable: cascadeDeleteTestTables.MemberDyn,
            insertHolder: async (label) => {
              const member = await db.insert(cascadeDeleteTestTables.MemberDyn, { name: `${label}: member` });
              const holder = await db.insert(cascadeDeleteTestTables.GroupDyn, {
                groupName: label,
                memberDynTableName: cascadeDeleteTestTables.MemberDyn.name,
                memberDynRef: new Reference<MemberDyn>(cascadeDeleteTestTables.MemberDyn.name, member.id),
              });
              return { holderId: holder.id, memberIds: [member.id] };
            },
          },
        ];
        const idIn = (table: Table<any>, ids: string[]) =>
          new QueryBuilder<any>(table.name).condition({ field: 'id', operator: 'IN', value: ids });
        const standing = async (table: Table<any>, ids: string[]) => (await db.query(table, idIn(table, ids))).length;

        // A keeping watcher stands on each holder table for this case alone: its entry is seated in
        // the runner's map by hand and the standing entry is put back at the end.
        const keep: string[] = [];
        const watcherMap = (TableWatcherRunner as unknown as TableWatcherRunnerStatics).tableWatcherMap;
        const standingEntries = kinds.map(({ holderTable }) => watcherMap[holderTable.name]);
        for (const { holderTable } of kinds) {
          watcherMap[holderTable.name] = {
            beforeInsert: [],
            afterInsert: [],
            beforeUpdate: [],
            afterUpdate: [],
            beforeDelete: [new KeepingWatcher(holderTable, keep)],
            afterDelete: [],
            afterDeleteDurable: [],
          };
        }
        const insertedHolderIds: { [holderTableName: string]: string[] } = {};

        try {
          const met: { [kind: string]: unknown } = {};
          for (const { kind, holderTable, memberTable, insertHolder } of kinds) {
            const kept = await insertHolder('Kept');
            const removed = await insertHolder('Removed');
            const alone = await insertHolder('Alone');
            insertedHolderIds[holderTable.name] = [kept.holderId, removed.holderId, alone.holderId];
            keep.push(kept.holderId, alone.holderId);

            const deletedOfTwo = await db.delete(holderTable, idIn(holderTable, [kept.holderId, removed.holderId]));
            const aDeleteOfTwoRowsOneKept = {
              deleted: deletedOfTwo,
              keptRowStands: (await standing(holderTable, [kept.holderId])) === 1,
              recordsOfTheKeptRowStanding: await standing(memberTable, kept.memberIds),
              removedRowStands: (await standing(holderTable, [removed.holderId])) === 1,
              recordsOfTheRemovedRowStanding: await standing(memberTable, removed.memberIds),
            };

            const deletedOfOne = await db.delete(holderTable, { id: alone.holderId });
            const aDeleteOfOneRowKept = {
              deleted: deletedOfOne,
              keptRowStands: (await standing(holderTable, [alone.holderId])) === 1,
              recordsOfTheKeptRowStanding: await standing(memberTable, alone.memberIds),
            };
            met[kind] = { aDeleteOfTwoRowsOneKept, aDeleteOfOneRowKept };
          }

          const aKeptRowKeepsItsRecords = (recordsEachRowCascadesTo: number) => ({
            aDeleteOfTwoRowsOneKept: {
              deleted: 1,
              keptRowStands: true,
              recordsOfTheKeptRowStanding: recordsEachRowCascadesTo,
              removedRowStands: false,
              recordsOfTheRemovedRowStanding: 0,
            },
            aDeleteOfOneRowKept: {
              deleted: 0,
              keptRowStands: true,
              recordsOfTheKeptRowStanding: recordsEachRowCascadesTo,
            },
          });
          expect(met).toEqual({
            ReferenceColumn: aKeptRowKeepsItsRecords(1),
            ReferenceArrayColumn: aKeptRowKeepsItsRecords(2),
            DynamicReferenceColumn: aKeptRowKeepsItsRecords(1),
          });
        } finally {
          kinds.forEach(({ holderTable }, i) => {
            if (standingEntries[i]) {
              watcherMap[holderTable.name] = standingEntries[i];
            } else {
              delete watcherMap[holderTable.name];
            }
          });
          // With no watcher keeping them, the rows this case inserted go, each with its records.
          for (const { holderTable } of kinds) {
            await db.delete(holderTable, idIn(holderTable, insertedHolderIds[holderTable.name] ?? []));
          }
        }
      });
    });

    /**
     * -------------------- Reverse Cascade Delete (referenced → holder) --------------------
     */
    describe('Reverse Cascade Delete', () => {
      test('ReferenceColumn: deleting referenced record deletes the holder', async () => {
        const postTable = cascadeDeleteTestTables.Post;
        const commentTable = cascadeDeleteTestTables.Comment;

        const post = await db.insert(postTable, { title: 'Hello World' });
        await db.insert(commentTable, {
          text: 'Nice post!',
          postRef: new Reference<Post>(postTable.name, post.id),
        });

        const delQb = new QueryBuilder<Post>(postTable.name).condition({
          field: 'id',
          operator: '=',
          value: post.id,
        });
        const deleted = await db.delete(postTable, delQb);
        expect(deleted).toBe(1);

        const remaining = await db.query(commentTable, {});
        expect(remaining.length).toBe(0);
      });

      test('ReferenceArrayColumn: deleting a referenced record deletes the holder', async () => {
        const memberTable = cascadeDeleteTestTables.MemberArrRev;
        const groupTable = cascadeDeleteTestTables.GroupArrRev;

        const m1 = await db.insert(memberTable, { name: 'Alice' });
        const m2 = await db.insert(memberTable, { name: 'Bob' });

        await db.insert(groupTable, {
          groupName: 'G-RevArr',
          memberRefs: new ReferenceArray<MemberArrRev>(memberTable.name, [m1.id, m2.id]),
        });

        const delQb = new QueryBuilder<MemberArrRev>(memberTable.name).condition({
          field: 'id',
          operator: '=',
          value: m1.id,
        });
        const deleted = await db.delete(memberTable, delQb);
        expect(deleted).toBe(1);

        const remainingGroups = await db.query(groupTable, {});
        expect(remainingGroups.length).toBe(0);
      });

      test('DynamicReferenceColumn: deleting referenced record deletes the holder', async () => {
        const workerTable = cascadeDeleteTestTables.Worker;
        const taskTable = cascadeDeleteTestTables.Task;

        const worker = await db.insert(workerTable, { name: 'Wally Worker' });
        await db.insert(taskTable, {
          title: 'Assemble Widget',
          assigneeTableName: workerTable.name,
          assigneeRef: new Reference<Worker>(workerTable.name, worker.id),
        });

        const delQb = new QueryBuilder<Worker>(workerTable.name).condition({
          field: 'id',
          operator: '=',
          value: worker.id,
        });
        const deleted = await db.delete(workerTable, delQb);
        expect(deleted).toBe(1);

        const remainingTasks = await db.query(taskTable, {});
        expect(remainingTasks.length).toBe(0);
      });

      test('DynamicReferenceColumn: edge applies to every target table, scoped per row', async () => {
        const pilotTable = cascadeDeleteTestTables.Pilot;
        const robotTable = cascadeDeleteTestTables.Robot;
        const missionTable = cascadeDeleteTestTables.Mission;

        const pilot = await db.insert(pilotTable, { name: 'Pia Pilot' });
        const robot = await db.insert(robotTable, { name: 'Rusty Robot' });
        const pilotMission = await db.insert(missionTable, {
          title: 'Fly Cargo',
          assigneeTableName: pilotTable.name,
          assigneeRef: new Reference<Pilot>(pilotTable.name, pilot.id),
        });
        await db.insert(missionTable, {
          title: 'Weld Hull',
          assigneeTableName: robotTable.name,
          assigneeRef: new Reference<Robot>(robotTable.name, robot.id),
        });

        // Deleting the robot deletes only the robot-assigned mission; the pilot's survives
        const robotDelQb = new QueryBuilder<Robot>(robotTable.name).condition({
          field: 'id',
          operator: '=',
          value: robot.id,
        });
        const robotsDeleted = await db.delete(robotTable, robotDelQb);
        expect(robotsDeleted).toBe(1);

        const missionsAfterRobot = await db.query(missionTable, {});
        expect(missionsAfterRobot.length).toBe(1);
        expect(missionsAfterRobot[0].id).toBe(pilotMission.id);

        // The same column reverse-cascades off the other target table too
        const pilotDelQb = new QueryBuilder<Pilot>(pilotTable.name).condition({
          field: 'id',
          operator: '=',
          value: pilot.id,
        });
        const pilotsDeleted = await db.delete(pilotTable, pilotDelQb);
        expect(pilotsDeleted).toBe(1);

        const missionsAfterPilot = await db.query(missionTable, {});
        expect(missionsAfterPilot.length).toBe(0);
      });
    });

    /**
     * -------------------- Cascade Delete as system (holder → guarded referenced) --------------------
     * A system delete's cascade runs with the authority of the write that fired it. The children's
     * table refuses every non-system query (a scoped table's shape), and the delete runs in a fresh
     * async context with no session — a background sweep's shape. Before the fix the cascade hooks
     * ran as a non-system Db, and every case below failed with the guarded table's refusal.
     */
    describe('Cascade Delete as system', () => {
      const systemDb = new Db(driver, undefined, transactionContextFactory, true);
      const memberTable = cascadeDeleteTestTables.GuardedMember;

      /** A fresh async context with nothing inherited from the test's own — a background sweep's shape. */
      const inFreshContext = <T>(fn: () => Promise<T>): Promise<T> =>
        new Promise<T>((resolve, reject) => {
          setImmediate(() => {
            fn().then(resolve, reject);
          });
        });

      test('ReferenceColumn: a system delete of the holder deletes the guarded referenced record', async () => {
        const holderTable = cascadeDeleteTestTables.GuardedHolderRef;

        const m = await systemDb.insert(memberTable, { name: 'Gail' });
        const h = await systemDb.insert(holderTable, {
          holderName: 'H-Ref',
          memberRef: new Reference<GuardedMember>(memberTable.name, m.id),
        });

        const delQb = new QueryBuilder<GuardedHolderRef>(holderTable.name).condition({
          field: 'id',
          operator: '=',
          value: h.id,
        });
        const deleted = await inFreshContext(() => systemDb.delete(holderTable, delQb));
        expect(deleted).toBe(1);

        expect(await systemDb.query(memberTable, { id: m.id })).toHaveLength(0);
      });

      test('ReferenceArrayColumn: a system delete of the holder deletes every guarded referenced record', async () => {
        const holderTable = cascadeDeleteTestTables.GuardedHolderArr;

        const m1 = await systemDb.insert(memberTable, { name: 'Gus' });
        const m2 = await systemDb.insert(memberTable, { name: 'Greta' });
        const m3 = await systemDb.insert(memberTable, { name: 'Glen' });
        const h = await systemDb.insert(holderTable, {
          holderName: 'H-Arr',
          memberRefs: new ReferenceArray<GuardedMember>(memberTable.name, [m1.id, m2.id]),
        });

        const delQb = new QueryBuilder<GuardedHolderArr>(holderTable.name).condition({
          field: 'id',
          operator: '=',
          value: h.id,
        });
        const deleted = await inFreshContext(() => systemDb.delete(holderTable, delQb));
        expect(deleted).toBe(1);

        expect(await systemDb.query(memberTable, { id: m1.id })).toHaveLength(0);
        expect(await systemDb.query(memberTable, { id: m2.id })).toHaveLength(0);
        // The unreferenced member stands: the cascade is the stored ids, nothing wider.
        expect(await systemDb.query(memberTable, { id: m3.id })).toHaveLength(1);
      });

      test('DynamicReferenceColumn: a system delete of the holder deletes the guarded dynamically referenced record', async () => {
        const holderTable = cascadeDeleteTestTables.GuardedHolderDyn;

        const m = await systemDb.insert(memberTable, { name: 'Gwen' });
        const h = await systemDb.insert(holderTable, {
          holderName: 'H-Dyn',
          memberDynTableName: memberTable.name,
          memberDynRef: new Reference<GuardedMember>(memberTable.name, m.id),
        });

        const delQb = new QueryBuilder<GuardedHolderDyn>(holderTable.name).condition({
          field: 'id',
          operator: '=',
          value: h.id,
        });
        const deleted = await inFreshContext(() => systemDb.delete(holderTable, delQb));
        expect(deleted).toBe(1);

        expect(await systemDb.query(memberTable, { id: m.id })).toHaveLength(0);
      });
    });
  };
};
