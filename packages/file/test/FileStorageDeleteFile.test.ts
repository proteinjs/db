import { QueryBuilder, QueryBuilderFactory, Reference, Table, TableWatcher, getDb, getDbAsSystem } from '@proteinjs/db';
import { SourceRepository } from '@proteinjs/reflection';
import { getScopedDb, getScopedDbAsSystem, getScopedTables, ScopedRecord, User } from '@proteinjs/user';
import moment from 'moment';
import { File, FileTable } from '../src/tables/FileTable';
import { tables } from '../src/tables/tables';
import { FileStorage } from '../src/FileStorage';
import { FileStorageDriver } from '../src/FileStorageDriver';
import { FileStorageError } from '../src/FileStorageError';
import { DbFileStorageDriver } from '../src/DbFileStorageDriver';
import { OwedByteDeletes } from '../src/OwedByteDeletes';
import { OwedByteDeleteSweep } from '../src/OwedByteDeleteSweep';
import { FileTestEnvironment } from './FileTestEnvironment';

/**
 * In-memory byte store shaped like the GoogleCloudStorageDriver: bytes keyed by file id and kept
 * outside the database (a rollback does not bring them back), reads of a missing object fail
 * loudly (GCS 404 semantics).
 */
class TestMemoryFileStorageDriver implements FileStorageDriver {
  readonly store = new Map<string, string>();
  /** Decides whether a `deleteFile` call fails, as a store that cannot be reached would. Unset, none does. */
  failDelete?: (fileId: string) => boolean;
  /** What a case has happen while the store is storing a file's bytes, before they land. Unset, nothing. */
  beforeTheBytesLand?: (file: File) => Promise<void>;

  async createFile(file: File, fileData: string): Promise<void> {
    await this.beforeTheBytesLand?.(file);
    this.store.set(file.id, fileData);
  }

  async getFileData(fileId: string): Promise<string> {
    const data = this.store.get(fileId);
    if (data === undefined) {
      throw new Error(`No such object: ${fileId}`);
    }
    return data;
  }

  async updateFileData(fileId: string, data: string): Promise<void> {
    this.store.set(fileId, data);
  }

  async updateFile(_file: File): Promise<void> {}

  async deleteFile(fileId: string): Promise<void> {
    if (this.failDelete?.(fileId)) {
      throw new FileStorageError('unavailable', 'deleteFile failed');
    }
    this.store.delete(fileId);
  }
}

/**
 * A second watcher of the file table, listed after the library's own as an application's own guard
 * is. What a case sets as `beforeTheStatement` runs before a delete's own statement, after the
 * library's watcher has spoken.
 */
class StandInFileWatcher implements TableWatcher<File> {
  beforeTheStatement?: (recordsToDelete: File[], deleteQb: QueryBuilder<File>) => Promise<void>;

  name(): string {
    return this.constructor.name;
  }

  table(): Table<File> {
    return new FileTable();
  }

  async beforeDelete<T extends File>(
    recordsToDelete: T[],
    _initialQb: QueryBuilder<T>,
    deleteQb: QueryBuilder<T>
  ): Promise<void> {
    await this.beforeTheStatement?.(recordsToDelete, deleteQb as unknown as QueryBuilder<File>);
  }
}

/** What a case reaches of the library's watcher beyond its hooks, through a typed cast on the suite's instance. */
type FileStorageTableWatcherInternals = { derivedFilesPerDelete: number };
/**
 * What a case reaches of the storing of a copy's owed bytes, through a typed cast: the start a write
 * makes once it is durable, the storing those starts wait behind, and one round of the clock.
 */
type FileStorageInternals = { startStoring(copyIds: string[]): void };
type FileStorageStatics = { firstStorings: Promise<void> };
type OwedByteDeleteSweepInternals = { round(): Promise<void> };
type SourceRepositoryInternals = { objectCache: Record<string, unknown[]> };

/** What is left of a file: whether its row stands and whether its bytes are stored. */
type LeftOfAFile = { row: boolean; bytes: boolean };

const testEnv = new FileTestEnvironment();
const standInWatcher = new StandInFileWatcher();
let owner: User;

