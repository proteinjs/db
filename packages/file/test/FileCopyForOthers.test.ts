import { getDbAsSystem, QueryBuilderFactory, Reference } from '@proteinjs/db';
import { DefaultLogWriter, Log, Logger } from '@proteinjs/logger';
import { Interface, Method, SourceRepository, TypeAliasDeclaration } from '@proteinjs/reflection';
import { Serializer } from '@proteinjs/serializer';
import { UserAuth, UserRepo, User } from '@proteinjs/user';
import { File } from '../src/tables/FileTable';
import { tables } from '../src/tables/tables';
import { FileStorage } from '../src/FileStorage';
import { ServiceRefusal } from '@proteinjs/service';
// The router and executor every browser-facing service call runs through (ServiceRouter →
// ServiceExecutor), not part of the package's entry: what they log and answer for this door — the
// status and the body the browser reads — is the outcome under test.
import { ServiceExecutor } from '@proteinjs/service/dist/src/ServiceExecutor';
import { ServiceRouter } from '@proteinjs/service/dist/src/ServiceRouter';
import { FileStorageDriver } from '../src/FileStorageDriver';
import { FileStorageError } from '../src/FileStorageError';
import { OwedByteDeletes } from '../src/OwedByteDeletes';
import { getFile } from '../src/routes/getFile';
import { FileTestEnvironment } from './FileTestEnvironment';
import moment from 'moment';

/**
 * A file's bytes are the owner's, kept as they arrived; what anyone ELSE is served is a copy the
 * registered maker derives — made once, stored as its own File in the owner's scope, named on the
 * original's row, dropped when the bytes change, deleted with the original. This suite proves the
 * seam contract with a stub maker (the real one — a picture without its location — lives in the
 * package that knows media): who gets which bytes, through the service door and both shapes of
 * the route; that the copy is cached and its cache never crosses to the owner; how it dies.
 *
 * The stub maker marks the bytes it makes: the original carries `LOCATION-MARKER` (what a phone
 * photo's GPS block is to the real maker), the copy does not.
 */

const LOCATION_MARKER = Buffer.from('LOCATION-MARKER');
/** Every byte value once, then the marker — a payload the copy must be seen to differ from. */
const originalBytes = Buffer.concat([Buffer.from(Array.from({ length: 256 }, (_, i) => i)), LOCATION_MARKER]);
const copyOf = (bytes: Buffer): Buffer => Buffer.from(bytes.subarray(0, bytes.length - LOCATION_MARKER.length));

/** In-memory proxy-shape driver (no signed URLs) — the DbFileStorageDriver serving shape. */
class ProxyDriver implements FileStorageDriver {
  readonly store = new Map<string, Buffer>();

  async createFile(file: File, fileData: string): Promise<void> {
    this.store.set(file.id, Buffer.from(fileData, 'base64'));
    await atBarrier(); // the racing case: every copy's bytes are stored before any row is asked its word
  }

  async getFileData(fileId: string): Promise<string> {
    const data = this.store.get(fileId);
    if (data === undefined) {
      // The driver contract's one answer for bytes that are not there.
      throw new FileStorageError('not-found', `getFileData failed for file ${fileId}`);
    }
    return data.toString('base64');
  }

  async updateFileData(fileId: string, data: string): Promise<void> {
    this.store.set(fileId, Buffer.from(data, 'base64'));
  }

  async deleteFile(fileId: string): Promise<void> {
    this.store.delete(fileId);
  }
}

/** Proxy driver plus a signed-URL mint that names the object it signs — the GCS serving shape. */
class SignedUrlDriver extends ProxyDriver {
  async getSignedUrl(fileId: string): Promise<string> {
    return `https://signed.test/blob/${fileId}?sig=test`;
  }
}

class ResponseRecorder {
  statusCode?: number;
  body?: unknown;
  redirectUrl?: string;
  headers: Record<string, string> = {};

  status(code: number): ResponseRecorder {
    this.statusCode = code;
    return this;
  }

  send(body: unknown): ResponseRecorder {
    this.body = body;
    return this;
  }

  setHeader(name: string, value: string): void {
    this.headers[name.toLowerCase()] = value;
  }

  redirect(status: number, url: string): void {
    this.statusCode = status;
    this.redirectUrl = url;
  }
}

type RouteRequest = Parameters<typeof getFile.onRequest>[0];
type RouteResponse = Parameters<typeof getFile.onRequest>[1];

const invokeRoute = async (fileId: string): Promise<ResponseRecorder> => {
  const response = new ResponseRecorder();
  await getFile.onRequest(
    { params: { id: fileId }, headers: {} } as unknown as RouteRequest,
    response as unknown as RouteResponse
  );
  return response;
};

/** A logger that writes into `entries` — what a door logged, read back as the outcome. */
const loggerInto = (name: string, entries: Log[]): Logger =>
  new Logger({ name, logWriter: { write: (log: Log) => entries.push(log) } as unknown as DefaultLogWriter });

const SERVICE_PATH = '/service/@proteinjs/db-file/FileStorageService/getFileData';

/**
 * One call of the browser's door — `FileStorageService.getFileData` — through the REAL service
 * router (its executor seeded by path, the way the router builds it from the source graph): the
 * status and the body the browser reads, every entry the executor logged (`entries`) and every
 * entry the file storage itself logged (`storageEntries`).
 */
const invokeServiceDoor = async (
  fileId: string
): Promise<{ status: number; body: unknown; entries: Log[]; storageEntries: Log[] }> => {
  const returnType = { name: 'Promise<string>' } as unknown as TypeAliasDeclaration;
  const method = new Method('getFileData', returnType, true, false, false, false, 'public', []);
  const storage = new FileStorage();
  const storageEntries: Log[] = [];
  (storage as unknown as { logger: Logger }).logger = loggerInto('FileStorage', storageEntries);
  const executor = new ServiceExecutor(
    storage,
    new Interface('@proteinjs/db-file', 'FileStorageService', [], [method]),
    method
  );
  const entries: Log[] = [];
  (executor as unknown as { logger: Logger }).logger = loggerInto('FileStorageService.getFileData', entries);
  const router = new ServiceRouter();
  (router as unknown as { serviceExecutorMap: Record<string, ServiceExecutor> }).serviceExecutorMap = {
    [SERVICE_PATH]: executor,
  };
  const response = new ResponseRecorder();
  await router.onRequest({ path: SERVICE_PATH, body: Serializer.serialize([fileId]) }, response);
  return { status: response.statusCode ?? 200, body: response.body, entries, storageEntries };
};

