import { QueryBuilder, QueryBuilderFactory, Reference, getDbAsSystem } from '@proteinjs/db';
import { ScopedRecord, UserRepo, getScopedDb, getScopedDbAsSystem } from '@proteinjs/user';
import { File, FileTable } from './tables/FileTable';
import { tables } from './tables/tables';
import { FileStorageService, getFileStorageService } from './services/FileStorageService';
import { FileStorageDriver } from './FileStorageDriver';
import { FileReachabilityResolver, getFileReachabilityResolvers } from './FileReachabilityResolver';
import { FileCopyRefused, getFileCopyForOthers } from './FileCopyForOthers';
import {
  FILE_VARIANT_KINDS,
  FileVariant,
  FileVariantKind,
  FileVariantNotMade,
  getFileVariantMaker,
} from './FileVariantMaker';
import { Loadable, SourceRepository } from '@proteinjs/reflection';
import { Logger } from '@proteinjs/logger';
import { ServiceRefusal } from '@proteinjs/service';
import moment from 'moment';
import { DbFileStorageDriver } from './DbFileStorageDriver';
import { FileStorageError } from './FileStorageError';
import { OwedByteDeletes } from './OwedByteDeletes';

/**
 * What anyone but a file's owner is served of it: the id of the stored bytes, or, for a file whose
 * row is gone and that names no stored copy, the bytes themselves.
 */
type ServedToOthers = { fileId: string } | { bytes: Buffer };

/** Which try at storing the bytes still owed to a copy this is: each gives a copy up in its own cases (`FileStorage.storeOwedBytes`). */
type OwedBytesTry =
  | { by: 'the write that made the copy' }
  | { by: 'the delete of the file it was made from'; deleted: File }
  | { by: 'the sweep'; now: moment.Moment };

/** How one try at a copy's owed bytes ended, with the name of what was thrown where something was. */
type OwedBytesOutcome = { ended: 'stored' | 'still owed' | 'given up' | 'nothing owed'; errorName?: string };

/**
 * A convenience factory function so code using this is portable (can be used in server or browser).
 * @returns an instance of the `FileStorageService` when called from the browser, and an instance of `FileStorage` otherwise
 * */
export const getFileStorage = () =>
  typeof self === 'undefined' ? new FileStorage() : (getFileStorageService() as FileStorage);

/**
 * A convenience factory to provide a default `FileStorageDriver`
 */
export interface DefaultFileStorageDriverFactory extends Loadable {
  getDriver(): FileStorageDriver;
}

/**
 * A simple api for file storage.
 * File metadata is stored in the `FileTable`.
 * File data is stored by the `FileStorageDriver`.
 */
export class FileStorage implements FileStorageService {
  private static driver: FileStorageDriver;
  /** The read path's derivations running in this process, by file and kind — see {@link deriveOnce}. */
  private static derivations = new Map<string, Promise<string | undefined>>();
  /** The most ids one read names: a longer list is read in pieces, so no statement grows with the list it is asked about. */
  private static readonly IDS_PER_READ = 500;
  /**
   * The storing of bytes owed to copies that the writes of this process have started and nothing
   * waits for ({@link copyForCaller}): each write's copies are stored behind those of the write
   * before it, one file at a time, so the process holds one file's bytes for this however many
   * copies are owed.
   */
  private static firstStorings: Promise<void> = Promise.resolve();
  /** The copies whose owed bytes a try of this process is storing now, by the copy's id — see {@link storeOwedBytesOnce}. */
  private static storingOwedBytes = new Map<string, Promise<OwedBytesOutcome>>();

  public serviceMetadata = {
    auth: {
      allUsers: true,
    },
  };
  private logger = new Logger({ name: this.constructor.name });

  /**
   * The `FileStorageDriver` for this process — provided by the `DefaultFileStorageDriverFactory`
   * implementation, defaulting to the `DbFileStorageDriver`. One resolution for every byte
   * operation (`FileStorage` and `OwedByteDeletes`), so bytes always live and die in the
   * same store.
   */
  static getDriver(): FileStorageDriver {
    if (!FileStorage.driver) {
      const defaultDriverFactory = SourceRepository.get().object<DefaultFileStorageDriverFactory>(
        '@proteinjs/db-file/DefaultFileStorageDriverFactory'
      );
      if (defaultDriverFactory) {
        FileStorage.driver = defaultDriverFactory.getDriver();
      } else {
        new Logger({ name: 'FileStorage' }).info({
          message: `Defaulting to DbFileStorageDriver since no FileStorageDriver was provided`,
        });
        FileStorage.driver = new DbFileStorageDriver();
      }
    }

    return FileStorage.driver;
  }

  /**
   * Creates a new file record and its associated data chunks.
   * @param fileMetaData - The file metadata (name, type, size).
   * @param fileData - The file data as a string.
   * @returns The created file record.
   */
  async createFile(fileMetaData: Omit<File, keyof ScopedRecord>, fileData: string): Promise<File> {
    const db = getScopedDb();
    const file = await db.insert(tables.File, fileMetaData);
    await FileStorage.getDriver().createFile(file, fileData);
    return file;
  }

  /**
   * Retrieves the metadata of a given file — THE file-read access decision every serving path
   * derives from (`/file/:id`, signed-URL minting, the browser service).
   *
   * Three legs, cheapest first: the caller's own file resolves by the SCOPED read. When that
   * misses, the derived leg: a VARIANT the seam made (`File.variantOf`) is readable by whoever
   * can read its original — this same decision, asked of the original — so a variant derived
   * after the content was placed (no content row names it) is reachable by exactly the readers
   * of the file it was made from; one system point read decides whether the row is a variant at
   * all. Last, the shared-content leg asks the registered {@link FileReachabilityResolver}s
   * whether the caller can read a row that REFERENCES the file (a shared thought's media node) —
   * content access confers file access, through the content's own grant-filtered read, never by
   * widening file scope. No leg vouching means the miss stands. Reads only: writes/deletes stay
   * scoped.
   * @param fileId - The `id` of the file.
   * @returns The file metadata, or `undefined` when the caller can neither own nor reach it.
   */
  async getFile(fileId: string): Promise<File> {
    const db = getScopedDb();
    const file = await db.get(tables.File, { id: fileId });
    if (file) {
      return file;
    }

    const row = await getScopedDbAsSystem().get(tables.File, { id: fileId });
    if (!row) {
      return undefined as unknown as File;
    }
    if (row.variantOf?._id) {
      // A variant's reachability is its original's — the copy for others carries no `variantOf`,
      // so its own id stays nobody's but the owner's.
      return (await this.getFile(row.variantOf._id)) ? row : (undefined as unknown as File);
    }

    for (const resolver of getFileReachabilityResolvers()) {
      if (await resolver.canReadViaReference(fileId)) {
        // Reachability established through the caller's grant-filtered content read — the row
        // itself lives in the owner's scope, so it is served via system read.
        return row;
      }
    }

    return undefined as unknown as File;
  }