/** Runs `act` as `user`, then acts as the suite's file owner again. */
const actingAs = async <T>(user: User, act: () => Promise<T>): Promise<T> => {
  testEnv.actAs(user);
  try {
    return await act();
  } finally {
    testEnv.actAs(owner);
  }
};

beforeAll(async () => {
  await testEnv.beforeAll();
  // Listed after the library's own watcher, so what it does comes after anything that watcher does before a delete.
  testEnv.addTableWatcher(standInWatcher);
  owner = await testEnv.createUser({ name: 'File owner', email: 'file-owner@test.local' });
  testEnv.actAs(owner);
});

afterAll(async () => {
  await testEnv.afterAll();
});

describe('FileStorage.deleteFile', () => {
  const driver = new TestMemoryFileStorageDriver();

  /** The byte deletes that are written down as still owed for a file. */
  const owedFor = (fileId: string) => getDbAsSystem().query(tables.OwedByteDelete, { file: fileId });

  /**
   * One round of the sweep, run as a timer runs it, with no user in context, `periods` sweep
   * periods from now: one period is when a row written just now is first due.
   */
  const sweepAfter = (periods: number) =>
    testEnv.asNobody(() =>
      new OwedByteDeletes().sweep(moment().add(periods * OwedByteDeletes.SWEEP_PERIOD_MINUTES, 'minutes'))
    );

  /**
   * Runs `act` with the step that follows a durable delete left out, the delete of the rows'
   * derived files and of their stored bytes both, as a process that stops between a row's delete
   * and that step.
   */
  const stoppedBeforeTheDurableStep = async (act: () => Promise<unknown>) => {
    const durableStep = jest.spyOn(testEnv.fileStorageTableWatcher, 'afterDeleteDurable').mockResolvedValue(undefined);
    try {
      await act();
    } finally {
      durableStep.mockRestore();
    }
  };

  /** `file` as the row of another file names it in a column for a derived file. */
  const naming = (file: File) => new Reference<File>(tables.File.name, file.id);

  /** Stores a file of the acting user's whose row names the derived files given. */
  const storedFile = (name: string, derivedFiles: Partial<Pick<File, 'preview' | 'stage' | 'copyForOthers'>> = {}) =>
    new FileStorage().createFile(
      { name, type: 'image/png', size: name.length, ...derivedFiles } as Omit<File, keyof ScopedRecord>,
      name
    );

  /** Stores a file that names a preview, a stage variant and a copy for others, each a stored file of its own. */
  const storedFileWithDerivedFiles = async (name: string) => {
    const derivedFiles = [
      await storedFile(`${name}.preview`),
      await storedFile(`${name}.stage`),
      await storedFile(`${name}.copy`),
    ];
    const [preview, stage, copyForOthers] = derivedFiles.map(naming);
    return { file: await storedFile(name, { preview, stage, copyForOthers }), derivedFiles };
  };

  const WHOLE: LeftOfAFile = { row: true, bytes: true };
  const GONE: LeftOfAFile = { row: false, bytes: false };
  const leftOf = async (file: File): Promise<LeftOfAFile> => ({
    row: !!(await getDbAsSystem().get(tables.File, { id: file.id })),
    bytes: driver.store.has(file.id),
  });
  /** What is left of each of these files, read one after another. */
  const leftOfEach = async (files: File[]): Promise<LeftOfAFile[]> => {
    const left: LeftOfAFile[] = [];
    for (const file of files) {
      left.push(await leftOf(file));
    }
    return left;
  };

  /**
   * Runs `act` with the library's watcher deleting derived files one to a piece, so that two
   * derived files of one delete are two pieces.
   */
  const inPiecesOfOne = async (act: () => Promise<unknown>) => {
    const watcher = testEnv.fileStorageTableWatcher as unknown as FileStorageTableWatcherInternals;
    const piece = watcher.derivedFilesPerDelete;
    watcher.derivedFilesPerDelete = 1;
    try {
      await act();
    } finally {
      watcher.derivedFilesPerDelete = piece;
    }
  };

  beforeAll(() => {
    testEnv.setDriver(driver);
  });

  it('deletes the stored bytes along with the file row', async () => {
    const fileStorage = new FileStorage();
    const file = await fileStorage.createFile({ name: 'a.txt', type: 'text/plain', size: 5 } as File, 'hello');
    expect(driver.store.has(file.id)).toBe(true);

    await fileStorage.deleteFile(file.id);

    expect(await getDbAsSystem().get(tables.File, { id: file.id })).toBeUndefined();
    expect(driver.store.has(file.id)).toBe(false);
  });

  it('deletes the stored bytes when file rows are deleted directly through Db.delete (system sweep path)', async () => {
    const fileStorage = new FileStorage();
    const file = await fileStorage.createFile({ name: 'b.txt', type: 'text/plain', size: 5 } as File, 'swept');
    expect(driver.store.has(file.id)).toBe(true);

    await getScopedDbAsSystem<File>().delete(tables.File, { id: file.id });

    expect(await getDbAsSystem().get(tables.File, { id: file.id })).toBeUndefined();
    expect(driver.store.has(file.id)).toBe(false);
  });

  it('deletes the derived files a file names, and a derived file of one of them, when they are more than one piece', async () => {
    // Two derived files of the file, a preview and a stage variant, and one of the preview's own: its copy for others.
    const copyOfThePreview = await storedFile('c.gif.preview.copy');
    const preview = await storedFile('c.gif.preview', { copyForOthers: naming(copyOfThePreview) });
    const stage = await storedFile('c.gif.stage');
    const file = await storedFile('c.gif', { preview: naming(preview), stage: naming(stage) });

    await inPiecesOfOne(() => new FileStorage().deleteFile(file.id));

    expect(await leftOf(file)).toEqual(GONE);
    expect(await leftOf(preview)).toEqual(GONE);
    expect(await leftOf(stage)).toEqual(GONE);
    expect(await leftOf(copyOfThePreview)).toEqual(GONE);
  });

  it('keeps the stored bytes and the derived files of a file whose delete another watcher refuses', async () => {
    const { file, derivedFiles } = await storedFileWithDerivedFiles('f.jpg');

    // Refused by the file's own id, as a watcher that holds the file and none of its derived files.
    standInWatcher.beforeTheStatement = async (recordsToDelete) => {
      if (recordsToDelete.some((row) => row.id === file.id)) {
        throw new Error('This file is kept');
      }
    };
    try {
      await expect(new FileStorage().deleteFile(file.id)).rejects.toThrow('This file is kept');
    } finally {
      standInWatcher.beforeTheStatement = undefined;
    }

    expect(await leftOf(file)).toEqual(WHOLE);
    expect(await leftOfEach(derivedFiles)).toEqual([WHOLE, WHOLE, WHOLE]);
  });

  it('keeps the stored bytes when the transaction the delete ran in fails', async () => {
    const fileStorage = new FileStorage();
    const file = await fileStorage.createFile({ name: 'g.txt', type: 'text/plain', size: 4 } as File, 'kept');

    await expect(
      getScopedDb().runTransaction(async () => {
        await fileStorage.deleteFile(file.id);
        throw new Error('A later write of the transaction failed');
      })
    ).rejects.toThrow('A later write of the transaction failed');

    expect(await getDbAsSystem().get(tables.File, { id: file.id })).toBeDefined();
    expect(driver.store.has(file.id)).toBe(true);
  });

  it('deletes the stored bytes and the derived files of a file deleted in a transaction when it commits, and not before', async () => {
    const { file, derivedFiles } = await storedFileWithDerivedFiles('h.jpg');

    let storedBeforeTheCommit: boolean | undefined;
    let derivedFilesBeforeTheCommit: LeftOfAFile[] = [];
    await getScopedDb().runTransaction(async () => {
      await new FileStorage().deleteFile(file.id);
      storedBeforeTheCommit = driver.store.has(file.id);
      derivedFilesBeforeTheCommit = await leftOfEach(derivedFiles);
    });

    expect(storedBeforeTheCommit).toBe(true);
    expect(derivedFilesBeforeTheCommit).toEqual([WHOLE, WHOLE, WHOLE]);
    expect(await leftOf(file)).toEqual(GONE);
    expect(await leftOfEach(derivedFiles)).toEqual([GONE, GONE, GONE]);
  });

  it('leaves a byte delete that failed to the sweep, which finishes it', async () => {
    const fileStorage = new FileStorage();
    const file = await fileStorage.createFile({ name: 'i.txt', type: 'text/plain', size: 4 } as File, 'gone');

    // The store fails the first delete it is asked for and answers the next.
    let asks = 0;
    driver.failDelete = () => {
      asks += 1;
      return asks === 1;
    };
    let storedAfterTheDelete: boolean | undefined;
    try {
      await fileStorage.deleteFile(file.id);
      storedAfterTheDelete = driver.store.has(file.id);
      await sweepAfter(1);
    } finally {
      driver.failDelete = undefined;
    }

    expect(await getDbAsSystem().get(tables.File, { id: file.id })).toBeUndefined();
    expect(storedAfterTheDelete).toBe(true);
    expect(driver.store.has(file.id)).toBe(false);
    expect(await owedFor(file.id)).toHaveLength(0);
  });

  it('keeps a file the store refuses owed, and neither fails the delete nor skips its other files', async () => {
    const fileStorage = new FileStorage();
    const one = await fileStorage.createFile({ name: 'j.txt', type: 'text/plain', size: 4 } as File, 'left');
    const other = await fileStorage.createFile({ name: 'k.txt', type: 'text/plain', size: 4 } as File, 'gone');
    const bothFiles = new QueryBuilderFactory()
      .getQueryBuilder(tables.File)
      .condition({ field: 'id', operator: 'IN', value: [one.id, other.id] });

    // The first file the store is asked to delete is refused; the file after it is not.
    let refusedFileId = '';
    driver.failDelete = (fileId) => {
      refusedFileId = refusedFileId || fileId;
      return fileId === refusedFileId;
    };
    try {
      await expect(getScopedDb().delete(tables.File, bothFiles)).resolves.toBe(2);
    } finally {
      driver.failDelete = undefined;
    }
    const otherFileId = refusedFileId === one.id ? other.id : one.id;

    expect(await getDbAsSystem().query(tables.File, bothFiles)).toHaveLength(0);
    expect(driver.store.has(refusedFileId)).toBe(true);
    expect(await owedFor(refusedFileId)).toHaveLength(1);
    expect(driver.store.has(otherFileId)).toBe(false);
    expect(await owedFor(otherFileId)).toHaveLength(0);
  });

  it('deletes a file whose preview cannot be deleted, with its bytes and its other derived file, and logs the preview once, by id and without the words of the refusal', async () => {
    const preview = await storedFile('o.jpg.preview');
    const stage = await storedFile('o.jpg.stage');
    const file = await storedFile('o.jpg', { preview: naming(preview), stage: naming(stage) });

    // Refused by the preview's id, as a watcher that holds the preview and not the file that names it.
    standInWatcher.beforeTheStatement = async (recordsToDelete) => {
      if (recordsToDelete.some((row) => row.id === preview.id)) {
        throw new Error('This preview is kept');
      }
    };
    const errorLines = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    let errorLinesNamingThePreview = 0;
    let errorLinesWithTheWordsOfTheRefusal = 0;
    try {
      // One derived file to a piece: the preview's piece is refused, and the stage variant's piece comes after it.
      await inPiecesOfOne(() => expect(new FileStorage().deleteFile(file.id)).resolves.toBeUndefined());
      const lines = errorLines.mock.calls.map((line) => line.join(' '));
      errorLinesNamingThePreview = lines.filter((line) => line.includes(preview.id)).length;
      errorLinesWithTheWordsOfTheRefusal = lines.filter((line) => line.includes('This preview is kept')).length;
    } finally {
      errorLines.mockRestore();
      standInWatcher.beforeTheStatement = undefined;
    }

    expect(await leftOf(file)).toEqual(GONE);
    expect(await leftOf(preview)).toEqual(WHOLE);
    expect(await leftOf(stage)).toEqual(GONE);
    expect(errorLinesNamingThePreview).toBe(1);
    expect(errorLinesWithTheWordsOfTheRefusal).toBe(0);
  });

  it("deletes a derived file with the reach of the delete that removed its file: a user's own delete leaves another user's file, and a delete made as the system needs no user", async () => {
    // A user's own delete: the file names, as its preview, a file that is another user's.
    const anotherUser = await testEnv.createUser({ name: 'Another user', email: 'another-user@test.local' });
    const theirs = await actingAs(anotherUser, () => storedFile('p.jpg'));
    const mine = await storedFile('q.jpg', { preview: naming(theirs) });

    await new FileStorage().deleteFile(mine.id);

    expect(await leftOf(mine)).toEqual(GONE);
    expect(await leftOf(theirs)).toEqual(WHOLE);

    // A delete made as the system, with no user in context: the file's preview goes with it.
    const preview = await storedFile('r.jpg.preview');
    const file = await storedFile('r.jpg', { preview: naming(preview) });

    await testEnv.asNobody(() => getDbAsSystem().delete(tables.File, { id: file.id }));

    expect(await leftOf(file)).toEqual(GONE);
    expect(await leftOf(preview)).toEqual(GONE);
  });

  it('keeps the stored bytes of a file another watcher keeps out of a delete, when the sweep reads what that delete owed', async () => {
    const fileStorage = new FileStorage();
    const file = await fileStorage.createFile({ name: 'l.txt', type: 'text/plain', size: 4 } as File, 'kept');

    // The row is taken out of the delete the way a watcher keeps one: out of its statement and out of its list.
    standInWatcher.beforeTheStatement = async (recordsToDelete, deleteQb) => {
      deleteQb.condition({ field: 'id', operator: 'NOT IN', value: recordsToDelete.map((row) => row.id) });
      recordsToDelete.splice(0, recordsToDelete.length);
    };
    try {
      await fileStorage.deleteFile(file.id);
    } finally {
      standInWatcher.beforeTheStatement = undefined;
    }
    const owedBeforeTheSweep = await owedFor(file.id);
    await sweepAfter(1);

    expect(owedBeforeTheSweep).toHaveLength(1);
    expect(await getDbAsSystem().get(tables.File, { id: file.id })).toBeDefined();
    expect(driver.store.has(file.id)).toBe(true);
  });

  it('finishes a byte delete whose row the sweep met still standing, once the row is gone', async () => {
    const fileStorage = new FileStorage();
    const file = await fileStorage.createFile({ name: 'm.txt', type: 'text/plain', size: 4 } as File, 'gone');

    // A round of the sweep falls between the delete's owed row and its own statement, one period after the row was written.
    standInWatcher.beforeTheStatement = async () => {
      await sweepAfter(1);
    };
    try {
      await stoppedBeforeTheDurableStep(() => fileStorage.deleteFile(file.id));
    } finally {
      standInWatcher.beforeTheStatement = undefined;
    }
    const rowAfterTheDelete = await getDbAsSystem().get(tables.File, { id: file.id });
    const storedAfterTheDelete = driver.store.has(file.id);
    await sweepAfter(2);

    expect(rowAfterTheDelete).toBeUndefined();
    expect(storedAfterTheDelete).toBe(true);
    expect(driver.store.has(file.id)).toBe(false);
  });

  it("finishes an owed byte delete after every row in the scope of the file's user is deleted", async () => {
    const user = await testEnv.createUser({ name: 'Leaving user', email: 'leaving-user@test.local' });
    const file = await actingAs(user, async () => {
      const fileStorage = new FileStorage();
      const theirs = await fileStorage.createFile({ name: 'n.txt', type: 'text/plain', size: 4 } as File, 'gone');
      await stoppedBeforeTheDurableStep(() => fileStorage.deleteFile(theirs.id));
      return theirs;
    });

    // Every row of every scoped table that is in the user's scope, deleted as the system: what deleting an account does.
    for (const table of getScopedTables()) {
      await getDbAsSystem().delete(table, { scope: user.id });
    }
    const owedAfterTheUser = await owedFor(file.id);
    await sweepAfter(1);

    expect(owedAfterTheUser).toHaveLength(1);
    expect(driver.store.has(file.id)).toBe(false);
  });

  it('gives a signed-in user nothing of the owed byte deletes, with the admin role or without it', async () => {
    const admin = await testEnv.createUser({ name: 'Admin', email: 'file-admin@test.local', roles: ['admin'] });
    const owed = { file: 'a-file-id', nextAsk: moment() };
    const ofThatFile = { file: owed.file };
    const later = { nextAsk: moment() };
    /** The name of what `act` throws, or nothing when it does not throw. */
    const refusedBy = (act: () => unknown): string | undefined => {
      try {
        act();
      } catch (error) {
        return (error as Error).name;
      }
      return undefined;
    };

    for (const user of [owner, admin]) {
      await actingAs(user, async () => {
        // Through the library's Db, as the user.
        const db = getDb();
        await expect(db.query(tables.OwedByteDelete, ofThatFile)).rejects.toMatchObject({ name: 'TableAuthError' });
        await expect(db.insert(tables.OwedByteDelete, owed)).rejects.toMatchObject({ name: 'TableAuthError' });
        await expect(db.update(tables.OwedByteDelete, later, ofThatFile)).rejects.toMatchObject({
          name: 'TableAuthError',
        });
        await expect(db.delete(tables.OwedByteDelete, ofThatFile)).rejects.toMatchObject({ name: 'TableAuthError' });

        // Through its record service: what decides whether a call that names the table is answered at all.
        const answers = db.serviceMetadata!.auth!.canAccess!;
        expect(refusedBy(() => answers('query', [tables.OwedByteDelete, ofThatFile]))).toBe('ServiceError');
        expect(refusedBy(() => answers('insert', [tables.OwedByteDelete, owed]))).toBe('ServiceError');
        expect(refusedBy(() => answers('update', [tables.OwedByteDelete, later, ofThatFile]))).toBe('ServiceError');
        expect(refusedBy(() => answers('delete', [tables.OwedByteDelete, ofThatFile]))).toBe('ServiceError');
      });
    }

    // The same four, made as the system, go through.
    const system = getDbAsSystem();
    const row = await system.insert(tables.OwedByteDelete, owed);
    expect(await system.query(tables.OwedByteDelete, { id: row.id })).toHaveLength(1);
    expect(await system.update(tables.OwedByteDelete, later, { id: row.id })).toBe(1);
    expect(await system.delete(tables.OwedByteDelete, { id: row.id })).toBe(1);
  });

  describe('a copy of another user’s file, whose bytes are stored after the write that made it', () => {
    let copier: User;
    /** The copies of each write whose storing a case held back, in the order the writes became durable. */
    let held: string[][] = [];
    let startOfStoring: jest.SpyInstance | undefined;
    const startStoring = (FileStorage.prototype as unknown as FileStorageInternals).startStoring;
    const resolvers = () =>
      (SourceRepository.get() as unknown as SourceRepositoryInternals).objectCache[
        '@proteinjs/db-file/FileReachabilityResolver'
      ];

    /** Holds back the storing every write starts once it is durable: the copies made from here on stay owed their bytes. */
    const holdTheStoring = () => {
      held = [];
      startOfStoring = jest
        .spyOn(FileStorage.prototype as unknown as FileStorageInternals, 'startStoring')
        .mockImplementation((copyIds: string[]) => {
          held.push(copyIds);
        });
    };
    /** Every storing the writes of this process have started has ended. */
    const theStoringEnds = () => (FileStorage as unknown as FileStorageStatics).firstStorings;
    /** Starts the storing that was held back, as the writes would have, and waits for its end. */
    const storeWhatWasHeld = async () => {
      for (const copyIds of held.splice(0)) {
        startStoring.call(new FileStorage(), copyIds);
      }
      await theStoringEnds();
    };
    /** A file of the owner's, its bytes as the driver contract carries them (base64), so a copy of them reads back the same. */
    const aFileToCopy = (name: string) =>
      new FileStorage().createFile(
        { name, type: 'image/png', size: 24 } as Omit<File, keyof ScopedRecord>,
        Buffer.from(`the bytes of ${name}`).toString('base64')
      );
    /** A file of the owner's and the copier's own copy of it, its bytes still owed. */
    const anOwedCopy = async (name: string): Promise<{ file: File; copy: File }> => {
      const file = await aFileToCopy(name);
      holdTheStoring();
      const copyId = (await actingAs(copier, () => new FileStorage().copyForCaller([file.id]))).get(file.id)!;
      return { file, copy: (await getDbAsSystem().get(tables.File, { id: copyId }))! };
    };

    beforeAll(async () => {
      copier = await testEnv.createUser({ name: 'A user who copies', email: 'copier@test.local' });
      // Every user can read every file through a row: the suite is about what a copy leaves, not about who may make one.
      resolvers().push({ canReadViaReference: async () => true });
    });

    afterAll(() => {
      resolvers().pop();
    });

    afterEach(async () => {
      startOfStoring?.mockRestore();
      startOfStoring = undefined;
      driver.beforeTheBytesLand = undefined;
      await theStoringEnds();
    });

    it('a copy its user deletes while its bytes are being stored leaves no bytes behind', async () => {
      const { copy } = await anOwedCopy('s.png');
      // The copy's row is deleted after the store was asked for its bytes and before they land.
      driver.beforeTheBytesLand = async (file) => {
        if (file.id === copy.id) {
          await actingAs(copier, () => new FileStorage().deleteFile(copy.id));
        }
      };

      await storeWhatWasHeld();
      const afterTheStoring = await leftOf(copy);
      const owedAfterTheStoring = await owedFor(copy.id);
      await sweepAfter(1);

      // The bytes landed under an id with no row, and were written down as owed a delete, which the sweep finished.
      expect(afterTheStoring).toEqual({ row: false, bytes: true });
      expect(owedAfterTheStoring).toHaveLength(1);
      expect(await leftOf(copy)).toEqual(GONE);
      expect(await owedFor(copy.id)).toHaveLength(0);
    });

    it('a copy made in a transaction that rolls back leaves no row and no bytes', async () => {
      const file = await aFileToCopy('t.png');
      const rowsOfTheCopier = () => getDbAsSystem().query(tables.File, { scope: copier.id });
      const rowsBefore = (await rowsOfTheCopier()).length;
      const storedBefore = driver.store.size;

      let copyId = '';
      await expect(
        actingAs(copier, () =>
          getScopedDb().runTransaction(async () => {
            copyId = (await new FileStorage().copyForCaller([file.id])).get(file.id)!;
            // Whatever the copy started before its transaction ended has ended too.
            await theStoringEnds();
            throw new Error('A later write of the transaction failed');
          })
        )
      ).rejects.toThrow('A later write of the transaction failed');
      await theStoringEnds();

      expect(copyId).toBeTruthy();
      expect(await getDbAsSystem().get(tables.File, { id: copyId })).toBeUndefined();
      expect((await rowsOfTheCopier()).length).toEqual(rowsBefore);
      expect(driver.store.size).toEqual(storedBefore);
    });

    it('the clock’s round stores the bytes of a copy whose own write never stored them', async () => {
      const { file, copy } = await anOwedCopy('u.png');
      // The process that made the copy stopped before it stored the bytes, and a period has passed since.
      await getDbAsSystem().update(tables.File, { id: copy.id, bytesNextTry: moment().subtract(1, 'minute') });

      await testEnv.asNobody(() => (new OwedByteDeleteSweep() as unknown as OwedByteDeleteSweepInternals).round());

      expect(await leftOf(copy)).toEqual(WHOLE);
      expect(driver.store.get(copy.id)).toEqual(driver.store.get(file.id));
      expect((await getDbAsSystem().get(tables.File, { id: copy.id }))!.bytesNextTry ?? null).toBeNull();
    });
  });
});