/** The status the service router answers a thrown error with: a refusal's own, else 400. */
const routerStatus = (thrown: unknown): number => (ServiceRefusal.is(thrown) ? thrown.status : 400);

const testEnv = new FileTestEnvironment();
type UserAuthInternals = { userRepo?: unknown };
type SourceRepositoryInternals = { objectCache: Record<string, unknown[]> };
const objectCache = () => (SourceRepository.get() as unknown as SourceRepositoryInternals).objectCache;
/** The row's seat for the copy — read by name so the suite states the contract, not the type. */
type FileWithCopy = File & { copyForOthers?: { _id: string | null } | null };
/**
 * What a case reaches of the storing of a copy's owed bytes, through a typed cast: the start that a
 * write makes once it is durable, and the storing those starts are waiting behind.
 */
type FileStorageInternals = { startStoring(copyIds: string[]): void };
type FileStorageStatics = { firstStorings: Promise<void> };

let owner: User;
let recipient: User;
/** A user who reads what the recipient holds: the copy for others' "others", one further on. */
let reader: User;
const reachableFileIds = new Set<string>();
/** Every call the maker took: which file, and the bytes it was handed. */
let makerCalls: Array<{ fileId: string; bytes: Buffer }> = [];
/** What the stub maker applies to — the suite's own rule (the real maker's is "pictures and clips"). */
let makerAppliesTo = (file: File): boolean => file.type.startsWith('image/');
let makerFails = false;
/** What the stub maker throws when it fails — its own internal words, the server's to keep. */
const MAKER_REASON = 'no copy can be made of this file';
/**
 * A barrier for the racing case: with `makerBarrier = n`, the stub maker holds every call until n
 * calls are inside it, then answers them all on the same tick — so the reads that follow (the
 * copy's row, its bytes, the row's word) run in lockstep, the tightest race the seam can meet.
 */
let makerBarrier = 0;
let makerWaiting: Array<() => void> = [];
/** Hold until `makerBarrier` callers are here, then release them all on one tick (no-op when 0). */
const atBarrier = async (): Promise<void> => {
  if (makerBarrier <= 0) {
    return;
  }
  await new Promise<void>((resolve) => {
    makerWaiting.push(resolve);
    if (makerWaiting.length >= makerBarrier) {
      const release = makerWaiting;
      makerWaiting = [];
      release.forEach((go) => go());
    }
  });
};

const registerMaker = () => {
  objectCache()['@proteinjs/db-file/FileCopyForOthers'] = [
    {
      appliesTo: (file: File) => makerAppliesTo(file),
      make: async (file: File, bytes: Buffer) => {
        makerCalls.push({ fileId: file.id, bytes: Buffer.from(bytes) });
        await atBarrier();
        if (makerFails) {
          throw new Error(MAKER_REASON);
        }
        return copyOf(bytes);
      },
    },
  ];
};

beforeAll(async () => {
  await testEnv.beforeAll();
  objectCache()['@proteinjs/user-auth/AuthenticatedUserRepo'] = [new UserRepo()];
  (UserAuth as unknown as UserAuthInternals).userRepo = undefined;
  objectCache()['@proteinjs/db-file/FileReachabilityResolver'] = [
    { canReadViaReference: async (fileId: string) => reachableFileIds.has(fileId) },
  ];
  registerMaker();
  owner = await testEnv.createUser({ name: 'File owner', email: 'copy-owner@test.local' });
  recipient = await testEnv.createUser({ name: 'Share recipient', email: 'copy-recipient@test.local' });
  reader = await testEnv.createUser({ name: 'A reader of the recipient', email: 'copy-reader@test.local' });
  testEnv.actAs(owner);
});

afterAll(async () => {
  delete objectCache()['@proteinjs/db-file/FileReachabilityResolver'];
  delete objectCache()['@proteinjs/db-file/FileCopyForOthers'];
  (UserAuth as unknown as UserAuthInternals).userRepo = undefined;
  await testEnv.afterAll();
});

beforeEach(() => {
  reachableFileIds.clear();
  makerCalls = [];
  makerAppliesTo = (file: File) => file.type.startsWith('image/');
  makerFails = false;
  makerBarrier = 0;
  makerWaiting = [];
  registerMaker();
  testEnv.actAs(owner);
});

const createOwnerFile = async (name: string, type: string, bytes = originalBytes): Promise<File> =>
  await new FileStorage().createFile({ name, type, size: bytes.length } as File, bytes.toString('base64'));

const rowAsSystem = async (fileId: string): Promise<FileWithCopy | undefined> =>
  (await getDbAsSystem().get(tables.File, { id: fileId })) as FileWithCopy | undefined;

const bytesAs = async (user: User, fileId: string): Promise<Buffer> => {
  testEnv.actAs(user);
  return Buffer.from(await new FileStorage().getFileData(fileId), 'base64');
};

const fileRowsInScope = async (scope: string): Promise<File[]> =>
  await getDbAsSystem().query(
    tables.File,
    new QueryBuilderFactory().getQueryBuilder(tables.File).condition({ field: 'scope', operator: '=', value: scope })
  );