  /**
   * The variant of this kind of a file — the derived File the row names, or one made now, ONCE,
   * by the registered {@link FileVariantMaker} (the read path's door, behind
   * `GET /file/:id/variant/:kind`: a file made before the seam existed, or by a producer that did
   * not derive it, gets its variant on the first request from a surface that draws it; every
   * later request is served the same row without the maker). Server-only, like `getSignedUrl` —
   * the browser asks by URL, never by service call. Access is the original's ({@link getFile});
   * the variant is stored as the owner's own File whoever's read made it, carrying the original's
   * provenance ({@link FileTable.provenanceColumns}) and what its pixels are
   * ({@link FileTable.renditionColumns}), and is served like any File afterwards — with the same
   * non-owner copy rule.
   * @returns The variant's File row, or `undefined` when the caller cannot read the original, no
   *          maker is registered, the maker does not apply to this file for this kind, the
   *          maker could not make it of these bytes, or the file is a copy whose own bytes are
   *          still owed and that names no variant of this kind (the consumer then draws the
   *          original; the copy derives the variant from its own bytes once they are stored).
   */
  async getVariant(fileId: string, kind: FileVariantKind): Promise<File | undefined> {
    const file = await this.getFile(fileId);
    if (!file) {
      return undefined;
    }
    const named = file[kind]?._id;
    if (named) {
      return await getScopedDbAsSystem().get(tables.File, { id: named });
    }
    if (file.bytesNextTry) {
      // No bytes are stored under this copy's own id yet, so there is nothing of its own to derive from.
      return undefined;
    }
    const maker = getFileVariantMaker();
    if (!maker || !maker.appliesTo(file, kind)) {
      return undefined;
    }
    const variantId = await this.deriveOnce(file, kind);
    return variantId ? await getScopedDbAsSystem().get(tables.File, { id: variantId }) : undefined;
  }

  /**
   * Make and store every variant the registered maker applies to, with the original's bytes in
   * hand (the ingest's door — one decode of bytes just stored, never a re-read). Each is named on
   * the row and carries the original's provenance ({@link FileTable.provenanceColumns}) and what
   * its pixels are ({@link FileTable.renditionColumns}); a kind the maker does not apply to is left unset (the read path may derive it later if the maker's
   * rule changes). With no maker registered nothing is made.
   * @returns The caller's file row with each variant made here named on it (the row as the caller
   *          holds it, not a re-read — an unset column stays unset), and the variant Files made.
   */
  async deriveVariants(
    file: File,
    bytes: Buffer
  ): Promise<{ file: File; variants: Partial<Record<FileVariantKind, File>> }> {
    const maker = getFileVariantMaker();
    const variants: Partial<Record<FileVariantKind, File>> = {};
    const named: Partial<Pick<File, FileVariantKind>> = {};
    if (maker) {
      for (const kind of FILE_VARIANT_KINDS) {
        if (!file[kind]?._id && maker.appliesTo(file, kind)) {
          const variantId = await this.makeVariant(file, kind, bytes);
          variants[kind] = await getScopedDbAsSystem().get(tables.File, { id: variantId });
          named[kind] = new Reference<File>(tables.File.name, variantId);
        }
      }
    }
    return { file: { ...file, ...named }, variants };
  }

  /**
   * Retrieves the data chunks associated with a given file.
   *
   * Gated on the {@link getFile} row read — the same two-legged access decision every serving
   * path derives from (the caller's SCOPED read, else shared-content reachability), so bytes are
   * exactly as reachable as the row that names them. The gate lives here because this is the
   * browser-facing service boundary (`FileStorageService` is `allUsers`) and the driver byte ops
   * below are deliberately unscoped. Server-side doors that make their OWN documented access
   * decision (an attachment door keyed by a record's linkage, say) serve through
   * {@link getAuthorizedFileData} — the same owner-or-copy bytes, without this gate.
   *
   * WHICH bytes: the owner's read serves the original; anyone else's — a read that reached the
   * file through the shared-content leg — serves the {@link FileCopyForOthers} copy
   * ({@link servedFileId}): the same substitution `getSignedUrl` makes, so the proxy route, the
   * signed-URL route and every server-side reader of this door agree.
   * @param fileId - The `id` of the file.
   * @returns The file data as a single string.
   * @throws ServiceRefusal (404, `File not found`) when the file row does not exist or is not
   *         readable by the caller, and when the caller is not the owner and no copy can be made
   *         ({@link servedFileId}) — ONE answer for all three ({@link notFound}), so no door tells
   *         a missing file from one this caller may not have.
   */
  async getFileData(fileId: string): Promise<string> {
    const file = await this.getFile(fileId);
    if (!file) {
      throw FileStorage.notFound();
    }

    return await FileStorage.getDriver().getFileData(await this.servedFileId(file));
  }

  /**
   * The bytes THIS caller is served for a file a server-side door has ALREADY decided the caller
   * may read, by its own documented rule (an attachment door keyed by a record's linkage, say —
   * a read neither the caller's scope nor a {@link FileReachabilityResolver} would open). The
   * door vouches for access; this decides WHICH bytes, exactly as {@link getFileData} does: the
   * original for the file's owner, the {@link FileCopyForOthers} copy for anyone else — the same
   * copy, made once and named on the row, that every other door serves them. Server-only (not
   * part of the browser-facing `FileStorageService`), so the rule that opens the file stays the
   * door's.
   * @param file - The file's row, as the door read it (its `scope` names the owner).
   * @returns The file data as a single string.
   * @throws ServiceRefusal (404) when the caller is not the owner and no copy can be made — the same
   *         refusal every door gives ({@link servedFileId}).
   */
  async getAuthorizedFileData(file: File): Promise<string> {
    return await FileStorage.getDriver().getFileData(await this.servedFileId(file));
  }

  /**
   * Mint a short-lived, read-only URL for the file's bytes (server-only; not part of the
   * browser-facing `FileStorageService`). A signed URL is a bearer capability, so minting
   * verifies the caller can read the file row (the two-legged {@link getFile} read — own scope
   * or shared-content reachability) before signing — and signs the bytes THAT caller is served:
   * the original for the owner, the {@link FileCopyForOthers} copy for anyone else.
   * @param fileId - The `id` of the file.
   * @param options.ttlMs - How long the URL stays valid; the driver applies its default when omitted.
   * @returns The signed URL, or `undefined` when the driver has no external URL space
   *          (`DbFileStorageDriver`) — the caller then serves bytes through the proxy route.
   * @throws ServiceRefusal (404, `File not found`) when the file row does not exist or is not
   *         readable by the caller, and when the caller is not the owner and no copy can be made —
   *         the one answer {@link getFileData} gives ({@link notFound}).
   */
  async getSignedUrl(fileId: string, options?: { ttlMs?: number }): Promise<string | undefined> {
    const file = await this.getFile(fileId);
    if (!file) {
      throw FileStorage.notFound();
    }

    const driver = FileStorage.getDriver();
    if (!driver.getSignedUrl) {
      return undefined;
    }

    return await driver.getSignedUrl(await this.servedFileId(file), options);
  }

