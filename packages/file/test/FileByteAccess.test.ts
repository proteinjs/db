import { getDbAsSystem } from '@proteinjs/db';
import { SourceRepository } from '@proteinjs/reflection';
import { User, getScopedDb } from '@proteinjs/user';
import { ServiceRefusal } from '@proteinjs/service';
import moment from 'moment';
import { File } from '../src/tables/FileTable';
import { tables } from '../src/tables/tables';
import { FileStorage } from '../src/FileStorage';
import { DbFileStorageDriver } from '../src/DbFileStorageDriver';
import { FileTestEnvironment } from './FileTestEnvironment';

/** Every byte value once — a payload that corrupts under any text/base64 mix-up. */
const rawBytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
const rawBase64 = rawBytes.toString('base64');
/** A same-length replacement payload, byte-distinct at every position — the poisoning attempt. */
const poisonBytes = Buffer.from(Array.from({ length: 256 }, (_, i) => 255 - i));
const poisonBase64 = poisonBytes.toString('base64');

/**
 * The byte-access gates on the browser-facing service (FileStorageService is `allUsers`, so
 * these methods are every logged-in user's to call with any file id they can guess or leak):
 *
 * - **Reads** (`getFileData`): gated on the {@link FileStorage.getFile} row read — the same
 *   two-legged access decision every serving path derives from (the caller's SCOPED read, else
 *   the FileReachabilityResolver shared-content leg). Bytes are exactly as reachable as the row
 *   that names them. Ungated, a foreign file id read another user's bytes outright (the driver
 *   byte ops are deliberately unscoped — the access wall lives at this service boundary).
 * - **Writes** (`updateFileData`): gated on the caller's SCOPED row read — owner scope is the
 *   write grant on ScopedRecords. Stricter than reads: the resolver leg widens READS only, so a
 *   share recipient who can read bytes still cannot write them. Ungated, a foreign file id let
 *   any caller poison another user's bytes (with the DbFileStorageDriver: caller-scoped chunk
 *   inserts landing beside the owner's — this suite runs that real driver so the intact-bytes
 *   assertions prove no chunk ever landed).
 *
 * The resolver is stubbed at the seam (content packages sit above db-file); denial is the named
 * `File not found` — existence is not leaked to unauthorized callers.
 */

const testEnv = new FileTestEnvironment();
type SourceRepositoryInternals = { objectCache: Record<string, unknown[]> };
const objectCache = () => (SourceRepository.get() as unknown as SourceRepositoryInternals).objectCache;
/** The start of the storing of a copy's bytes, which a write makes once it is durable: held back through a typed cast. */
type FileStorageInternals = { startStoring(copyIds: string[]): void };

let owner: User;
let recipient: User;
let stranger: User;
/** File ids the stub resolver reports as reachable for the current user. */
const reachableFileIds = new Set<string>();
/** How many times the seam was consulted — the owner's scoped leg must never pay for it. */
let resolverConsultations = 0;

beforeAll(async () => {
  await testEnv.beforeAll();
  // The seam getFile consults on a scoped-read miss, stubbed (the real thought-media resolver
  // lives above this package).
  objectCache()['@proteinjs/db-file/FileReachabilityResolver'] = [
    {
      canReadViaReference: async (fileId: string) => {
        resolverConsultations++;
        return reachableFileIds.has(fileId);
      },
    },
  ];
  // The real chunked driver: write-gate bites are proven at the chunk-row level, not a mock.
  testEnv.setDriver(new DbFileStorageDriver());
  owner = await testEnv.createUser({ name: 'File owner', email: 'byte-owner@test.local' });
  recipient = await testEnv.createUser({ name: 'Share recipient', email: 'byte-recipient@test.local' });
  stranger = await testEnv.createUser({ name: 'Stranger', email: 'byte-stranger@test.local' });
  testEnv.actAs(owner);
});

afterAll(async () => {
  delete objectCache()['@proteinjs/db-file/FileReachabilityResolver'];
  await testEnv.afterAll();
});