describe('FileStorage.deleteFile with DbFileStorageDriver', () => {
  beforeAll(() => {
    // 4-byte chunks so a small payload exercises multi-chunk cleanup.
    testEnv.setDriver(new DbFileStorageDriver(4));
  });

  it('deletes all file_data chunk rows along with the file row', async () => {
    const fileStorage = new FileStorage();
    const file = await fileStorage.createFile({ name: 'd.txt', type: 'text/plain', size: 11 } as File, 'hello world');
    const chunksBefore = await getDbAsSystem().query(tables.FileData, { file: file.id });
    expect(chunksBefore.length).toBeGreaterThan(1);

    await fileStorage.deleteFile(file.id);

    expect(await getDbAsSystem().get(tables.File, { id: file.id })).toBeUndefined();
    expect(await getDbAsSystem().query(tables.FileData, { file: file.id })).toHaveLength(0);
  });

  it('deleteFile is idempotent: deleting bytes that are already gone succeeds', async () => {
    const fileStorage = new FileStorage();
    const file = await fileStorage.createFile({ name: 'e.txt', type: 'text/plain', size: 5 } as File, 'again');

    await fileStorage.deleteFile(file.id);
    await expect(FileStorage.getDriver().deleteFile(file.id)).resolves.toBeUndefined();
  });
});