  /**
   * A copy of the caller's own of each of `fileIds` that is another user's file and that the
   * caller can read (server-only; not part of the browser-facing `FileStorageService`). Content
   * that comes to name another user's file in something of the caller's own asks for one, so that
   * what the caller holds no longer depends on the other user keeping that file.
   *
   * WHOSE COPY. The caller's: the user in the session, read here. The call takes no user, so it
   * cannot be asked to write in anyone else's name.
   *
   * WHICH FILES ARE COPIED, in this order:
   * 1. A file that is the caller's own is left out. A user's own file is never copied.
   * 2. A file the caller already holds a copy of is answered with that copy ({@link ownCopiesOf}),
   *    and nothing is read of the file it was made from. So a file asked for again, also after it
   *    has been deleted, is answered with the same copy.
   * 3. For the rest, THE CALLER'S OWN READ DECIDES, and nothing else opens a file to a copy: the
   *    three checks of {@link getFile}, asked once for the list ({@link readableAmong}). A file
   *    with no row, and a file the caller cannot read, are left out, with no error and nothing
   *    that says which of the two it was.
   * 4. A file that is itself a copy is answered with a copy the caller already holds of the file
   *    it was made from: the bytes are the same.
   * 5. Every other file is copied: a new row in the caller's scope with the file's name, type,
   *    dimensions and duration, its provenance and what its pixels are ({@link carriedFrom}), no
   *    content hash and no copy for others. The preview and the stage variant that the file's row
   *    names are copied the same way, each named on the new row as the file's own are named on
   *    it, WHERE THE CALLER'S OWN READ ANSWERS THEM TOO: the same decision, asked of what the rows
   *    name. A variant the library made of a file is readable by whoever reads that file, so it is
   *    copied with it; a file a row merely names as its preview is copied only where the caller
   *    can read that file. A file of the list that is the preview or the stage variant of another
   *    file of the list is answered with that file's new one, and is not copied a second time.
   *
   * WHICH BYTES. Never the original's: the bytes anyone but the file's owner is served
   * ({@link servedToOthers}), which is what the caller could read. They are not stored here. A new
   * row is written with `copiedFrom`, the file its bytes come from, and `bytesNextTry`: its bytes
   * are owed. Until they are stored every door serves the copy through the file it was made from
   * ({@link servedFileId}), so the copy can be shown from the moment its row is committed. A copy
   * of a file whose own bytes are still owed is made from the file that one was made from, so no
   * file is ever served through two. That file's row is read in this same decision: where it is
   * gone, its delete is finishing the copies owed from it without this one, so no copy is made
   * and the asked file is left out. The caller still reads it where it is, and can ask again.
   *
   * WHEN THE BYTES ARE STORED. Inside a transaction the rows ride it: they commit with whatever
   * names them, or not at all. Once the write is durable, the storing is started and not waited
   * for ({@link startStoring}); the delete of a file first stores the bytes of the copies still
   * owed from it ({@link finishCopiesOwedFrom}); and the sweep stores what both left
   * ({@link finishCopiesDue}).
   * @returns For each file that was copied or of which the caller already held a copy, the id of
   *          the caller's copy, keyed by the file's id. A file that is left out has no entry.
   */
  async copyForCaller(fileIds: string[]): Promise<Map<string, string>> {
    const copies = new Map<string, string>();
    const caller = new UserRepo().getUser().id;
    const asked = Array.from(new Set(fileIds.filter((fileId) => typeof fileId === 'string' && !!fileId)));
    if (!caller || asked.length === 0) {
      return copies;
    }

    const own = new Set((await this.ownAmong(asked)).map((file) => file.id));
    const notOwn = asked.filter((fileId) => !own.has(fileId));
    (await this.ownCopiesOf(notOwn)).forEach((copyId, fileId) => copies.set(fileId, copyId));

    // ONE decision of what the caller can read, for the files asked about and then for what their rows name.
    const decided = new Map<string, File | undefined>();
    const readable = await this.readableAmong(
      notOwn.filter((fileId) => !copies.has(fileId)),
      decided
    );
    const copiesThemselves = readable.filter((file) => !!file.copiedFrom);
    const ofWhatTheyWereMadeFrom = await this.ownCopiesOf(copiesThemselves.map((file) => file.copiedFrom!));
    for (const file of copiesThemselves) {
      const copyId = ofWhatTheyWereMadeFrom.get(file.copiedFrom!);
      if (copyId) {
        copies.set(file.id, copyId);
      }
    }

    const made = await this.rowsOfNewCopies(
      readable.filter((file) => !copies.has(file.id)),
      caller,
      decided
    );
    if (made.rows.length === 0) {
      return copies;
    }
    made.copyOf.forEach((copyId, fileId) => copies.set(fileId, copyId));
    const system = getDbAsSystem<File>();
    await system.insertMany(tables.File, made.rows);
    const copyIds = made.rows.map((row) => row.id);
    await system.runAfterCommit(() => this.startStoring(copyIds));
    return copies;
  }

  /**
   * The copies the caller already holds of `fileIds`: the caller's own files that were made from
   * them ({@link copyForCaller}), read in the caller's own scope by the id of the file each was
   * made from (server-only; not part of the browser-facing `FileStorageService`). It reads nothing
   * of the files asked about, makes nothing, and takes no user: the caller is the user in the
   * session. A copy keeps answering after the file it was made from is deleted. It stops once its
   * user writes new bytes to it, and once it is given up ({@link giveUp}): a row with no bytes
   * answers for no file. Where the caller holds more than one copy of a file, the oldest.
   * @returns The id of the caller's copy, keyed by the id of the file it was made from. A file the
   *          caller holds no copy of has no entry.
   */
  async ownCopiesOf(fileIds: string[]): Promise<Map<string, string>> {
    const copies = new Map<string, string>();
    const asked = fileIds.filter((fileId) => typeof fileId === 'string' && !!fileId);
    if (!new UserRepo().getUser().id || asked.length === 0) {
      return copies;
    }

    const db = getScopedDb();
    for (const ids of this.inReads(asked)) {
      const made = await db.query(tables.File, this.filesWhere('copiedFrom', ids).sort([{ field: 'created' }]));
      for (const copy of made) {
        if (copy.copiedFrom && !copies.has(copy.copiedFrom)) {
          copies.set(copy.copiedFrom, copy.id);
        }
      }
    }
    return copies;
  }

  /**
   * Stores the bytes of every copy that is still owed them from `deletedFiles`, rows that are
   * durably deleted and whose bytes and derived Files are still stored (server-only: the step of
   * `FileStorageTableWatcher` that follows a durable delete calls it first, before anything of the
   * deleted files goes). The copies are any user's, read as the system in one read by the index on
   * the file a copy was made from, whatever the size of the table, and stored one at a time.
   *
   * The deleted rows are in hand, so what each names is used: its copy for others where it names
   * one, and where it names none the maker's bytes of the file's own, which then go to the copies
   * alone. Nothing is made at a delete: only rows that already stand get their bytes.
   *
   * A copy this step cannot finish is given up here: after the step the file it was made from has
   * no row and no bytes, so nothing can store it later.
   */
  async finishCopiesOwedFrom(deletedFiles: File[]): Promise<void> {
    const deleted = new Map(deletedFiles.map((file) => [file.id, file] as [string, File]));
    const system = getDbAsSystem<File>();
    const outcomes: OwedBytesOutcome[] = [];
    for (const ids of this.inReads(Array.from(deleted.keys()))) {
      const owed = await system.query(
        tables.File,
        this.filesWhere('copiedFrom', ids).condition({ field: 'bytesNextTry', operator: 'IS NOT NULL' })
      );
      for (const copy of owed) {
        outcomes.push(
          await this.storeOwedBytesOnce(copy.id, {
            by: 'the delete of the file it was made from',
            deleted: deleted.get(copy.copiedFrom!)!,
          })
        );
      }
    }
    this.logOwedBytes('at the delete of the files they were made from', outcomes);
  }

