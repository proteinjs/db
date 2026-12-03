import { QueryBuilderFactory, Reference, getDbAsSystem } from '@proteinjs/db';
import { SourceRepository } from '@proteinjs/reflection';
import { UserAuth, UserRepo, User } from '@proteinjs/user';
import { File } from '../src/tables/FileTable';
import { tables } from '../src/tables/tables';
import { FileStorage } from '../src/FileStorage';
import { FileStorageDriver } from '../src/FileStorageDriver';
import { getFile } from '../src/routes/getFile';
import { FileTestEnvironment } from './FileTestEnvironment';

/** Every byte value once — a payload that corrupts under any text/base64 mix-up. */
const rawBytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));

/**
 * The shared-content file leg (SHARING_EXPANSION §0 found defect / §1 fix shape): `/file/:id`
 * used the caller's SCOPED row read as its whole access check, so a file embedded in content
 * shared WITH the caller — a shared thought's media — 404'd for every share recipient. The fix
 * is the FileReachabilityResolver seam: after the scoped read misses, content packages answer
 * "can the current user read a row that references this file?" through their own grant-filtered
 * reads, and only then is the row served via system read.
 *
 * This suite proves the SEAM CONTRACT at the route with a stub resolver (content packages sit
 * above db-file — the real thought-media resolver is integration-tested in thought-server):
 * a reachable file serves byte-identical to a non-owner, an unreachable one still 404s (the fix
 * must not over-open), the owner's scoped leg never consults resolvers, and writes stay
 * owner-scoped.
 */

/** In-memory proxy-shape driver (no signed URLs) — the DbFileStorageDriver serving shape. */
class ProxyDriver implements FileStorageDriver {
  readonly store = new Map<string, Buffer>();

  async createFile(file: File, fileData: string): Promise<void> {
    this.store.set(file.id, Buffer.from(fileData, 'base64'));
  }