describe('the copy for others — the service door (proxy serving)', () => {
  const driver = new ProxyDriver();

  beforeAll(() => {
    testEnv.setDriver(driver);
  });

  it('the owner is served the original, and no copy is made for them', async () => {
    const file = await createOwnerFile('mine.jpg', 'image/jpeg');

    const served = await bytesAs(owner, file.id);

    expect(served.equals(originalBytes)).toBe(true);
    expect(makerCalls).toEqual([]);
    expect((await rowAsSystem(file.id))!.copyForOthers?._id ?? null).toBeNull();
  });

  it("a recipient the content reaches is served the maker's copy — the original's bytes never leave to them", async () => {
    const file = await createOwnerFile('shared.jpg', 'image/jpeg');
    reachableFileIds.add(file.id);

    const served = await bytesAs(recipient, file.id);

    expect(served.includes(LOCATION_MARKER)).toBe(false);
    expect(served.equals(copyOf(originalBytes))).toBe(true);
    expect(makerCalls.map((call) => call.fileId)).toEqual([file.id]);
    expect(makerCalls[0].bytes.equals(originalBytes)).toBe(true);
  });

  it("the copy is a File of the OWNER's, named on the original's row, with the original's name, type and dimensions", async () => {
    const file = await createOwnerFile('framed.jpg', 'image/jpeg');
    await getDbAsSystem().update(tables.File, { id: file.id, width: 640, height: 480 });
    reachableFileIds.add(file.id);

    await bytesAs(recipient, file.id);

    const row = (await rowAsSystem(file.id))!;
    const copyId = row.copyForOthers?._id;
    expect(copyId).toBeTruthy();
    const copy = (await rowAsSystem(copyId!))!;
    expect(copy.scope).toEqual(owner.id);
    expect([copy.name, copy.type, copy.size, copy.width, copy.height]).toEqual([
      'framed.jpg',
      'image/jpeg',
      copyOf(originalBytes).length,
      640,
      480,
    ]);
    expect(driver.store.get(copyId!)!.equals(copyOf(originalBytes))).toBe(true);
    // The original is untouched: its bytes, its size.
    expect(driver.store.get(file.id)!.equals(originalBytes)).toBe(true);
    expect(row.size).toEqual(originalBytes.length);
  });

  it('the copy is made ONCE: every later non-owner read serves the same copy without the maker', async () => {
    const file = await createOwnerFile('popular.jpg', 'image/jpeg');
    reachableFileIds.add(file.id);

    await bytesAs(recipient, file.id);
    const copyId = (await rowAsSystem(file.id))!.copyForOthers!._id;
    const again = await bytesAs(recipient, file.id);
    const onceMore = await bytesAs(recipient, file.id);

    expect(again.equals(copyOf(originalBytes))).toBe(true);
    expect(onceMore.equals(copyOf(originalBytes))).toBe(true);
    expect(makerCalls).toHaveLength(1);
    expect((await rowAsSystem(file.id))!.copyForOthers!._id).toEqual(copyId);
  });

  it("TWO NON-OWNERS RACING: both are served the copy, ONE copy row survives in the owner's scope, the row names it, the loser's object is gone", async () => {
    const file = await createOwnerFile('raced.jpg', 'image/jpeg');
    reachableFileIds.add(file.id);
    const readers = 4;
    makerBarrier = readers;
    // Warm the driver's session pool so the readers' round trips really overlap (a cold pool serializes them).
    await Promise.all(Array.from({ length: readers * 2 }, () => rowAsSystem(file.id)));

    testEnv.actAs(recipient);
    const served = await Promise.all(Array.from({ length: readers }, () => new FileStorage().getFileData(file.id)));

    for (const bytes of served) {
      expect(Buffer.from(bytes, 'base64').equals(copyOf(originalBytes))).toBe(true);
    }
    expect(makerCalls).toHaveLength(readers); // all raced into the maker; the contract is about what SURVIVES
    const named = (await rowAsSystem(file.id))!.copyForOthers!._id!;
    const copies = (await fileRowsInScope(owner.id)).filter((row) => row.id !== file.id && row.name === 'raced.jpg');
    expect(copies.map((row) => row.id)).toEqual([named]);
    // The loser's object is gone: every object in the store belongs to a row that still exists.
    const liveIds = new Set(
      (await getDbAsSystem().query(tables.File, new QueryBuilderFactory().getQueryBuilder(tables.File))).map(
        (row) => row.id
      )
    );
    expect(Array.from(driver.store.keys()).filter((id) => !liveIds.has(id))).toEqual([]);
    expect(await fileRowsInScope(recipient.id)).toEqual([]);

    makerBarrier = 0;
    const again = await bytesAs(recipient, file.id);
    expect(again.equals(copyOf(originalBytes))).toBe(true);
    expect(makerCalls).toHaveLength(readers);
  });

  it("THE CACHE NEVER CROSSES TO THE OWNER: once a copy exists, the owner's read still serves the original", async () => {
    const file = await createOwnerFile('still-mine.jpg', 'image/jpeg');
    reachableFileIds.add(file.id);
    await bytesAs(recipient, file.id);
    expect((await rowAsSystem(file.id))!.copyForOthers?._id).toBeTruthy();

    const served = await bytesAs(owner, file.id);

    expect(served.equals(originalBytes)).toBe(true);
    expect(served.includes(LOCATION_MARKER)).toBe(true);
  });

  it('a file the maker does not apply to serves as itself to a recipient — no bytes read, no copy made', async () => {
    const file = await createOwnerFile('notes.pdf', 'application/pdf');
    reachableFileIds.add(file.id);
    const rowsBefore = (await fileRowsInScope(owner.id)).length;

    const served = await bytesAs(recipient, file.id);

    expect(served.equals(originalBytes)).toBe(true);
    expect(makerCalls).toEqual([]);
    expect((await rowAsSystem(file.id))!.copyForOthers?._id ?? null).toBeNull();
    expect((await fileRowsInScope(owner.id)).length).toEqual(rowsBefore);
  });

  it("the copy's own id is the owner's alone: a recipient cannot reach it, the owner can", async () => {
    const file = await createOwnerFile('guarded.jpg', 'image/jpeg');
    reachableFileIds.add(file.id);
    await bytesAs(recipient, file.id);
    const copyId = (await rowAsSystem(file.id))!.copyForOthers!._id!;

    testEnv.actAs(recipient);
    await expect(new FileStorage().getFileData(copyId)).rejects.toThrow('File not found');
    testEnv.actAs(owner);
    expect(Buffer.from(await new FileStorage().getFileData(copyId), 'base64').equals(copyOf(originalBytes))).toBe(true);
  });

  it('when no copy can be made, the recipient is served NOTHING — never the original', async () => {
    const file = await createOwnerFile('unrewritable.jpg', 'image/jpeg');
    reachableFileIds.add(file.id);
    makerFails = true;

    testEnv.actAs(recipient);
    const refusal = await new FileStorage().getFileData(file.id).then(
      () => undefined,
      (error: unknown) => error
    );
    // Not there for this caller — a 404 refusal in the words a missing file gets, the same at every door.
    expect(ServiceRefusal.is(refusal)).toBe(true);
    expect((refusal as ServiceRefusal).status).toBe(404);
    expect((refusal as ServiceRefusal).message).toEqual('File not found');
    expect((await rowAsSystem(file.id))!.copyForOthers?._id ?? null).toBeNull();
    expect(Array.from(driver.store.keys())).toContain(file.id);
    expect(
      (await fileRowsInScope(owner.id)).find((row) => row.id !== file.id && row.name === 'unrewritable.jpg')
    ).toBeUndefined();
  });

  it('with no maker registered at all, a recipient is served the original (the seam is opt-in)', async () => {
    objectCache()['@proteinjs/db-file/FileCopyForOthers'] = [];
    const file = await createOwnerFile('unguarded.jpg', 'image/jpeg');
    reachableFileIds.add(file.id);

    const served = await bytesAs(recipient, file.id);

    expect(served.equals(originalBytes)).toBe(true);
    expect((await rowAsSystem(file.id))!.copyForOthers?._id ?? null).toBeNull();
  });

  it("NEW BYTES DROP THE COPY: after the owner rewrites the file, the recipient's next read is a fresh copy of the new bytes, the old copy's row and bytes gone", async () => {
    const file = await createOwnerFile('edited.jpg', 'image/jpeg');
    reachableFileIds.add(file.id);
    await bytesAs(recipient, file.id);
    const staleCopyId = (await rowAsSystem(file.id))!.copyForOthers!._id!;
    const newBytes = Buffer.concat([Buffer.from('v2-'), originalBytes]);

    testEnv.actAs(owner);
    await new FileStorage().updateFileData(file.id, newBytes.toString('base64'));

    expect((await rowAsSystem(file.id))!.copyForOthers?._id ?? null).toBeNull();
    expect(await rowAsSystem(staleCopyId)).toBeUndefined();
    expect(driver.store.has(staleCopyId)).toBe(false);
    const served = await bytesAs(recipient, file.id);
    expect(served.equals(copyOf(newBytes))).toBe(true);
    expect(makerCalls).toHaveLength(2);
    expect(makerCalls[1].bytes.equals(newBytes)).toBe(true);
  });

  it("DELETING THE ORIGINAL DELETES THE COPY: the copy's row and bytes go with the file", async () => {
    const file = await createOwnerFile('gone.jpg', 'image/jpeg');
    reachableFileIds.add(file.id);
    await bytesAs(recipient, file.id);
    const copyId = (await rowAsSystem(file.id))!.copyForOthers!._id!;

    testEnv.actAs(owner);
    await new FileStorage().deleteFile(file.id);

    expect(await rowAsSystem(file.id)).toBeUndefined();
    expect(await rowAsSystem(copyId)).toBeUndefined();
    expect(driver.store.has(file.id)).toBe(false);
    expect(driver.store.has(copyId)).toBe(false);
  });
});