  /**
   * One round of the sweep for the copies whose bytes are still owed: every copy whose date is
   * due is read as the system, by the index on the date, its date is moved on, and then its bytes
   * are tried, one copy at a time (server-only: `OwedByteDeleteSweep` calls it on its clock, on
   * every server; an application that runs no startup tasks calls it on a clock of its own).
   *
   * A copy's first date is one sweep period after it is made, so a round never tries a copy that
   * the write that made it is still storing. The dates are moved before anything is tried, as the
   * sweep of owed byte deletes moves its own: a copy less than a day old is due again one period
   * later, an older one a day later, and the first process to read a copy takes it out of every
   * other process's rounds until then.
   *
   * WHEN A COPY IS GIVEN UP ({@link storeOwedBytes}): its date is emptied and it has no bytes. In
   * a run where nothing fails a round reads no row.
   * @param now The time the dates are read against: the clock's, unless a caller gives another.
   */
  async finishCopiesDue(now: moment.Moment = moment()): Promise<void> {
    const system = getDbAsSystem<File>();
    const due = await system.query(
      tables.File,
      new QueryBuilderFactory()
        .getQueryBuilder(tables.File)
        .condition({ field: 'bytesNextTry', operator: '<=', value: now })
    );
    if (due.length === 0) {
      return;
    }

    const old = due.filter((copy) => this.isADayOld(copy, now));
    const young = due.filter((copy) => !this.isADayOld(copy, now));
    await this.moveBytesNextTry(young, now.clone().add(OwedByteDeletes.SWEEP_PERIOD_MINUTES, 'minutes'));
    await this.moveBytesNextTry(old, now.clone().add(OwedByteDeletes.OLD_AFTER_HOURS, 'hours'));

    const outcomes: OwedBytesOutcome[] = [];
    for (const copy of due) {
      outcomes.push(await this.storeOwedBytesOnce(copy.id, { by: 'the sweep', now }));
    }
    this.logOwedBytes('by the sweep', outcomes);
  }

  /**
   * Updates the data chunks associated with a given file.
   *
   * Gated on the caller's SCOPED row read — owner scope is the write grant on ScopedRecords
   * (the same authorization a scoped row update enforces). Deliberately STRICTER than
   * {@link getFileData}: the {@link FileReachabilityResolver} leg widens READS only, so a
   * share recipient who can read the bytes still cannot write them.
   *
   * New bytes make every derived File stale — the copy others were served, the preview, the
   * stage variant: each is dropped here — the row forgets it, then its row goes (and, through the
   * delete watcher, its bytes and any derived File of its own) — and the next read that wants one
   * makes a fresh one.
   *
   * New bytes make a copy ({@link copyForCaller}) a file of its own: the row forgets what it was
   * made from, so it no longer answers as its user's copy of that file, and it is owed no bytes any
   * more, so nothing later stores that file's bytes over the new ones. A copy whose bytes were
   * still owed has none stored under its own id, and the new bytes are stored as its first.
   * @param fileId - The `id` of the file.
   * @param data - The new data string to replace the existing data.
   * @throws When the file row does not exist or is not writable by the caller — the same named
   *         miss either way, so existence is not leaked to unauthorized callers.
   */
  async updateFileData(fileId: string, data: string): Promise<void> {
    const db = getScopedDb();
    const file = await db.get(tables.File, { id: fileId });
    if (!file) {
      throw new Error(`File not found: ${fileId}`);
    }

    if (file.copiedFrom || file.bytesNextTry) {
      // As system: neither column is open to a user's own write.
      await getDbAsSystem<File>().update(tables.File, { id: file.id, copiedFrom: null, bytesNextTry: null });
    }
    if (file.bytesNextTry) {
      await FileStorage.getDriver().createFile(file, data);
    } else {
      await FileStorage.getDriver().updateFileData(fileId, data);
    }
    await this.dropDerivedFiles(file);
  }

  /**
   * Updates the metadata of a given file.
   * @param file - The updated file to persist.
   */
  async updateFile(file: Omit<File, keyof ScopedRecord>): Promise<void> {
    const db = getScopedDb();
    await db.update(tables.File, file);

    const driver = FileStorage.getDriver();
    if (driver.updateFile) {
      await driver.updateFile(file as File);
    }
  }

  /**
   * Deletes a file, the derived Files its row names and its data.
   * The derived Files (`FileTable.derivedFileColumns`) and the file data are deleted by the
   * `FileStorageTableWatcher` once the row's delete is durable — the watcher is told of every
   * file-row delete path (this one, a cascade from a table that references a file, system
   * sweeps), so both go with the row no matter where the delete originates, and stay with a row
   * whose delete is refused or rolled back. Inside a transaction the derived Files' rows are
   * therefore still there until it commits. Bytes the store refuses to delete then, or that a
   * stopped process left, are written down as owed and deleted later by a sweep
   * (`OwedByteDeletes`); a derived File whose delete fails then is logged by id and stays stored.
   * @param fileId - The `id` of the file to delete.
   */
  async deleteFile(fileId: string): Promise<void> {
    const db = getScopedDb();
    await db.delete(tables.File, { id: fileId });
  }

  /**
   * The id whose bytes this caller is served: the file's own for its owner, or for a file with
   * no maker (or one the maker does not apply to); otherwise the {@link FileCopyForOthers} copy —
   * the one already named on the row, or made now, once, and named for every later read.
   *
   * ONE REFUSAL, EVERY DOOR: when no copy can be made (the seam's {@link FileCopyRefused}), the file
   * is served to no one but its owner, so to this caller it is not there — a
   * `ServiceRefusal(404, 'File not found')`, thrown here so the browser service, `GET /file/:id` in
   * both its shapes and the server-side door answer the same by construction: the service router
   * answers 404 `{ error: 'File not found' }`, the executor logs one WARN (a refusal, never a
   * failure), the route answers `404 File not found` — the same answer, at every door, as a row the
   * caller cannot read ({@link notFound}). The refusal carries no reason, file id or owner: the
   * maker's reason is the server's, logged here in one WARN, so nothing a caller reads tells a
   * refused copy from a file that is not there.
   *
   * A COPY WHOSE BYTES ARE STILL OWED ({@link copyForCaller}) is asked about first: no bytes are
   * stored under its own id yet. It is served, whoever asks, its owner included, what anyone but
   * the owner is served of the file it was made from, the same bytes it will hold. Where that
   * file's row is gone the copy is not there, in the words above.
   */
  private async servedFileId(file: File): Promise<string> {
    let servedOf = file;
    if (file.bytesNextTry) {
      const madeFrom = file.copiedFrom
        ? await getDbAsSystem<File>().get(tables.File, { id: file.copiedFrom })
        : undefined;
      if (!madeFrom) {
        throw FileStorage.notFound();
      }
      servedOf = madeFrom;
    } else if (this.ownedByCaller(file)) {
      return file.id;
    }

    try {
      return (await this.servedToOthers(servedOf)).fileId;
    } catch (error) {
      if (FileCopyRefused.is(error)) {
        this.logger.warn({
          message: 'No copy of a file can be made for anyone but its owner; refused as not found',
          obj: { fileId: error.fileId, reason: error.reason },
        });
        throw FileStorage.notFound();
      }
      throw error;
    }
  }

  /**
   * WHAT ANYONE BUT A FILE'S OWNER IS SERVED OF IT, decided from the file's row in this one place:
   * the {@link FileCopyForOthers} copy the row names; the file's own bytes where no maker is
   * registered or the maker does not apply to it; otherwise the copy, made now, once, and named on
   * the row for every later read ({@link makeCopyForOthers}). Its askers: a read by anyone but the
   * owner, a read of a copy whose bytes are still owed, and the storing of those bytes
   * ({@link storeOwedBytes}). So a copy of a file is given what its reader was served, and never
   * the original where a maker applies.
   *
   * `rowIsGone` says the row is durably deleted and what it names is still stored (the step that
   * follows a delete). Nothing is then made or named: where the row names no copy and the maker
   * applies, the maker's bytes of the file's own are answered themselves, and are stored nowhere
   * by this method.
   * @throws FileCopyRefused when the maker could not make the copy: the file is its owner's alone.
   */
  private async servedToOthers(file: File): Promise<{ fileId: string }>;
  private async servedToOthers(file: File, rowIsGone: true): Promise<ServedToOthers>;
  private async servedToOthers(file: File, rowIsGone?: true): Promise<ServedToOthers> {
    if (file.copyForOthers?._id) {
      return { fileId: file.copyForOthers._id };
    }
    const maker = getFileCopyForOthers();
    if (!maker || !maker.appliesTo(file)) {
      return { fileId: file.id };
    }
    if (!rowIsGone) {
      return { fileId: await this.makeCopyForOthers(file) };
    }

    const original = Buffer.from(await FileStorage.getDriver().getFileData(file.id), 'base64');
    try {
      return { bytes: await maker.make(file, original) };
    } catch (cause) {
      // The maker's contract: a throw means no copy can be made — the file is the owner's alone.
      throw new FileCopyRefused(file.id, cause);
    }
  }