beforeEach(() => {
  reachableFileIds.clear();
  resolverConsultations = 0;
  testEnv.actAs(owner);
});

const createOwnerFile = async (name: string): Promise<File> =>
  await new FileStorage().createFile(
    { name, type: 'application/octet-stream', size: rawBytes.length } as File,
    rawBase64
  );

describe('byte reads gate on the file-row read (the getFile decision)', () => {
  it('the owner reads their bytes through the scoped leg alone — resolvers are never consulted', async () => {
    const file = await createOwnerFile('own-bytes.bin');

    const fileDataBase64 = await new FileStorage().getFileData(file.id);

    expect(fileDataBase64).toEqual(rawBase64);
    expect(resolverConsultations).toEqual(0);
  });

  it("THE VULN (read): a stranger holding only the file id is DENIED another user's bytes", async () => {
    const file = await createOwnerFile('private-bytes.bin');

    testEnv.actAs(stranger);
    const denial = await new FileStorage().getFileData(file.id).then(
      () => undefined,
      (error: unknown) => error
    );
    // The one answer a byte door gives: a 404 refusal, never the id (a file not there reads the same).
    expect(ServiceRefusal.is(denial) && [denial.status, denial.message]).toEqual([404, 'File not found']);
  });

  it('a shared-content recipient (resolver-vouched) reads the bytes byte-identical', async () => {
    const file = await createOwnerFile('shared-bytes.bin');
    reachableFileIds.add(file.id);

    testEnv.actAs(recipient);
    const fileDataBase64 = await new FileStorage().getFileData(file.id);

    expect(fileDataBase64).toEqual(rawBase64);
  });
});

describe('byte writes gate on the caller WRITING the row (owner scope; read-reachability never grants it)', () => {
  it("THE VULN (write): a stranger holding only the file id cannot poison another user's bytes", async () => {
    const file = await createOwnerFile('unpoisonable.bin');

    testEnv.actAs(stranger);
    await expect(new FileStorage().updateFileData(file.id, poisonBase64)).rejects.toThrow(`File not found: ${file.id}`);

    // The outcome that matters: no chunk landed — the owner's bytes read back untouched.
    testEnv.actAs(owner);
    expect(await new FileStorage().getFileData(file.id)).toEqual(rawBase64);
  });

  it("read-reachability does NOT grant write: a vouched recipient's byte write is denied, bytes intact", async () => {
    const file = await createOwnerFile('read-only-share.bin');
    reachableFileIds.add(file.id);

    testEnv.actAs(recipient);
    expect(await new FileStorage().getFileData(file.id)).toEqual(rawBase64);
    await expect(new FileStorage().updateFileData(file.id, poisonBase64)).rejects.toThrow(`File not found: ${file.id}`);

    testEnv.actAs(owner);
    expect(await new FileStorage().getFileData(file.id)).toEqual(rawBase64);
  });

  it('the owner replaces their bytes wholesale', async () => {
    const file = await createOwnerFile('rewritable.bin');

    await new FileStorage().updateFileData(file.id, poisonBase64);

    expect(await new FileStorage().getFileData(file.id)).toEqual(poisonBase64);
  });
});

/**
 * A copy of another user's file (`FileStorage.copyForCaller`) says on its own row which file its
 * bytes come from (`copiedFrom`) and whether they are still owed (`bytesNextTry`), and while they
 * are owed every door serves the copy through the file `copiedFrom` names. Both columns are the
 * library's alone to write, as the system. That is shown here by what each way of writing leaves
 * on the row, read as the system, and not by how the columns are declared.
 */