  async getFileData(fileId: string): Promise<string> {
    const data = this.store.get(fileId);
    if (data === undefined) {
      throw new Error(`No such object: ${fileId}`);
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

/** Proxy driver plus a counting signed-URL mint — the GCS serving shape, minting observable. */
class SignedUrlDriver extends ProxyDriver {
  mintCount = 0;

  async getSignedUrl(fileId: string): Promise<string> {
    this.mintCount++;
    return `https://signed.test/blob/${fileId}?sig=test`;
  }
}

/** Minimal express Response recorder — the route only touches these members. */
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

const testEnv = new FileTestEnvironment();
type UserAuthInternals = { userRepo?: unknown };
type SourceRepositoryInternals = { objectCache: Record<string, unknown[]> };
const objectCache = () => (SourceRepository.get() as unknown as SourceRepositoryInternals).objectCache;
/** The read decision made for a list, which the library's own callers ask and no door does: reached through a typed cast. */
type FileStorageInternals = { readableAmong(fileIds: string[]): Promise<File[]> };
/** The storing of copies' bytes that this process's writes have started and nothing waits for: a case waits for its end. */
type FileStorageStatics = { firstStorings: Promise<void> };

let owner: User;
let recipient: User;
/** File ids the stub resolver reports as reachable for the current user. */
const reachableFileIds = new Set<string>();
/** How many times the seam was consulted — the owner's scoped leg must never pay for it. */
let resolverConsultations = 0;

beforeAll(async () => {
  await testEnv.beforeAll();
  // The route gates on UserAuth.isLoggedIn(), which resolves its user repo from the source
  // repository — seed it (tests don't load the generated source graph) and reset the static cache.
  objectCache()['@proteinjs/user-auth/AuthenticatedUserRepo'] = [new UserRepo()];
  (UserAuth as unknown as UserAuthInternals).userRepo = undefined;
  // The seam under test, stubbed (the real thought-media resolver lives above this package).
  objectCache()['@proteinjs/db-file/FileReachabilityResolver'] = [
    {
      canReadViaReference: async (fileId: string) => {
        resolverConsultations++;
        return reachableFileIds.has(fileId);
      },
    },
  ];
  owner = await testEnv.createUser({ name: 'File owner', email: 'reachability-owner@test.local' });
  recipient = await testEnv.createUser({ name: 'Share recipient', email: 'reachability-recipient@test.local' });
  testEnv.actAs(owner);
});

afterAll(async () => {
  delete objectCache()['@proteinjs/db-file/FileReachabilityResolver'];
  (UserAuth as unknown as UserAuthInternals).userRepo = undefined;
  await testEnv.afterAll();
});

beforeEach(() => {
  reachableFileIds.clear();
  resolverConsultations = 0;
  testEnv.actAs(owner);
});

const createOwnerFile = async (name: string, type: string): Promise<File> =>
  await new FileStorage().createFile({ name, type, size: rawBytes.length } as File, rawBytes.toString('base64'));

describe('shared-content reachability — proxy serving', () => {
  const driver = new ProxyDriver();

  beforeAll(() => {
    testEnv.setDriver(driver);
  });

  it("THE DEFECT: a non-owner whom a resolver vouches for is served the owner's file byte-identical", async () => {
    const file = await createOwnerFile('shared-shot.png', 'image/png');
    reachableFileIds.add(file.id);

    testEnv.actAs(recipient);
    const response = await invokeRoute(file.id);

    expect(response.statusCode).not.toEqual(404);
    expect(response.headers['content-type']).toEqual('image/png');
    expect(Buffer.isBuffer(response.body)).toBe(true);
    expect(Buffer.compare(response.body as Buffer, rawBytes)).toBe(0);
  });

  it('THE OTHER DIRECTION: a non-owner with no reachability still 404s — the fix must not over-open', async () => {
    const file = await createOwnerFile('private-shot.png', 'image/png');

    testEnv.actAs(recipient);
    const response = await invokeRoute(file.id);

    expect(response.statusCode).toEqual(404);
    expect(response.body).toEqual('File not found');
  });

  it('the owner is served by their scoped read alone — resolvers are never consulted', async () => {
    const file = await createOwnerFile('own-shot.png', 'image/png');

    const response = await invokeRoute(file.id);

    expect(Buffer.compare(response.body as Buffer, rawBytes)).toBe(0);
    expect(resolverConsultations).toEqual(0);
  });

  it("reachability widens READS only: a vouched-for non-owner's delete leaves the owner's file intact", async () => {
    const file = await createOwnerFile('undeletable.png', 'image/png');
    reachableFileIds.add(file.id);

    testEnv.actAs(recipient);
    await new FileStorage().deleteFile(file.id);

    testEnv.actAs(owner);
    const response = await invokeRoute(file.id);
    expect(Buffer.compare(response.body as Buffer, rawBytes)).toBe(0);
  });
});

describe('the read decision, asked of many files at once', () => {
  beforeAll(() => {
    testEnv.setDriver(new ProxyDriver());
  });

  /** A variant of `original` as the library stores one: a file of the original's user that names its original. */
  const variantOf = async (original: File): Promise<File> =>
    await getDbAsSystem().insert(tables.File, {
      name: `(preview) ${original.name}`,
      type: original.type,
      size: 1,
      variantOf: new Reference<File>(tables.File.name, original.id),
      scope: original.scope,
    });

  it('answers for a list exactly the files getFile answers one by one: a file of the caller’s own, a variant of a file they can read and a file a resolver vouches for, and neither a file nothing lets them read, a variant of one, nor an id with no row; a resolver that takes a list is asked once', async () => {
    const shared = await createOwnerFile('shared.png', 'image/png');
    const unshared = await createOwnerFile('unshared.png', 'image/png');
    const variantOfShared = await variantOf(shared);
    const variantOfUnshared = await variantOf(unshared);
    reachableFileIds.add(shared.id);
    testEnv.actAs(recipient);
    const own = await createOwnerFile('the-callers-own.png', 'image/png');
    const asked = [own.id, variantOfShared.id, shared.id, unshared.id, variantOfUnshared.id, 'no-such-file'];

    const oneByOne: string[] = [];
    for (const fileId of asked) {
      if (await new FileStorage().getFile(fileId)) {
        oneByOne.push(fileId);
      }
    }
    const readableAmong = async (fileIds: string[]): Promise<string[]> =>
      (await (new FileStorage() as unknown as FileStorageInternals).readableAmong(fileIds)).map((file) => file.id);

    expect(oneByOne).toEqual([own.id, variantOfShared.id, shared.id]);
    expect(await readableAmong(asked)).toEqual(oneByOne);
    // The variant alone: its original is not in the list, and is asked about all the same.
    expect(await readableAmong([variantOfUnshared.id, variantOfShared.id])).toEqual([variantOfShared.id]);

    // A resolver that takes a list is asked once, about the files that are neither the caller's own nor variants.
    const listsAsked: string[][] = [];
    const registered = objectCache()['@proteinjs/db-file/FileReachabilityResolver'];
    objectCache()['@proteinjs/db-file/FileReachabilityResolver'] = [
      {
        canReadViaReference: async () => {
          throw new Error('A resolver that takes a list was asked about one file');
        },
        readableViaReference: async (fileIds: string[]) => {
          listsAsked.push([...fileIds].sort());
          return fileIds.filter((fileId) => reachableFileIds.has(fileId));
        },
      },
    ];
    try {
      expect(await readableAmong(asked)).toEqual(oneByOne);
    } finally {
      objectCache()['@proteinjs/db-file/FileReachabilityResolver'] = registered;
    }
    expect(listsAsked).toEqual([[shared.id, unshared.id].sort()]);
  });

  it('a copy of the caller’s own is made only of a file their read answers: a file nothing lets them read and an id with no row are left out, with no error, and nothing is stored for either; and of what a copied file’s row names, only what that read answers too is copied with it', async () => {
    const driver = new ProxyDriver();
    testEnv.setDriver(driver);
    const shared = await createOwnerFile('shared-and-copied.png', 'image/png');
    const unshared = await createOwnerFile('unshared-and-not-copied.png', 'image/png');
    reachableFileIds.add(shared.id);
    // The shared file's row names two files: as its stage, a variant of it, which whoever reads the file can
    // read; and as its preview, a file the recipient cannot read.
    const stage = await variantOf(shared);
    driver.store.set(stage.id, rawBytes);
    await getDbAsSystem().update(tables.File, {
      id: shared.id,
      stage: new Reference<File>(tables.File.name, stage.id),
      preview: new Reference<File>(tables.File.name, unshared.id),
    });
    const rowsOf = async (user: User): Promise<File[]> =>
      await getDbAsSystem().query(
        tables.File,
        new QueryBuilderFactory()
          .getQueryBuilder(tables.File)
          .condition({ field: 'scope', operator: '=', value: user.id })
      );
    testEnv.actAs(recipient);
    const rowsBefore = (await rowsOf(recipient)).length;

    const leftOut = await new FileStorage().copyForCaller([unshared.id, 'no-such-file']);
    await (FileStorage as unknown as FileStorageStatics).firstStorings;

    expect(leftOut.size).toEqual(0);
    expect((await rowsOf(recipient)).length).toEqual(rowsBefore);
    expect(Array.from(driver.store.keys()).sort()).toEqual([shared.id, unshared.id, stage.id].sort());

    // Beside them, the file their read does answer is copied: the two are told apart by that read alone.
    const copied = await new FileStorage().copyForCaller([unshared.id, shared.id, 'no-such-file']);
    await (FileStorage as unknown as FileStorageStatics).firstStorings;
    expect(Array.from(copied.keys())).toEqual([shared.id]);
    const copy = (await getDbAsSystem().get(tables.File, { id: copied.get(shared.id)! }))!;
    expect(driver.store.has(copy.id)).toBe(true);
    // OF WHAT ITS ROW NAMES: the stage is copied with it and named on the copy; the preview is not, and the copy
    // names none. Nothing of the recipient's was made from the file they cannot read.
    const stageOfTheCopy = (await getDbAsSystem().get(tables.File, { id: copy.stage!._id! }))!;
    expect([stageOfTheCopy.scope, stageOfTheCopy.copiedFrom, stageOfTheCopy.variantOf?._id]).toEqual([
      recipient.id,
      stage.id,
      copy.id,
    ]);
    expect(copy.preview?._id ?? null).toBeNull();
    const madeFrom = (await rowsOf(recipient)).map((row) => row.copiedFrom).filter((from) => !!from);
    expect(madeFrom.sort()).toEqual([shared.id, stage.id].sort());
  });
});

describe('shared-content reachability — signed-URL serving', () => {
  const driver = new SignedUrlDriver();

  beforeAll(() => {
    testEnv.setDriver(driver);
  });

  it('302-redirects a vouched-for non-owner to a signed URL (the GCS prod shape)', async () => {
    const file = await createOwnerFile('shared-clip.mp4', 'video/mp4');
    reachableFileIds.add(file.id);

    testEnv.actAs(recipient);
    const response = await invokeRoute(file.id);

    expect(response.statusCode).toEqual(302);
    expect(response.redirectUrl).toEqual(`https://signed.test/blob/${file.id}?sig=test`);
  });

  it('404s an unreachable non-owner WITHOUT minting a signed URL (a signed URL is a bearer capability)', async () => {
    const file = await createOwnerFile('private-clip.mp4', 'video/mp4');
    const mintsBefore = driver.mintCount;

    testEnv.actAs(recipient);
    const response = await invokeRoute(file.id);

    expect(response.statusCode).toEqual(404);
    expect(response.redirectUrl).toBeUndefined();
    expect(driver.mintCount).toEqual(mintsBefore);
  });
});