  /**
   * Whether the caller is the file's owner — the row's `scope` is the owner (the scoped read
   * {@link getFile} makes first is exactly `scope = the caller`), so a row {@link getFile} handed
   * back whose scope is someone else's was reached through the shared-content leg. A row with no
   * owner recorded serves as itself: there is no one to withhold it from.
   */
  private ownedByCaller(file: File): boolean {
    return !file.scope || file.scope === new UserRepo().getUser().id;
  }

  /**
   * Makes the copy (the maker's bytes, from the original's), stores it as a File in the owner's
   * scope — the original's name, type, dimensions, provenance and what its pixels are
   * ({@link carriedFrom}) on it — and names it on the original's row. Two non-owners reading at once may both get here:
   * the row's word wins — decided in ONE transaction (the read of the row and the write of its
   * word together, so racing writers are serialized and the loser's transaction, retried, finds
   * the winner named) — and a copy that lost is deleted after the commit, the first is served.
   */
  private async makeCopyForOthers(file: File): Promise<string> {
    const maker = getFileCopyForOthers()!;
    const driver = FileStorage.getDriver();
    const original = Buffer.from(await driver.getFileData(file.id), 'base64');
    let copyBytes: Buffer;
    try {
      copyBytes = await maker.make(file, original);
    } catch (cause) {
      // The maker's contract: a throw means no copy can be made — the file is the owner's alone.
      throw new FileCopyRefused(file.id, cause);
    }
    // As system, in the OWNER's scope: the copy is the owner's file (their storage, their purge).
    const system = getDbAsSystem();
    const copy = await system.insert(tables.File, {
      ...this.sameFileAs(file),
      size: copyBytes.length,
      scope: file.scope,
    });
    await driver.createFile(copy, copyBytes.toString('base64'));

    const named = await system.runTransaction(async () => {
      const current = await system.get(tables.File, { id: file.id });
      if (current?.copyForOthers?._id) {
        return current.copyForOthers._id;
      }
      await system.update(tables.File, { id: file.id, copyForOthers: new Reference<File>(tables.File.name, copy.id) });
      return copy.id;
    });
    if (named !== copy.id) {
      // The copy that lost goes: its row here, its bytes once that delete is durable (the delete watcher).
      await system.delete(tables.File, { id: copy.id });
    }
    return named;
  }

  /**
   * The read path's derivation, ONCE per file and kind at a time in this process: the readers
   * that ask for the same absent variant while one derives (a shared document opened by many on
   * one tick — every face asks the same URL) wait for that derivation's answer instead of each
   * reading the original, encoding it and storing an object the row's word would then discard.
   * Across processes the row's word in one transaction ({@link makeVariant}) still decides: this
   * bounds the cost, that bounds the outcome. A maker that cannot make the variant of these
   * bytes (a picture its decoder cannot read) answers `undefined` — nothing is stored, the reader
   * draws the file itself, the next reader asks again — said in the log, never as a failed read;
   * any other failure (the store, the database) is the reader's as it would be for any File.
   */
  private deriveOnce(file: File, kind: FileVariantKind): Promise<string | undefined> {
    const key = `${file.id}:${kind}`;
    const running = FileStorage.derivations.get(key);
    if (running) {
      return running;
    }
    const derivation = (async () => {
      const original = Buffer.from(await FileStorage.getDriver().getFileData(file.id), 'base64');
      try {
        return await this.makeVariant(file, kind, original);
      } catch (error) {
        if (!FileVariantNotMade.is(error)) {
          throw error;
        }
        new Logger({ name: 'FileStorage' }).warn({
          message: `No ${kind} variant could be made of file ${file.id}; the file itself is served`,
          obj: { reason: error.reason },
        });
        return undefined;
      }
    })().finally(() => FileStorage.derivations.delete(key));
    FileStorage.derivations.set(key, derivation);
    return derivation;
  }

  /**
   * Makes the variant (the maker's answer from the original's bytes), stores it as a File in the
   * OWNER's scope naming its original and carrying the original's provenance and what its pixels
   * are ({@link carriedFrom} — the maker answers the bytes, their type and their dimensions, never
   * where they came from nor whether they are see-through: a rendition keeps the picture's alpha),
   * and names it on the original's row. Two readers may derive
   * the same kind at once: the row's word wins — decided in ONE transaction, exactly as the copy
   * for others is named — and the variant that lost is deleted after the commit. The maker's own
   * failure (it could not make the variant of these bytes) is thrown as {@link FileVariantNotMade}
   * with the maker's reason, so the doors can tell it from a failure of the store or the database;
   * nothing is stored on it.
   * @returns The id of the variant the row names.
   */
  private async makeVariant(file: File, kind: FileVariantKind, bytes: Buffer): Promise<string> {
    const maker = getFileVariantMaker()!;
    const driver = FileStorage.getDriver();
    let made: FileVariant;
    try {
      made = await maker.make(file, bytes, kind);
    } catch (cause) {
      // The maker's contract: a throw means no variant can be made of these bytes.
      throw new FileVariantNotMade(file.id, kind, cause);
    }
    // As system, in the OWNER's scope: the variant is the owner's file (their storage, their purge).
    const system = getDbAsSystem();
    const variant = await system.insert(tables.File, {
      name: `(${kind}) ${file.name}`,
      type: made.type,
      size: made.bytes.length,
      ...(made.width !== undefined ? { width: made.width } : {}),
      ...(made.height !== undefined ? { height: made.height } : {}),
      ...this.carriedFrom(file),
      variantOf: new Reference<File>(tables.File.name, file.id),
      scope: file.scope,
    });
    await driver.createFile(variant, made.bytes.toString('base64'));

    const named = await system.runTransaction(async () => {
      const current = await system.get(tables.File, { id: file.id });
      if (current?.[kind]?._id) {
        return current[kind]!._id!;
      }
      await system.update(tables.File, { id: file.id, [kind]: new Reference<File>(tables.File.name, variant.id) });
      return variant.id;
    });
    if (named !== variant.id) {
      // The variant that lost goes: its row here, its bytes once that delete is durable (the delete watcher).
      await system.delete(tables.File, { id: variant.id });
    }
    return named;
  }

  /**
   * The row forgets each derived File first (nothing serves a copy or a variant the row no longer
   * names), then their rows go — the bytes with them, through the delete watcher: every column
   * the table lists as naming a derived File (`FileTable.derivedFileColumns`), one rule.
   */
  private async dropDerivedFiles(file: File): Promise<void> {
    const stale = FileTable.derivedFileColumns.filter((seat) => !!file[seat]?._id);
    if (stale.length === 0) {
      return;
    }
    const system = getDbAsSystem();
    const forgotten: Partial<File> & { id: string } = { id: file.id };
    for (const seat of stale) {
      forgotten[seat] = null;
    }
    await system.update(tables.File, forgotten);
    for (const seat of stale) {
      await system.delete(tables.File, { id: file[seat]!._id! });
    }
  }