describe('the two columns of a copy are closed to a user’s own write', () => {
  /** What the row holds in the two columns, read as the system. */
  const columnsOf = async (fileId: string): Promise<[string | null, number | null]> => {
    const row = (await getDbAsSystem().get(tables.File, { id: fileId }))!;
    return [row.copiedFrom ?? null, row.bytesNextTry ? row.bytesNextTry.valueOf() : null];
  };
  const fileNamed = (name: string) => ({ name, type: 'application/octet-stream', size: rawBytes.length });

  it('a user’s write can neither set nor change `copiedFrom` or `bytesNextTry`, through the service’s create and its update or through the table’s own insert and update; and new bytes a user writes to their copy empty both', async () => {
    const anothers = await createOwnerFile('another-users.bin');
    const anothersOther = await createOwnerFile('another-users-other.bin');
    // The two columns as a user's own write might carry them: the id of a file, and a date.
    const claimed = { copiedFrom: anothers.id, bytesNextTry: moment().add(1, 'hour') };
    testEnv.actAs(stranger);

    // SET AT AN INSERT: the service's create, and the table's own insert.
    const created = await new FileStorage().createFile({ ...fileNamed('claimed.bin'), ...claimed } as File, rawBase64);
    const inserted = await getScopedDb().insert(tables.File, { ...fileNamed('claimed-too.bin'), ...claimed });
    expect(await columnsOf(created.id)).toEqual([null, null]);
    expect(await columnsOf(inserted.id)).toEqual([null, null]);

    // SET AT AN UPDATE: the service's update, and the table's own, by the row's id and by a query.
    await new FileStorage().updateFile({ ...fileNamed('renamed.bin'), id: created.id, ...claimed } as File);
    await getScopedDb().update(tables.File, { id: inserted.id, name: 'renamed-too.bin', ...claimed });
    await getScopedDb().update(tables.File, { ...claimed }, { id: inserted.id });
    expect(await columnsOf(created.id)).toEqual([null, null]);
    expect(await columnsOf(inserted.id)).toEqual([null, null]);
    // The rest of each update landed: only the two columns were left out of it.
    expect((await getDbAsSystem().get(tables.File, { id: created.id }))!.name).toEqual('renamed.bin');
    expect((await getDbAsSystem().get(tables.File, { id: inserted.id }))!.name).toEqual('renamed-too.bin');
    // Each row reads as what its own user stored under it: the created file's bytes, and no bytes for the bare row.
    expect(await new FileStorage().getFileData(created.id)).toEqual(rawBase64);
    await expect(new FileStorage().getFileData(inserted.id)).rejects.toMatchObject({ code: 'not-found' });

    // CHANGED ON A COPY: a copy the library made for a user who can read the file, its bytes still owed.
    reachableFileIds.add(anothers.id);
    testEnv.actAs(recipient);
    const startOfStoring = jest
      .spyOn(FileStorage.prototype as unknown as FileStorageInternals, 'startStoring')
      .mockImplementation(() => undefined);
    let copyId: string;
    try {
      copyId = (await new FileStorage().copyForCaller([anothers.id])).get(anothers.id)!;
    } finally {
      startOfStoring.mockRestore();
    }
    const asMade = await columnsOf(copyId);
    expect(asMade[0]).toEqual(anothers.id);
    expect(asMade[1]).not.toBeNull();

    const elsewhere = { copiedFrom: anothersOther.id, bytesNextTry: moment().add(2, 'days') };
    await new FileStorage().updateFile({ ...fileNamed('another-users.bin'), id: copyId, ...elsewhere } as File);
    await getScopedDb().update(tables.File, { id: copyId, ...elsewhere });
    await getScopedDb().update(tables.File, { copiedFrom: null, bytesNextTry: null }, { id: copyId });
    expect(await columnsOf(copyId)).toEqual(asMade);
    // It is still served through the file it was made from, and not the file the writes named.
    expect(await new FileStorage().getFileData(copyId)).toEqual(rawBase64);

    // NEW BYTES THE USER WRITES TO THE COPY make it a file of its own: both columns are emptied, by the library.
    await new FileStorage().updateFileData(copyId, poisonBase64);
    expect(await columnsOf(copyId)).toEqual([null, null]);
    expect(await new FileStorage().getFileData(copyId)).toEqual(poisonBase64);
    expect((await new FileStorage().ownCopiesOf([anothers.id])).size).toEqual(0);
    // The file it was made from is as it was.
    testEnv.actAs(owner);
    expect(await new FileStorage().getFileData(anothers.id)).toEqual(rawBase64);
  });
});