describe('the copy for others — the route, both serving shapes', () => {
  it("proxy shape: a recipient's GET /file/:id serves the copy's bytes under the ORIGINAL's name and type; the owner's serves the original", async () => {
    const driver = new ProxyDriver();
    testEnv.setDriver(driver);
    const file = await createOwnerFile('route-shot.jpg', 'image/jpeg');
    reachableFileIds.add(file.id);

    testEnv.actAs(recipient);
    const theirs = await invokeRoute(file.id);
    testEnv.actAs(owner);
    const mine = await invokeRoute(file.id);

    expect(theirs.statusCode ?? 200).toEqual(200);
    expect(theirs.headers['content-type']).toEqual('image/jpeg');
    expect(theirs.headers['content-disposition']).toEqual('inline; filename="route-shot.jpg"');
    expect((theirs.body as Buffer).equals(copyOf(originalBytes))).toBe(true);
    expect((mine.body as Buffer).equals(originalBytes)).toBe(true);
  });

  it("signed-URL shape (the production store): a recipient is redirected to the COPY's object, the owner to the original's", async () => {
    const driver = new SignedUrlDriver();
    testEnv.setDriver(driver);
    const file = await createOwnerFile('route-clip-poster.jpg', 'image/jpeg');
    reachableFileIds.add(file.id);

    testEnv.actAs(recipient);
    const theirs = await invokeRoute(file.id);
    const copyId = (await rowAsSystem(file.id))!.copyForOthers!._id!;
    testEnv.actAs(owner);
    const mine = await invokeRoute(file.id);

    expect(theirs.statusCode).toEqual(302);
    expect(theirs.redirectUrl).toEqual(`https://signed.test/blob/${copyId}?sig=test`);
    expect(copyId).not.toEqual(file.id);
    expect(mine.statusCode).toEqual(302);
    expect(mine.redirectUrl).toEqual(`https://signed.test/blob/${file.id}?sig=test`);
  });

  it.each([
    ['signed-URL', () => new SignedUrlDriver()],
    ['proxy', () => new ProxyDriver()],
  ])(
    "a file no copy can be made of (%s shape): a recipient's GET /file/:id is a quiet 404 File not found — not a 500, no error printed; the owner's still serves",
    async (_shape, makeDriver) => {
      const driver = makeDriver();
      testEnv.setDriver(driver);
      const file = await createOwnerFile('unrewritable-route.jpg', 'image/jpeg');
      reachableFileIds.add(file.id);
      makerFails = true;
      const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        testEnv.actAs(recipient);
        const theirs = await invokeRoute(file.id);
        testEnv.actAs(owner);
        const mine = await invokeRoute(file.id);

        expect([theirs.statusCode, theirs.body]).toEqual([404, 'File not found']);
        expect(theirs.redirectUrl).toBeUndefined();
        expect(consoleError).not.toHaveBeenCalled();
        if (driver instanceof SignedUrlDriver) {
          expect(mine.statusCode).toEqual(302);
          expect(mine.redirectUrl).toEqual(`https://signed.test/blob/${file.id}?sig=test`);
        } else {
          expect((mine.body as Buffer).equals(originalBytes)).toBe(true);
        }
      } finally {
        consoleError.mockRestore();
      }
    }
  );

  it("a signed URL for a file the maker does not apply to still names the original's object", async () => {
    const driver = new SignedUrlDriver();
    testEnv.setDriver(driver);
    const file = await createOwnerFile('route-notes.pdf', 'application/pdf');
    reachableFileIds.add(file.id);

    testEnv.actAs(recipient);
    const theirs = await invokeRoute(file.id);

    expect(theirs.redirectUrl).toEqual(`https://signed.test/blob/${file.id}?sig=test`);
  });
});