  /**
   * What a derived File carries from the row it was made from, column for column as the table
   * names them: the original's provenance ({@link FileTable.provenanceColumns}) — a rendition of
   * the bytes came to exist the way the bytes did, from where they did, under the rights they
   * carry — and what the picture's pixels are ({@link FileTable.renditionColumns}) — a rendition
   * of a see-through picture is see-through. Only what the row holds is copied, so a row with
   * none derives rows with none — nothing is invented. A row that is itself derived already
   * carries its original's, so a derivation of it carries the same. THE one place a derived row's
   * carried columns are decided: the maker answers the rendition's own (bytes, type, dimensions).
   */
  private carriedFrom(file: File): Partial<File> {
    const carried: Partial<File> = {};
    for (const column of [...FileTable.provenanceColumns, ...FileTable.renditionColumns]) {
      const value = file[column];
      if (value !== undefined && value !== null) {
        Object.assign(carried, { [column]: value });
      }
    }
    return carried;
  }

  /**
   * The rows of the caller's new copies of `files`, not yet written, and which file each answers
   * for ({@link copyForCaller}). Each row is keyed before the write, so a copy can name the copies
   * of its file's preview and stage variant, and they can name it.
   *
   * A file of the list is copied with the preview and the stage variant its row names, where the
   * caller can read them: each is a row of the list where it is in it, and is put to the caller's
   * own read where it is not ({@link readableAmong}, in the decision `decided` that answered the
   * list, so a file that decision has answered is not asked about again). What a row names is
   * never copied because the row names it: the caller's own read is the one way into a copy. A
   * file of the caller's own that a row names is not copied either. Such a copy names the file's
   * copy as its original only where
   * the variant named the file as its own, so no copy ever names another user's file as its
   * original. A file that another file of the list names is copied once, as that file's, and is
   * its answer; it is copied by itself only where no file of the list was copied with it.
   */
  private async rowsOfNewCopies(
    files: File[],
    caller: string,
    decided: Map<string, File | undefined>
  ): Promise<{ rows: File[]; copyOf: Map<string, string> }> {
    const rows: File[] = [];
    const copyOf = new Map<string, string>();
    if (files.length === 0) {
      return { rows, copyOf };
    }

    const inTheList = new Map(files.map((file) => [file.id, file] as [string, File]));
    const namedIds: string[] = [];
    for (const file of files) {
      for (const kind of FILE_VARIANT_KINDS) {
        const namedId = file[kind]?._id;
        if (namedId) {
          namedIds.push(namedId);
        }
      }
    }
    const named = new Map(inTheList);
    const readableNamed = await this.readableAmong(
      namedIds.filter((namedId) => !inTheList.has(namedId)),
      decided
    );
    for (const row of readableNamed) {
      if (row.scope !== caller) {
        named.set(row.id, row);
      }
    }

    // A COPY OF A COPY WHOSE OWN BYTES ARE STILL OWED is recorded as made from the file that copy
    // was made from ({@link madeFrom}), and this decision has read no row of that file. It is read
    // here, as system, inside the write's own transaction where there is one, as the row of a file
    // that is copied directly was read: so the database orders this write against a delete of that
    // file. Where its row is gone, the step that follows its delete has already read the copies
    // owed from it, without this one, and nothing could ever store the new copy. It is not made.
    const madeFromAnother: string[] = [];
    named.forEach((file) => {
      if (this.madeFrom(file) !== file.id) {
        madeFromAnother.push(this.madeFrom(file));
      }
    });
    const standing = new Set((await this.rowsAsSystem(madeFromAnother)).map((row) => row.id));
    const canBeStored = (file: File) => this.madeFrom(file) === file.id || standing.has(this.madeFrom(file));

    // A copy's bytes are first due one sweep period on: the sweep never tries a copy its own write is still storing.
    const firstTry = moment().add(OwedByteDeletes.SWEEP_PERIOD_MINUTES, 'minutes');
    const copyWithWhatItNames = async (file: File): Promise<void> => {
      const copy = await this.rowOfANewCopy(file, caller, firstTry);
      for (const kind of FILE_VARIANT_KINDS) {
        const variant = named.get(file[kind]?._id ?? '');
        if (!variant || variant.id === file.id || !canBeStored(variant)) {
          continue;
        }
        const variantCopy = await this.rowOfANewCopy(variant, caller, firstTry);
        if (variant.variantOf?._id === file.id) {
          variantCopy.variantOf = new Reference<File>(tables.File.name, copy.id);
        }
        copy[kind] = new Reference<File>(tables.File.name, variantCopy.id);
        rows.push(variantCopy);
        if (inTheList.has(variant.id) && !copyOf.has(variant.id)) {
          copyOf.set(variant.id, variantCopy.id);
        }
      }
      rows.push(copy);
      copyOf.set(file.id, copy.id);
    };

    // The files no file of the list names first, each with what it names; then whatever that left unanswered.
    const namedByAFileOfTheList = new Set(namedIds);
    for (const file of files) {
      if (!namedByAFileOfTheList.has(file.id) && canBeStored(file)) {
        await copyWithWhatItNames(file);
      }
    }
    for (const file of files) {
      if (!copyOf.has(file.id) && canBeStored(file)) {
        await copyWithWhatItNames(file);
      }
    }
    return { rows, copyOf };
  }

  /**
   * The row of a new copy of `file` in the caller's scope: its name, type, size, dimensions and
   * duration, its provenance and what its pixels are ({@link carriedFrom}), and the two columns of
   * a copy whose bytes are owed. No content hash (it is not the same bytes as the original's), no
   * copy for others and no variant: the caller names those. A copy of a file whose own bytes are
   * still owed is made from the file that one was made from, so no file is served through two.
   */
  private async rowOfANewCopy(file: File, caller: string, firstTry: moment.Moment): Promise<File> {
    const newId = tables.File.columns.id.options?.defaultValue;
    if (!newId) {
      throw new Error(`The ${tables.File.name} table's id column issues no id: a row cannot be keyed before its write`);
    }
    return {
      id: await newId(tables.File, {}),
      ...this.sameFileAs(file),
      size: file.size,
      copiedFrom: this.madeFrom(file),
      bytesNextTry: firstTry,
      scope: caller,
    } as File;
  }

  /**
   * The file a new copy of `file` is recorded as made from, the file its bytes will come from:
   * `file` itself, or, where `file` is a copy whose own bytes are still owed, the file that one
   * was made from, so no file is ever served through two.
   */
  private madeFrom(file: File): string {
    return file.bytesNextTry && file.copiedFrom ? file.copiedFrom : file.id;
  }

  /**
   * What a row that is the same file as `file` to whoever is served it says of that file: its
   * name, its type, its dimensions and its duration, and what every derived File carries
   * ({@link carriedFrom}). The copy for others ({@link makeCopyForOthers}) and a user's own copy
   * ({@link rowOfANewCopy}) are both such rows, so both spread this and add only their own columns:
   * their size, their scope, and for a copy whose bytes are owed its two columns. A column added
   * here reaches both. A variant is not such a row: its type and its dimensions are its maker's.
   */
  private sameFileAs(file: File): Pick<File, 'name' | 'type'> & Partial<File> {
    return {
      name: file.name,
      type: file.type,
      ...(file.width !== undefined && file.width !== null ? { width: file.width } : {}),
      ...(file.height !== undefined && file.height !== null ? { height: file.height } : {}),
      ...(file.durationMs !== undefined && file.durationMs !== null ? { durationMs: file.durationMs } : {}),
      ...this.carriedFrom(file),
    };
  }

