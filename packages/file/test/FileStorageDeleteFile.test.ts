import { QueryBuilderFactory, Reference, Table, TableWatcher, getDbAsSystem } from '@proteinjs/db';
import { getScopedDb, getScopedDbAsSystem, ScopedRecord } from '@proteinjs/user';
import { File, FileTable } from '../src/tables/FileTable';
import { tables } from '../src/tables/tables';
import { FileStorage } from '../src/FileStorage';
import { FileStorageDriver } from '../src/FileStorageDriver';
import { FileStorageError } from '../src/FileStorageError';
import { DbFileStorageDriver } from '../src/DbFileStorageDriver';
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

  async createFile(file: File, fileData: string): Promise<void> {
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
      // The message names no file, so a file id on a log line is one the library put there.
      throw new FileStorageError('unavailable', 'deleteFile failed');
    }
    this.store.delete(fileId);
  }
}

/** A second watcher of the file table that refuses a delete while it is armed, as an application's own guard would. */
class RefusingFileWatcher implements TableWatcher<File> {
  armed = false;

  name(): string {
    return this.constructor.name;
  }

  table(): Table<File> {
    return new FileTable();
  }

  async beforeDelete(): Promise<void> {
    if (this.armed) {
      throw new Error('This file is kept');
    }
  }
}

const testEnv = new FileTestEnvironment();
const refusingWatcher = new RefusingFileWatcher();

beforeAll(async () => {
  await testEnv.beforeAll();
  // Listed after the library's own watcher, so its refusal comes after anything that watcher does before a delete.
  testEnv.addTableWatcher(refusingWatcher);
  const user = await testEnv.createUser({ name: 'File owner', email: 'file-owner@test.local' });
  testEnv.actAs(user);
});

afterAll(async () => {
  await testEnv.afterAll();
});

describe('FileStorage.deleteFile', () => {
  const driver = new TestMemoryFileStorageDriver();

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

  it('deletes the preview file bytes through the reference cascade', async () => {
    const fileStorage = new FileStorage();
    const preview = await fileStorage.createFile({ name: 'c.gif.preview', type: 'image/png', size: 4 } as File, 'PREV');
    const file = await fileStorage.createFile(
      {
        name: 'c.gif',
        type: 'image/gif',
        size: 4,
        preview: new Reference<File>(tables.File.name, preview.id),
      } as Omit<File, keyof ScopedRecord>,
      'MAIN'
    );

    await fileStorage.deleteFile(file.id);

    expect(await getDbAsSystem().get(tables.File, { id: file.id })).toBeUndefined();
    expect(await getDbAsSystem().get(tables.File, { id: preview.id })).toBeUndefined();
    expect(driver.store.has(file.id)).toBe(false);
    expect(driver.store.has(preview.id)).toBe(false);
  });

  it('keeps the stored bytes when another watcher refuses the delete', async () => {
    const fileStorage = new FileStorage();
    const file = await fileStorage.createFile({ name: 'f.txt', type: 'text/plain', size: 4 } as File, 'kept');

    refusingWatcher.armed = true;
    try {
      await expect(fileStorage.deleteFile(file.id)).rejects.toThrow('This file is kept');
    } finally {
      refusingWatcher.armed = false;
    }

    expect(await getDbAsSystem().get(tables.File, { id: file.id })).toBeDefined();
    expect(driver.store.has(file.id)).toBe(true);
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

  it('deletes the stored bytes of a file deleted in a transaction when it commits, and not before', async () => {
    const fileStorage = new FileStorage();
    const file = await fileStorage.createFile({ name: 'h.txt', type: 'text/plain', size: 4 } as File, 'gone');

    let storedBeforeTheCommit: boolean | undefined;
    await getScopedDb().runTransaction(async () => {
      await fileStorage.deleteFile(file.id);
      storedBeforeTheCommit = driver.store.has(file.id);
    });

    expect(storedBeforeTheCommit).toBe(true);
    expect(await getDbAsSystem().get(tables.File, { id: file.id })).toBeUndefined();
    expect(driver.store.has(file.id)).toBe(false);
  });

  it('tries a byte delete that failed again', async () => {
    const fileStorage = new FileStorage();
    const file = await fileStorage.createFile({ name: 'i.txt', type: 'text/plain', size: 4 } as File, 'gone');

    // The store fails the first delete it is asked for and answers the next.
    let asks = 0;
    driver.failDelete = () => {
      asks += 1;
      return asks === 1;
    };
    try {
      await fileStorage.deleteFile(file.id);
    } finally {
      driver.failDelete = undefined;
    }

    expect(await getDbAsSystem().get(tables.File, { id: file.id })).toBeUndefined();
    expect(driver.store.has(file.id)).toBe(false);
  });

  it('logs a byte delete that keeps failing once, by file id, and neither fails the delete nor skips its other files', async () => {
    const fileStorage = new FileStorage();
    const one = await fileStorage.createFile({ name: 'j.txt', type: 'text/plain', size: 4 } as File, 'left');
    const other = await fileStorage.createFile({ name: 'k.txt', type: 'text/plain', size: 4 } as File, 'gone');
    const bothFiles = new QueryBuilderFactory()
      .getQueryBuilder(tables.File)
      .condition({ field: 'id', operator: 'IN', value: [one.id, other.id] });

    // The first file the store is asked to delete keeps failing; the file after it does not.
    let stuckFileId = '';
    driver.failDelete = (fileId) => {
      stuckFileId = stuckFileId || fileId;
      return fileId === stuckFileId;
    };
    const errorLines = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    let errorLinesNamingTheStuckFile = 0;
    try {
      await expect(getScopedDb().delete(tables.File, bothFiles)).resolves.toBe(2);
      errorLinesNamingTheStuckFile = errorLines.mock.calls.filter((line) =>
        line.join(' ').includes(stuckFileId)
      ).length;
    } finally {
      errorLines.mockRestore();
      driver.failDelete = undefined;
    }

    expect(await getDbAsSystem().query(tables.File, bothFiles)).toHaveLength(0);
    expect(driver.store.has(stuckFileId)).toBe(true);
    expect(driver.store.has(stuckFileId === one.id ? other.id : one.id)).toBe(false);
    expect(errorLinesNamingTheStuckFile).toBe(1);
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