describe('the copy for others — a server-side door that made its own access decision', () => {
  const driver = new ProxyDriver();
  /** What such a door does: reads the row as system (its own rule opened it), then asks which bytes this caller is served. */
  const throughTheDoor = async (user: User, fileId: string): Promise<Buffer> => {
    const row = (await rowAsSystem(fileId))!;
    testEnv.actAs(user);
    return Buffer.from(await new FileStorage().getAuthorizedFileData(row), 'base64');
  };

  beforeAll(() => {
    testEnv.setDriver(driver);
  });

  it("a caller neither scope nor a resolver opens, whom the door vouches for, is served the maker's copy — the same copy the row names for every other non-owner", async () => {
    const file = await createOwnerFile('attached.jpg', 'image/jpeg');

    const served = await throughTheDoor(recipient, file.id);

    expect(served.includes(LOCATION_MARKER)).toBe(false);
    expect(served.equals(copyOf(originalBytes))).toBe(true);
    const copyId = (await rowAsSystem(file.id))!.copyForOthers?._id;
    expect(copyId).toBeTruthy();
    expect(driver.store.get(copyId!)!.equals(served)).toBe(true);
    // A share recipient later reaching the same file is served that same copy, never a second one.
    reachableFileIds.add(file.id);
    expect((await bytesAs(recipient, file.id)).equals(served)).toBe(true);
    expect(makerCalls.map((call) => call.fileId)).toEqual([file.id]);
  });

  it('the owner through the same door is served the original, byte for byte, and no copy is made', async () => {
    const file = await createOwnerFile('own-attachment.jpg', 'image/jpeg');

    const served = await throughTheDoor(owner, file.id);

    expect(served.equals(originalBytes)).toBe(true);
    expect(makerCalls).toEqual([]);
    expect((await rowAsSystem(file.id))!.copyForOthers?._id ?? null).toBeNull();
  });

  it("when no copy can be made, the door's caller is refused as NOT FOUND — a 404 ServiceRefusal in a missing file's words, a refusal and never a failure — and never served the original", async () => {
    const file = await createOwnerFile('raw-attachment.jpg', 'image/jpeg');
    makerFails = true;

    const refusal = await throughTheDoor(recipient, file.id).then(
      () => undefined,
      (error: unknown) => error
    );

    // The status the service router answers with and the executor logs at WARN: 404 leaks nothing
    // about the file's existence to a caller who may not read it.
    expect(ServiceRefusal.is(refusal)).toBe(true);
    expect((refusal as ServiceRefusal).status).toBe(404);
    expect((refusal as ServiceRefusal).message).toEqual('File not found');
    expect((await rowAsSystem(file.id))!.copyForOthers?._id ?? null).toBeNull();
  });
});