  /**
   * Starts the storing of the bytes owed to these new copies and does not wait for it: the write
   * that made them is durable, and its caller is answered without it. The copies are stored one at
   * a time, behind those of the writes before this one ({@link firstStorings}). Whatever this
   * leaves, a failure or a process that stops, the sweep finishes ({@link finishCopiesDue}).
   *
   * One write's storing never ends the next write's: a try answers how it ended and throws nothing,
   * and anything thrown beside the tries is caught here, in one error line that holds the NAME of
   * what was thrown, so the storing behind this one still runs.
   */
  private startStoring(copyIds: string[]): void {
    FileStorage.firstStorings = FileStorage.firstStorings
      .then(async () => {
        const outcomes: OwedBytesOutcome[] = [];
        for (const copyId of copyIds) {
          outcomes.push(await this.storeOwedBytesOnce(copyId, { by: 'the write that made the copy' }));
        }
        this.logOwedBytes('after the write that made them', outcomes);
      })
      .catch((error: unknown) => {
        this.logger.error({
          message: 'The storing of bytes owed to copies of files stopped after the write that made them',
          obj: { copies: copyIds.length, errorName: this.nameOf(error) },
        });
      });
  }

  /**
   * One try at a copy's owed bytes at a time in this process: a try that finds another storing the
   * same copy (the write that made it, and the delete of the file it was made from a moment later)
   * waits for that one and then looks at the row again, instead of storing the same bytes beside it.
   */
  private storeOwedBytesOnce(copyId: string, attempt: OwedBytesTry): Promise<OwedBytesOutcome> {
    const running = FileStorage.storingOwedBytes.get(copyId);
    if (running) {
      return running.then(() => this.storeOwedBytesOnce(copyId, attempt));
    }
    const storing = this.storeOwedBytes(copyId, attempt).finally(() => FileStorage.storingOwedBytes.delete(copyId));
    FileStorage.storingOwedBytes.set(copyId, storing);
    return storing;
  }

  /**
   * ONE TRY AT THE BYTES STILL OWED TO A COPY. The copy's row is read again, as the system: a copy
   * that is gone, that is owed nothing any more, or that its user has written new bytes to, is
   * left. Then the bytes anyone but the owner is served of the file it was made from
   * ({@link servedToOthers}) are stored under the copy's own id, and ONE transaction reads the row
   * once more: where it still stands and is still owed, its date is emptied and its size becomes
   * that of the bytes it now holds; where it is gone (its user deleted it while its bytes were
   * being stored), the bytes just stored are written down as owed a delete (`OwedByteDeletes`).
   *
   * WHEN A COPY IS GIVEN UP ({@link giveUp}): its date is emptied and no bytes are stored. The row
   * stays, reads as any row whose bytes are missing, and no longer answers as its user's copy of
   * the file it was made from. Three cases, and each try reads the ones it can meet:
   * - AT THE DELETE of the file it was made from, any failure: once that step is over the file has
   *   no row and no bytes, so nothing can store the copy later.
   * - AT THE SWEEP, the file it was made from has no row and its delete is over (nothing is owed a
   *   byte delete for it any more, so the step that follows its delete is not running and will
   *   not run): the copy was not finished by that delete, and nothing can store it.
   * - AT THE SWEEP, the copy is a day old and the store still answers that the bytes of the file
   *   it was made from are not there, or the maker still refuses to make its copy for others. The
   *   library reads any throw of the maker as a refusal, so one is tried again for a day before it
   *   is believed.
   * The write that made the copy never gives it up: it leaves every failure to the sweep.
   * Any other failure leaves the copy owed, for the sweep's next round.
   *
   * Nothing is thrown: what ended the try is answered, with the name of what was thrown.
   */
  private async storeOwedBytes(copyId: string, attempt: OwedBytesTry): Promise<OwedBytesOutcome> {
    try {
      const system = getDbAsSystem<File>();
      const copy = await system.get(tables.File, { id: copyId });
      if (!copy || !copy.bytesNextTry || !copy.copiedFrom) {
        return { ended: 'nothing owed' };
      }

      const deleted = attempt.by === 'the delete of the file it was made from' ? attempt.deleted : undefined;
      const madeFrom = deleted ?? (await system.get(tables.File, { id: copy.copiedFrom }));
      if (!madeFrom) {
        if (attempt.by === 'the sweep' && !(await new OwedByteDeletes().owes(copy.copiedFrom))) {
          await this.giveUp(copy);
          return { ended: 'given up' };
        }
        return { ended: 'still owed' };
      }

      let bytes: Buffer;
      try {
        const served = deleted ? await this.servedToOthers(madeFrom, true) : await this.servedToOthers(madeFrom);
        bytes =
          'bytes' in served
            ? served.bytes
            : Buffer.from(await FileStorage.getDriver().getFileData(served.fileId), 'base64');
      } catch (error) {
        const mayLast = FileCopyRefused.is(error) || FileStorageError.isNotFound(error);
        if (deleted || (attempt.by === 'the sweep' && mayLast && this.isADayOld(copy, attempt.now))) {
          await this.giveUp(copy);
          return { ended: 'given up', errorName: this.nameOf(error) };
        }
        return { ended: 'still owed', errorName: this.nameOf(error) };
      }

      try {
        await FileStorage.getDriver().createFile({ ...copy, size: bytes.length }, bytes.toString('base64'));
      } catch (error) {
        if (deleted) {
          await this.giveUp(copy);
          return { ended: 'given up', errorName: this.nameOf(error) };
        }
        return { ended: 'still owed', errorName: this.nameOf(error) };
      }

      await system.runTransaction(async () => {
        const current = await system.get(tables.File, { id: copy.id });
        if (!current) {
          await new OwedByteDeletes().owe([copy.id]);
        } else if (current.bytesNextTry && current.copiedFrom === copy.copiedFrom) {
          await system.update(tables.File, { id: copy.id, bytesNextTry: null, size: bytes.length });
        }
      });
      return { ended: 'stored' };
    } catch (error) {
      return { ended: 'still owed', errorName: this.nameOf(error) };
    }
  }

  /**
   * Gives a copy up, where its date is still set: the date is emptied, and with it what the copy
   * was made from. A row that holds no bytes must answer for no file: left naming the file it was
   * made from, it would go on answering as its user's copy of that file ({@link ownCopiesOf}), so
   * every later ask for that file would be given the row with no bytes, also once the file can be
   * served again. With both emptied the next ask is put to the caller's read again, and a copy is
   * made anew. What that costs: a file that still cannot be served is tried for a day again at
   * each later ask, and each such ask leaves one more row with no bytes.
   */
  private async giveUp(copy: File): Promise<void> {
    await getDbAsSystem<File>().update(
      tables.File,
      { bytesNextTry: null, copiedFrom: null },
      new QueryBuilderFactory()
        .getQueryBuilder(tables.File)
        .condition({ field: 'id', operator: '=', value: copy.id })
        .condition({ field: 'bytesNextTry', operator: 'IS NOT NULL' })
    );
  }

  /** Whether a copy was made a day ago or more: the age from which the library calls an owed byte delete old. */
  private isADayOld(copy: File, now: moment.Moment): boolean {
    return !copy.created.isAfter(now.clone().subtract(OwedByteDeletes.OLD_AFTER_HOURS, 'hours'));
  }

  /** Moves the date these copies' bytes are next due to `nextTry`. */
  private async moveBytesNextTry(copies: File[], nextTry: moment.Moment): Promise<void> {
    const system = getDbAsSystem<File>();
    for (const ids of this.inReads(copies.map((copy) => copy.id))) {
      await system.update(tables.File, { bytesNextTry: nextTry }, this.filesWhere('id', ids));
    }
  }