describe('ONE REFUSAL AT EVERY DOOR — a file no copy can be made of is not found for anyone but its owner (404), whichever door asks', () => {
  /** A file the recipient reaches whose copy the maker refuses — both serving shapes hold its bytes. */
  const refusedFile = async (name: string) => {
    const proxy = new ProxyDriver();
    const signed = new SignedUrlDriver();
    testEnv.setDriver(proxy);
    const file = await createOwnerFile(name, 'image/jpeg');
    signed.store.set(file.id, proxy.store.get(file.id)!);
    reachableFileIds.add(file.id);
    makerFails = true;
    return { file, proxy, signed };
  };

  /** Every door a recipient can ask, in one order: the browser service, the route (proxy, then signed-URL), the server-side door. */
  const askEveryDoor = async (file: File, signed: SignedUrlDriver) => {
    testEnv.actAs(recipient);
    const service = await invokeServiceDoor(file.id);
    const proxyRoute = await invokeRoute(file.id);
    const serverSide = await new FileStorage().getAuthorizedFileData((await rowAsSystem(file.id))!).then(
      () => undefined,
      (error: unknown) => error
    );
    testEnv.setDriver(signed);
    const signedRoute = await invokeRoute(file.id);
    return { service, proxyRoute, serverSide, signedRoute };
  };

  it('the browser service (through the router), GET /file/:id in both shapes and the server-side door answer one status, 404 — the browser door logs one WARN with its status and no ERROR', async () => {
    const { file, signed } = await refusedFile('one-answer.jpg');
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { service, proxyRoute, serverSide, signedRoute } = await askEveryDoor(file, signed);

      expect([service.status, signedRoute.statusCode, proxyRoute.statusCode, routerStatus(serverSide)]).toEqual([
        404, 404, 404, 404,
      ]);
      // The browser door's log: one WARN naming the status and the operation — a refusal, never a failure.
      expect(service.entries.filter((entry) => entry.logLevel === 'error')).toEqual([]);
      const warnings = service.entries.filter((entry) => entry.logLevel === 'warn');
      expect(warnings).toHaveLength(1);
      expect(warnings[0].obj).toMatchObject({ status: 404, functionName: 'FileStorageService.getFileData' });
      expect(consoleError).not.toHaveBeenCalled();
      // And never the original, at any door.
      expect([signedRoute.redirectUrl, proxyRoute.body]).toEqual([undefined, 'File not found']);
    } finally {
      consoleError.mockRestore();
    }
  });

  it("ONE BODY TOO: every door answers the words a missing file gets — \"File not found\" — never the maker's reason, the file's id or its owner; the reason stays on the server, in the storage's one WARN", async () => {
    const { file, signed } = await refusedFile('one-body.jpg');

    const { service, proxyRoute, serverSide, signedRoute } = await askEveryDoor(file, signed);

    // What each door's caller reads: the router's body, the route's in both shapes, the refusal's message.
    const read = [service.body, signedRoute.body, proxyRoute.body, (serverSide as Error | undefined)?.message];
    expect(read).toEqual([{ error: 'File not found' }, 'File not found', 'File not found', 'File not found']);
    for (const words of read.map((answer) => JSON.stringify(answer))) {
      expect(words).not.toContain(MAKER_REASON);
      expect(words).not.toContain(file.id);
      expect(words).not.toContain('owner');
    }
    // The server keeps the reason: the storage logs one WARN with the file and the maker's words; no ERROR anywhere.
    const storageWarnings = service.storageEntries.filter((entry) => entry.logLevel === 'warn');
    expect(storageWarnings).toHaveLength(1);
    expect(storageWarnings[0].obj).toEqual({ fileId: file.id, reason: MAKER_REASON });
    expect([...service.entries, ...service.storageEntries].filter((entry) => entry.logLevel === 'error')).toEqual([]);
  });

  it("A MISS ANSWERS WHAT A REFUSAL ANSWERS: a file that is not there, and one the caller cannot reach, get the refused copy's status and body at every door — the browser service, the route in both shapes, the signed-URL mint — never the id", async () => {
    const { file: refused, proxy, signed } = await refusedFile('refused-beside-a-miss.jpg');
    testEnv.actAs(owner);
    const unreachable = await createOwnerFile('not-theirs.jpg', 'image/jpeg');
    signed.store.set(unreachable.id, proxy.store.get(unreachable.id)!);
    /** What a recipient reads for `fileId` at each door, and the WARN / ERROR levels the browser door logged. */
    const notRoutine = (level: string) => level === 'warn' || level === 'error';
    const answersFor = async (fileId: string) => {
      testEnv.actAs(recipient);
      testEnv.setDriver(proxy);
      const service = await invokeServiceDoor(fileId);
      const proxyRoute = await invokeRoute(fileId);
      testEnv.setDriver(signed);
      const signedRoute = await invokeRoute(fileId);
      const mint = await new FileStorage().getSignedUrl(fileId).then(
        () => undefined,
        (error: unknown) => error
      );
      return [
        [service.status, service.body, service.entries.map((entry) => entry.logLevel).filter(notRoutine)],
        [proxyRoute.statusCode, proxyRoute.body, proxyRoute.redirectUrl],
        [signedRoute.statusCode, signedRoute.body, signedRoute.redirectUrl],
        [ServiceRefusal.is(mint) ? mint.status : 'not a refusal', (mint as Error | undefined)?.message],
      ];
    };

    const refusal = await answersFor(refused.id);

    expect(refusal).toEqual([
      [404, { error: 'File not found' }, ['warn']],
      [404, 'File not found', undefined],
      [404, 'File not found', undefined],
      [404, 'File not found'],
    ]);
    expect(await answersFor(unreachable.id)).toEqual(refusal);
    expect(await answersFor('no-such-file')).toEqual(refusal);
  });
});

/**
 * A user who can read another user's file can be given a copy of their own of it
 * (`FileStorage.copyForCaller`): a row in their own scope, made at once, whose bytes are stored
 * after the write that made it. What the copy holds is what its user was served, the copy for
 * others, never the original. Until its bytes are stored it is served through the file it was made
 * from; the delete of that file finishes it first; and its user's later asks for the same file are
 * answered with the same copy, also after that file is gone.
 */
describe('a copy of the caller’s own of a file they can read', () => {
  const driver = new ProxyDriver();
  /** The copies of each write whose storing a case held back, in the order the writes became durable. */
  let held: string[][] = [];
  let startOfStoring: jest.SpyInstance | undefined;
  const startStoring = (FileStorage.prototype as unknown as FileStorageInternals).startStoring;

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
  const copyAs = async (user: User, fileIds: string[]): Promise<Map<string, string>> => {
    testEnv.actAs(user);
    return await new FileStorage().copyForCaller(fileIds);
  };
  /** One round of the sweep for the copies, run as a timer runs it, with no user in context. */
  const sweepAt = (when: moment.Moment) => testEnv.asNobody(() => new FileStorage().finishCopiesDue(when));
  const periodsOn = (periods: number) => moment().add(periods * OwedByteDeletes.SWEEP_PERIOD_MINUTES, 'minutes');
  /** The preview of a file as the library names one: a file of the same user that names its original, named on the original's row. */
  const previewOf = async (file: File, bytes: Buffer): Promise<File> => {
    const preview = await getDbAsSystem().insert(tables.File, {
      name: `(preview) ${file.name}`,
      type: file.type,
      size: bytes.length,
      variantOf: new Reference<File>(tables.File.name, file.id),
      scope: file.scope,
    });
    driver.store.set(preview.id, bytes);
    await getDbAsSystem().update(tables.File, {
      id: file.id,
      preview: new Reference<File>(tables.File.name, preview.id),
    });
    return preview;
  };
  const previewBytes = Buffer.concat([Buffer.from('PREVIEW:'), LOCATION_MARKER]);

  beforeAll(() => {
    testEnv.setDriver(driver);
  });

  afterEach(async () => {
    startOfStoring?.mockRestore();
    startOfStoring = undefined;
    await theStoringEnds();
  });

  it('a copy made by a user who reads another user’s file through a row is served, to that user and to a reader of theirs, the bytes anyone but the owner is served of that file, before any bytes of its own are stored, and never the original', async () => {
    const file = await createOwnerFile('lent.jpg', 'image/jpeg');
    await getDbAsSystem().update(tables.File, { id: file.id, width: 640, height: 480, contentHash: 'a'.repeat(64) });
    reachableFileIds.add(file.id);
    holdTheStoring();

    const copyId = (await copyAs(recipient, [file.id])).get(file.id)!;

    // A row of the recipient's own, made from the file, with the file's name, type and dimensions and no hash of bytes it does not hold.
    const copy = (await rowAsSystem(copyId))!;
    expect(copyId).not.toEqual(file.id);
    expect([copy.scope, copy.name, copy.type, copy.width, copy.height, copy.copiedFrom]).toEqual([
      recipient.id,
      'lent.jpg',
      'image/jpeg',
      640,
      480,
      file.id,
    ]);
    expect(copy.contentHash ?? null).toBeNull();
    expect(copy.copyForOthers?._id ?? null).toBeNull();
    expect(moment.isMoment(copy.bytesNextTry)).toBe(true);
    // No bytes are stored under its own id, and it is served all the same: to its user, and to a reader of theirs.
    expect(driver.store.has(copyId)).toBe(false);
    const theirs = await bytesAs(recipient, copyId);
    reachableFileIds.add(copyId);
    const theirReaders = await bytesAs(reader, copyId);
    testEnv.actAs(recipient);
    const routed = await invokeRoute(copyId);

    for (const served of [theirs, theirReaders, routed.body as Buffer]) {
      expect(served.equals(copyOf(originalBytes))).toBe(true);
      expect(served.includes(LOCATION_MARKER)).toBe(false);
    }
    expect([routed.headers['content-type'], routed.headers['content-disposition']]).toEqual([
      'image/jpeg',
      'inline; filename="lent.jpg"',
    ]);
    // Once its bytes are stored they are those same bytes, under its own id, and the row says how many.
    await storeWhatWasHeld();
    expect(driver.store.get(copyId)!.equals(copyOf(originalBytes))).toBe(true);
    const stored = (await rowAsSystem(copyId))!;
    expect([stored.bytesNextTry ?? null, stored.size, stored.copiedFrom]).toEqual([
      null,
      copyOf(originalBytes).length,
      file.id,
    ]);
    expect((await bytesAs(recipient, copyId)).equals(copyOf(originalBytes))).toBe(true);
    // The file it was made from is untouched, and still serves its owner the original.
    expect((await bytesAs(owner, file.id)).equals(originalBytes)).toBe(true);
  });

  it('once a copy’s bytes are stored, the delete of the file it was made from leaves the copy’s row, its bytes and its preview', async () => {
    const file = await createOwnerFile('lent-with-a-preview.jpg', 'image/jpeg');
    const preview = await previewOf(file, previewBytes);
    reachableFileIds.add(file.id);

    const copyId = (await copyAs(recipient, [file.id])).get(file.id)!;
    await theStoringEnds();
    // The copy names a preview of its own: a row of the recipient's, made from the file's preview, that names the copy as its original.
    const copyPreviewId = (await rowAsSystem(copyId))!.preview!._id!;
    const copyPreview = (await rowAsSystem(copyPreviewId))!;
    expect([copyPreview.scope, copyPreview.copiedFrom, copyPreview.variantOf?._id]).toEqual([
      recipient.id,
      preview.id,
      copyId,
    ]);
    expect(driver.store.has(copyId)).toBe(true);
    expect(driver.store.has(copyPreviewId)).toBe(true);

    testEnv.actAs(owner);
    await new FileStorage().deleteFile(file.id);

    expect(await rowAsSystem(file.id)).toBeUndefined();
    expect(await rowAsSystem(preview.id)).toBeUndefined();
    expect([driver.store.has(file.id), driver.store.has(preview.id)]).toEqual([false, false]);
    expect((await rowAsSystem(copyId))!.preview?._id).toEqual(copyPreviewId);
    expect(await rowAsSystem(copyPreviewId)).toBeDefined();
    expect(driver.store.get(copyId)!.equals(copyOf(originalBytes))).toBe(true);
    expect(driver.store.get(copyPreviewId)!.equals(copyOf(previewBytes))).toBe(true);
    expect((await bytesAs(recipient, copyId)).equals(copyOf(originalBytes))).toBe(true);
  });

  it('THE FILE IS DELETED WHILE THE COPY’S BYTES ARE STILL OWED: the copy and its preview end whole, the file’s rows and bytes are gone, and nothing was made in the owner’s scope for it', async () => {
    const file = await createOwnerFile('deleted-under-a-copy.jpg', 'image/jpeg');
    const preview = await previewOf(file, previewBytes);
    reachableFileIds.add(file.id);
    holdTheStoring();
    const copyId = (await copyAs(recipient, [file.id])).get(file.id)!;
    const copyPreviewId = (await rowAsSystem(copyId))!.preview!._id!;
    expect([driver.store.has(copyId), driver.store.has(copyPreviewId)]).toEqual([false, false]);
    const ownersRowsBefore = (await fileRowsInScope(owner.id)).length;

    testEnv.actAs(owner);
    await new FileStorage().deleteFile(file.id);

    // The file is gone, rows and bytes, with its preview.
    expect(await rowAsSystem(file.id)).toBeUndefined();
    expect(await rowAsSystem(preview.id)).toBeUndefined();
    expect([driver.store.has(file.id), driver.store.has(preview.id)]).toEqual([false, false]);
    // The copy is whole: the bytes anyone but the owner was served, under its own id, and it is owed nothing more.
    expect(driver.store.get(copyId)!.equals(copyOf(originalBytes))).toBe(true);
    expect(driver.store.get(copyPreviewId)!.equals(copyOf(previewBytes))).toBe(true);
    expect((await rowAsSystem(copyId))!.bytesNextTry ?? null).toBeNull();
    expect((await rowAsSystem(copyPreviewId))!.bytesNextTry ?? null).toBeNull();
    expect((await bytesAs(recipient, copyId)).equals(copyOf(originalBytes))).toBe(true);
    // The file named no copy for others: the maker made the bytes from the file's own, and they were stored in the copies alone.
    expect(makerCalls.map((call) => call.fileId).sort()).toEqual([file.id, preview.id].sort());
    expect((await fileRowsInScope(owner.id)).length).toEqual(ownersRowsBefore - 2);
    // The storing the write would have started finds nothing owed.
    await storeWhatWasHeld();
    expect(driver.store.get(copyId)!.equals(copyOf(originalBytes))).toBe(true);
  });

  it('asked twice by one user, a file has one copy; and a copy of a copy whose bytes are still owed is made from the file that one was made from, or not at all where that file is gone', async () => {
    const file = await createOwnerFile('asked-twice.jpg', 'image/jpeg');
    reachableFileIds.add(file.id);
    holdTheStoring();

    const first = (await copyAs(recipient, [file.id])).get(file.id)!;
    const second = (await copyAs(recipient, [file.id, file.id])).get(file.id)!;

    expect(second).toEqual(first);
    expect(
      (await fileRowsInScope(recipient.id)).filter((row) => row.copiedFrom === file.id).map((row) => row.id)
    ).toEqual([first]);

    // A reader of the recipient's copies the recipient's copy while its bytes are still owed.
    reachableFileIds.add(first);
    const readers = (await copyAs(reader, [first])).get(first)!;
    expect((await rowAsSystem(readers))!.copiedFrom).toEqual(file.id);
    // Asked again for the recipient's copy, the reader is answered with the copy they hold of the file it was made from.
    expect((await copyAs(reader, [first])).get(first)).toEqual(readers);
    expect((await fileRowsInScope(reader.id)).filter((row) => row.name === 'asked-twice.jpg')).toHaveLength(1);
    expect((await bytesAs(reader, readers)).equals(copyOf(originalBytes))).toBe(true);

    // THE FILE A STILL-OWED COPY WAS MADE FROM IS GONE, and the step that follows its delete has not finished that
    // copy, as while that step is still running. A copy of the copy would be recorded as made from a file with no
    // row, which nothing could ever store. It is not made: the asked copy is left out and nothing is written.
    testEnv.actAs(owner);
    const gone = await createOwnerFile('gone-under-an-owed-copy.jpg', 'image/jpeg');
    reachableFileIds.add(gone.id);
    const stillOwed = (await copyAs(recipient, [gone.id])).get(gone.id)!;
    const theDeletesStep = jest.spyOn(FileStorage.prototype, 'finishCopiesOwedFrom').mockResolvedValue(undefined);
    try {
      testEnv.actAs(owner);
      await new FileStorage().deleteFile(gone.id);
    } finally {
      theDeletesStep.mockRestore();
    }
    expect(await rowAsSystem(gone.id)).toBeUndefined();
    expect(moment.isMoment((await rowAsSystem(stillOwed))!.bytesNextTry)).toBe(true);
    reachableFileIds.add(stillOwed);
    const readersRows = (await fileRowsInScope(reader.id)).length;
    expect((await copyAs(reader, [stillOwed])).size).toEqual(0);
    expect((await fileRowsInScope(reader.id)).length).toEqual(readersRows);

    await storeWhatWasHeld();
    // The sweep's next round finds that file gone and its delete over, and gives the owed copy up: nothing is left owed.
    await sweepAt(periodsOn(1));
    expect((await rowAsSystem(stillOwed))!.bytesNextTry ?? null).toBeNull();
  });

  it('a user’s copy still answers for a file after that file is gone, and answers no other user', async () => {
    const file = await createOwnerFile('remembered.jpg', 'image/jpeg');
    reachableFileIds.add(file.id);
    const copyId = (await copyAs(recipient, [file.id])).get(file.id)!;
    await theStoringEnds();
    testEnv.actAs(owner);
    await new FileStorage().deleteFile(file.id);
    expect(await rowAsSystem(file.id)).toBeUndefined();
    const recipientsRows = (await fileRowsInScope(recipient.id)).length;
    const readersRows = (await fileRowsInScope(reader.id)).length;

    const asTheRecipient = await copyAs(recipient, [file.id]);
    const remembered = await new FileStorage().ownCopiesOf([file.id]);
    const asAnother = await copyAs(reader, [file.id]);
    const anothersMemory = await new FileStorage().ownCopiesOf([file.id]);

    expect(Array.from(asTheRecipient.entries())).toEqual([[file.id, copyId]]);
    expect(Array.from(remembered.entries())).toEqual([[file.id, copyId]]);
    expect([asAnother.size, anothersMemory.size]).toEqual([0, 0]);
    // Nothing was made for either ask.
    expect((await fileRowsInScope(recipient.id)).length).toEqual(recipientsRows);
    expect((await fileRowsInScope(reader.id)).length).toEqual(readersRows);
  });

  it('a copy whose file the maker still refuses a day after the copy was made is given up: it reads as a file that is not there, the sweep does not read it again, and it no longer answers as its user’s copy of that file', async () => {
    const file = await createOwnerFile('refused-for-a-day.jpg', 'image/jpeg');
    reachableFileIds.add(file.id);
    makerFails = true;
    const copyId = (await copyAs(recipient, [file.id])).get(file.id)!;
    await theStoringEnds();
    // The write's own storing was refused, and so is the sweep's first round: the copy stays owed.
    await sweepAt(periodsOn(1));
    expect(moment.isMoment((await rowAsSystem(copyId))!.bytesNextTry)).toBe(true);
    const makerCallsWhileOwed = makerCalls.length;
    expect(makerCallsWhileOwed).toBeGreaterThanOrEqual(2);

    // A day and an hour after the copy was made, the maker still refuses.
    await sweepAt(moment().add(25, 'hours'));

    const givenUp = (await rowAsSystem(copyId))!;
    expect(givenUp.bytesNextTry ?? null).toBeNull();
    expect(driver.store.has(copyId)).toBe(false);
    testEnv.actAs(recipient);
    const routed = await invokeRoute(copyId);
    expect([routed.statusCode, routed.body]).toEqual([404, 'File not found']);
    // A later round asks nothing of it, though the maker would now make the copy.
    const makerCallsAtTheGiveUp = makerCalls.length;
    makerFails = false;
    await sweepAt(moment().add(50, 'hours'));
    expect(makerCalls.length).toEqual(makerCallsAtTheGiveUp);
    expect(driver.store.has(copyId)).toBe(false);

    // ASKED AGAIN AFTER THE GIVE-UP, the maker now willing. The row that was given up holds no bytes and answers for
    // no file, so the file is put to its user's read again: a new copy is made of it, and its bytes are stored.
    const again = (await copyAs(recipient, [file.id])).get(file.id)!;
    await theStoringEnds();
    expect(again).not.toEqual(copyId);
    expect(driver.store.get(again)!.equals(copyOf(originalBytes))).toBe(true);
    expect((await rowAsSystem(again))!.bytesNextTry ?? null).toBeNull();
  });
});