  /**
   * One line for the tries of one write, one delete or one round that did not all end stored: how
   * many copies were stored, are still owed and were given up, and the names of what was thrown.
   * Counts and names only: no id, no file's name, and never the words of what was thrown. A line
   * that holds a copy given up is an error line; one that holds only copies still owed, a warning.
   */
  private logOwedBytes(when: string, outcomes: OwedBytesOutcome[]): void {
    const count = (ended: OwedBytesOutcome['ended']) => outcomes.filter((outcome) => outcome.ended === ended).length;
    const stillOwed = count('still owed');
    const givenUp = count('given up');
    if (stillOwed === 0 && givenUp === 0) {
      return;
    }

    const errorNames: string[] = [];
    for (const outcome of outcomes) {
      if (outcome.errorName && errorNames.indexOf(outcome.errorName) === -1) {
        errorNames.push(outcome.errorName);
      }
    }
    const line = {
      message: `Bytes owed to copies of files were not all stored ${when}`,
      obj: { stored: count('stored'), stillOwed, givenUp, errorNames },
    };
    if (givenUp > 0) {
      this.logger.error(line);
    } else {
      this.logger.warn(line);
    }
  }

  /** The name of what was thrown (`Error`, `FileStorageError`): the kind of failure, without its words. */
  private nameOf(error: unknown): string | undefined {
    const name = (error as { name?: unknown } | null | undefined)?.name;
    return typeof name === 'string' ? name : undefined;
  }

  /**
   * The rows, among `fileIds`, that the caller can read: {@link getFile}'s decision made for a
   * whole list, each of its three checks asked once for the list instead of once for each file.
   * The caller's own files answer by one scoped read. Of the rest, read as system in one read, a
   * variant is readable when its original is (this same decision, asked once of every original),
   * and any other row when a registered {@link FileReachabilityResolver} vouches for it. An id
   * with no row, and a row nothing lets the caller read, are left out, and the answer does not
   * tell the two apart. The rows come in the order of `fileIds`, each once.
   *
   * `answers` carries one decision across more than one ask: a caller that asks about a list and
   * then about what the rows of that list name hands in the same map, and a file the first ask
   * answered is not asked about again.
   */
  private async readableAmong(fileIds: string[], answers: Map<string, File | undefined> = new Map()): Promise<File[]> {
    await this.answerReadable(fileIds, answers);
    const readable: File[] = [];
    for (const fileId of Array.from(new Set(fileIds))) {
      const row = answers.get(fileId);
      if (row) {
        readable.push(row);
      }
    }
    return readable;
  }

  /**
   * Works out {@link readableAmong}'s answer for each of `fileIds` that `answers` does not hold
   * yet: the file's row where the caller can read it, nothing where they cannot. A file is asked
   * about once in one decision. The original of a variant that is itself in the list is answered
   * by the list's own reads, and rows that name each other as variants are never asked in a
   * circle: a file whose answer is still being worked out reads as not readable.
   */
  private async answerReadable(fileIds: string[], answers: Map<string, File | undefined>): Promise<void> {
    const asked = Array.from(new Set(fileIds)).filter((fileId) => !answers.has(fileId));
    if (asked.length === 0) {
      return;
    }
    asked.forEach((fileId) => answers.set(fileId, undefined));

    for (const own of await this.ownAmong(asked)) {
      answers.set(own.id, own);
    }
    const rows = await this.rowsAsSystem(asked.filter((fileId) => !answers.get(fileId)));
    for (const vouchedFor of await this.vouchedForAmong(rows.filter((row) => !row.variantOf?._id))) {
      answers.set(vouchedFor.id, vouchedFor);
    }

    // A variant is answered by its original alone and is never put to a resolver, as in `getFile`.
    let variants = rows.filter((row) => !!row.variantOf?._id);
    await this.answerReadable(
      variants.map((row) => row.variantOf!._id!),
      answers
    );
    // A variant of a variant of the same list waits for that one's answer: asked until a pass answers none.
    for (;;) {
      const readable = variants.filter((row) => !!answers.get(row.variantOf!._id!));
      if (readable.length === 0) {
        break;
      }
      readable.forEach((row) => answers.set(row.id, row));
      variants = variants.filter((row) => !answers.get(row.id));
    }
  }

  /** The caller's own files among `fileIds`: the scoped read {@link getFile} makes first, asked once for the list. */
  private async ownAmong(fileIds: string[]): Promise<File[]> {
    const db = getScopedDb();
    const own: File[] = [];
    for (const ids of this.inReads(fileIds)) {
      own.push(...(await db.query(tables.File, this.filesWhere('id', ids))));
    }
    return own;
  }

  /**
   * Of `rows`, none of them the caller's own and none a variant, those a registered
   * {@link FileReachabilityResolver} vouches for: the third check of {@link getFile}, asked once
   * for the list. Each resolver is asked only about the files no earlier resolver vouched for.
   */
  private async vouchedForAmong(rows: File[]): Promise<File[]> {
    const vouchedFor: File[] = [];
    let unanswered = rows;
    for (const resolver of getFileReachabilityResolvers()) {
      if (unanswered.length === 0) {
        break;
      }
      const answered = new Set(
        await this.vouchedForBy(
          resolver,
          unanswered.map((row) => row.id)
        )
      );
      vouchedFor.push(...unanswered.filter((row) => answered.has(row.id)));
      unanswered = unanswered.filter((row) => !answered.has(row.id));
    }
    return vouchedFor;
  }

  /** Of `fileIds`, those a resolver vouches for: one ask for the list where the resolver takes one, else one ask for each file. */
  private async vouchedForBy(resolver: FileReachabilityResolver, fileIds: string[]): Promise<string[]> {
    if (resolver.readableViaReference) {
      return await resolver.readableViaReference(fileIds);
    }
    const vouchedFor: string[] = [];
    for (const fileId of fileIds) {
      if (await resolver.canReadViaReference(fileId)) {
        vouchedFor.push(fileId);
      }
    }
    return vouchedFor;
  }

  /** The rows of `fileIds` that exist, whoever's they are, read as system. */
  private async rowsAsSystem(fileIds: string[]): Promise<File[]> {
    const system = getDbAsSystem<File>();
    const rows: File[] = [];
    for (const ids of this.inReads(fileIds)) {
      rows.push(...(await system.query(tables.File, this.filesWhere('id', ids))));
    }
    return rows;
  }

  /** A query for the file rows whose `column` holds one of `values`. */
  private filesWhere(column: 'id' | 'copiedFrom', values: string[]): QueryBuilder<File> {
    return new QueryBuilderFactory()
      .getQueryBuilder(tables.File)
      .condition({ field: column, operator: 'IN', value: values });
  }

  /** `ids`, each once, in the lists one read names: at most {@link IDS_PER_READ} in each. */
  private inReads(ids: string[]): string[][] {
    const unique = Array.from(new Set(ids));
    const reads: string[][] = [];
    for (let start = 0; start < unique.length; start += FileStorage.IDS_PER_READ) {
      reads.push(unique.slice(start, start + FileStorage.IDS_PER_READ));
    }
    return reads;
  }

  /**
   * THE answer a byte door gives a caller who does not get the file's bytes — a row that is not
   * there, one this caller cannot read, or a copy that cannot be made for them: a 404 refusal in
   * the same words every time, never the id, so the answer reveals nothing about existence (the
   * service router sends `{ error: 'File not found' }`, the executor logs it at WARN, the routes
   * send `404 File not found`).
   */
  private static notFound(): ServiceRefusal {
    return new ServiceRefusal(404, 'File not found');
  }
}
