import {
  Table,
  StringColumn,
  IntegerColumn,
  BooleanColumn,
  ReferenceColumn,
  Reference,
  DateColumn,
  DateTimeColumn,
  ColumnOptions,
} from '@proteinjs/db';
import { ScopedRecord, withScopedRecordColumns, createScopedIndex } from '@proteinjs/user';
import moment from 'moment';
import { FILE_VARIANT_KINDS, FileVariantKind } from '../FileVariantMaker';

const FILE_TABLE_NAME = 'file';

export interface File extends ScopedRecord {
  name: string;
  type: string;
  size: number;
  /**
   * Optional preview — another `File` (stored the same way, in GCS) used as a preview/thumbnail of
   * this file's content, e.g. a recording GIF's preview frame. A reference, not an inline blob, so
   * the bytes stay out of the DB row (consistent with the storage model); deleted with this file
   * ({@link FileTable.derivedFileColumns}).
   *
   * A VARIANT — one of the derived Files of this file the {@link FileVariantMaker} seam makes
   * (`preview`, `stage`): the same lifecycle for each — named here, made once (at ingest with the
   * bytes in hand, or lazily on the first request through `FileStorage.getVariant`), dropped when
   * this file's bytes change (`FileStorage.updateFileData`), deleted with this file once its own
   * delete is durable ({@link FileTable.derivedFileColumns}), readable by whoever can read this
   * file (`variantOf`), and carrying this file's provenance
   * ({@link FileTable.provenanceColumns}) and what its pixels are ({@link FileTable.renditionColumns})
   * — a rendition's provenance is its original's, and a rendition of a see-through picture is
   * see-through.
   */
  preview?: Reference<File> | null;
  /**
   * The stage variant — a second derived `File` sized for the surface that shows the picture large
   * but not full-screen (a 1600 px longest-edge rendition where the preview is a 512 px thumbnail):
   * the same mechanism as `preview` in every respect (see there). Absent on files made before the
   * seam or of a kind the maker does not apply to (a video, an animated picture); the first request
   * derives it once. A viewer that wants every pixel keeps drawing the original.
   */
  stage?: Reference<File> | null;
  /**
   * For a variant (`preview`/`stage`) made by the seam: the File it was derived from. The
   * variant's reachability is its original's — a reader who can read the original (their own
   * scope, or a row the shared-content leg vouches for) can read the variant by its own id, even
   * when no content row names the variant (a variant derived after the content was placed). Never
   * set on a `copyForOthers` copy, whose own id is reachable by nobody but the owner. No cascade
   * in either direction: a variant is deleted with its original because the original's row names
   * it (`preview`/`stage`, {@link FileTable.derivedFileColumns}).
   */
  variantOf?: Reference<File> | null;
  /**
   * The copy of this file served to anyone who is not its owner — another `File` (the same
   * store, the owner's scope), made ONCE by the registered {@link FileCopyForOthers} the first
   * time a non-owner reads the bytes, named here so every later read serves it without remaking
   * it. `null`/absent means no copy has been made yet: the next non-owner read makes one when the
   * maker applies to this file, and serves the original when it does not. Dropped when the
   * original's bytes change (`FileStorage.updateFileData`) and deleted with this file once its
   * own delete is durable ({@link FileTable.derivedFileColumns}).
   * The owner is never served it — their own scoped read serves the original. Carries this
   * file's provenance ({@link FileTable.provenanceColumns}) and what its pixels are
   * ({@link FileTable.renditionColumns}), as every derived File does.
   */
  copyForOthers?: Reference<File> | null;
  /**
   * Media metadata — generic file facts (an image/video's pixel dimensions, a video/audio
   * duration) every consumer needs to render without loading bytes, e.g. reserving a media box's
   * aspect ratio before any bytes arrive. Set at ingest for media files; absent for everything
   * else.
   */
  width?: number;
  height?: number;
  durationMs?: number;
  /**
   * Whether the picture has see-through pixels — read off the BYTES at ingest (the alpha channel's
   * pixels, never the file's declared colour type alone and never the producer that made it): a
   * mark made on a transparent background is true; a photograph, a JPEG, an opaque PNG false.
   * A viewer reads it to seat the picture on the surface its thumbnail sat on instead of a black
   * stage (a see-through mark on black is not the mark the person saw). Absent for video, for
   * non-media files and for pictures stored before the column existed — read as opaque. Every
   * rendition of the picture — a variant, the copy for others — carries it from the picture
   * ({@link FileTable.renditionColumns}): a thumbnail of a see-through mark is see-through.
   */
  transparent?: boolean;
  /**
   * Web provenance — set when the bytes were fetched from the internet on the user's behalf
   * (a saved web image): the direct URL the bytes came from, the page they were found on, and
   * when they were retrieved. A provenance record (evidence the source was live and valid at
   * save time — pages rot; the copy + stamp is what still proves it later) that every consumer
   * needs to render source attribution without a join. Absent for locally-produced files.
   */
  sourceUrl?: string;
  sourcePageUrl?: string;
  retrievedAt?: Date;
  /**
   * Rights record — set when a web-saved copy came from a source that states a licence per
   * item (a Creative Commons / public-domain work): the licence's name ("CC BY-SA 4.0"), its
   * deed URL, and the ready credit sentence the source supplies. Every consumer that renders the
   * copy can show the licence beside the source without a join; absent when the source stated
   * none (a plain provenance copy) and for locally-produced files. Accuracy is the source's
   * claim, recorded — never vouched for here.
   */
  license?: string;
  licenseUrl?: string;
  attribution?: string;
  /**
   * SHA-256 of the stored bytes (hex), stamped at media ingest. Enables content dedup — the
   * same web image saved twice (or cited from two pages) reuses one File row — and doubles as
   * an integrity fact. Absent for files written before the column existed.
   */
  contentHash?: string;
  /**
   * Producer attribution — HOW these bytes came to exist (e.g. a user upload, a browser
   * capture, model generation, a rendered mockup). Same layer ruling as `width`/`height`:
   * provenance is a generic file fact consumers need without a join — e.g. evidence surfaces
   * that must refuse non-capture media as proof. Set by ingest paths that know their producer;
   * absent for everything else. Values are the producing domain's vocabulary, not enumerated
   * here.
   */
  origin?: string;
  /**
   * The id of the model that made the bytes, when a model did — `origin` names the KIND of
   * producer, this names the one. Absent for every other producer. Read by a consumer that
   * labels a made file with what made it, without a join.
   */
  originModel?: string;
  /**
   * For a file that is a user's own copy of another user's file (`FileStorage.copyForCaller`): the
   * id of the file its bytes come from. A plain id, not a reference: the row keeps it after that
   * file is deleted, and nothing cascades from it. It is what remembers that its user already holds
   * a copy of that file, so the same file asked for again is answered with this one, and nothing is
   * read of the file it was made from. Emptied when its user writes new bytes to it
   * (`FileStorage.updateFileData`): it is then a file of its own. Emptied too when the copy is given
   * up: a row that holds no bytes answers for no file, so the same file asked for again is put to
   * its user's read again. Absent on every other file.
   *
   * Written by the library as the system and by nothing else ({@link FileTable.writtenByTheLibraryAlone}).
   */
  copiedFrom?: string | null;
  /**
   * Set while the bytes of a copy (`copiedFrom`) are still owed: the row stands, and no bytes are
   * stored under its own id yet. The date is when the sweep may next try to store them
   * (`FileStorage.finishCopiesDue`). While it is set, every door serves the bytes anyone but the
   * owner is served of the file the copy was made from, whoever asks. Empty on every other file,
   * once the bytes are stored, and once the copy is given up: a copy that is given up keeps its row
   * and has no bytes, reads as any row whose bytes are missing does, and no longer says what it was
   * made from (`copiedFrom`).
   *
   * Written by the library as the system and by nothing else ({@link FileTable.writtenByTheLibraryAlone}).
   */
  bytesNextTry?: moment.Moment | null;
}

export class FileTable extends Table<File> {
  /**
   * The columns that are a file's PROVENANCE — where its bytes came from and under what terms: the
   * producer (`origin`, `originModel`), the web source (`sourceUrl`, `sourcePageUrl`,
   * `retrievedAt`) and the rights record (`license`, `licenseUrl`, `attribution`). ONE list, the
   * table's own: every derived File the library makes of a file — a variant (`preview`, `stage`)
   * and the copy for others — carries these from the row it was made from (`FileStorage` writes
   * them at insert), so a consumer reads a rendition's provenance off the row it draws, without a
   * join, and a row with none derives rows with none. A column that describes THE ROW'S OWN bytes
   * (`size`, `contentHash`, the media dimensions) is not provenance and is never copied — the
   * maker answers those. A new provenance column is added HERE with its column; nothing else
   * names the list.
   */
  static readonly provenanceColumns: ReadonlyArray<keyof File> = [
    'origin',
    'originModel',
    'sourceUrl',
    'sourcePageUrl',
    'retrievedAt',
    'license',
    'licenseUrl',
    'attribution',
  ];

  /**
   * The columns that are a fact of the PICTURE every rendition of it shares — whether its pixels
   * are see-through (`transparent`). A derived File is a rendition of the picture's pixels: the
   * maker resizes a variant (`preview`, `stage`) and never flattens it, and the copy for others is
   * the same pixels with the metadata off — so a thumbnail of a mark made on a transparent
   * background is see-through and a photograph's is opaque, exactly as the picture is. ONE list,
   * the table's own, beside {@link provenanceColumns}: `FileStorage` writes these on every derived
   * File from the row it was made from, with the provenance, so a consumer seats a rendition on
   * the surface its picture sat on by reading the row it draws, without a join; a row with no
   * answer derives rows with none. What is the RENDITION'S OWN (its type, its size, its
   * dimensions, its hash) is the maker's answer and is never copied. A column read off the
   * picture's bytes that every rendition keeps is added HERE with its column; nothing else names
   * the list.
   */
  static readonly renditionColumns: ReadonlyArray<keyof File> = ['transparent'];

  /**
   * The columns that name a DERIVED File of the row: the copy for others (`copyForOthers`) and
   * each kind of variant the {@link FileVariantMaker} can make (`preview`, `stage`). ONE list, the
   * table's own, built from the maker's list of kinds (`FILE_VARIANT_KINDS`): a kind that is made
   * is dropped and deleted too, with no second list to edit. Its two readers walk the Files these
   * columns name: `FileStorage` drops them when the row's bytes change, and
   * `FileStorageTableWatcher` deletes them once the delete of the row is durable.
   *
   * NONE OF THESE COLUMNS CASCADES. A cascade deletes what a column names before the table's
   * watchers are asked about the row's own delete, so a delete a watcher then refuses, or keeps
   * the row out of, leaves a row that names derived Files that are gone. Deleted in the step that
   * follows a durable delete, a derived File goes only when its file has, and stays with a file
   * that stays.
   */
  static readonly derivedFileColumns: ReadonlyArray<'copyForOthers' | FileVariantKind> = [
    'copyForOthers',
    ...FILE_VARIANT_KINDS,
  ];

  public name = FILE_TABLE_NAME;
  public auth: Table<File>['auth'] = {
    db: {
      all: 'authenticated',
    },
    service: {
      all: 'authenticated',
    },
  };
  public columns = withScopedRecordColumns<File>({
    name: new StringColumn('name'),
    type: new StringColumn('type'),
    size: new IntegerColumn('size'),
    // Self-reference (the preview is itself a File). No cascade: a derived file column (`derivedFileColumns`).
    preview: new ReferenceColumn<File>('preview', FILE_TABLE_NAME, false),
    // Self-reference (the stage variant is itself a File). No cascade: a derived file column (`derivedFileColumns`).
    stage: new ReferenceColumn<File>('stage', FILE_TABLE_NAME, false),
    // Self-reference (a variant names its original). No cascade: a variant goes because its original's row names it.
    variantOf: new ReferenceColumn<File>('variant_of', FILE_TABLE_NAME, false),
    // Self-reference (the copy is itself a File). No cascade: a derived file column (`derivedFileColumns`).
    copyForOthers: new ReferenceColumn<File>('copy_for_others', FILE_TABLE_NAME, false),
    width: new IntegerColumn('width'),
    height: new IntegerColumn('height'),
    durationMs: new IntegerColumn('duration_ms'),
    transparent: new BooleanColumn('transparent'),
    // Web provenance (see the interface docs). URLs can be long — MAX, like any URL storage.
    sourceUrl: new StringColumn('source_url', {}, 'MAX'),
    sourcePageUrl: new StringColumn('source_page_url', {}, 'MAX'),
    retrievedAt: new DateColumn('retrieved_at'),
    // Rights record (see the interface docs): a licence name is short; the deed URL and the
    // credit sentence are free text — MAX, like the provenance URLs.
    license: new StringColumn('license', {}, 64),
    licenseUrl: new StringColumn('license_url', {}, 'MAX'),
    attribution: new StringColumn('attribution', {}, 'MAX'),
    contentHash: new StringColumn('content_hash', {}, 64),
    origin: new StringColumn('origin', undefined, 50),
    originModel: new StringColumn('origin_model', undefined, 200),
    // The file a copy's bytes come from: a plain id that outlives that file's row, as wide as an id.
    copiedFrom: new StringColumn('copied_from', FileTable.writtenByTheLibraryAlone(), 36),
    bytesNextTry: new DateTimeColumn('bytes_next_try', FileTable.writtenByTheLibraryAlone()),
  });
  public indexes: Table<File>['indexes'] = [
    // Dedup lookup path: find the caller's existing copy of these bytes (content_hash is only
    // ever queried per-user — createScopedIndex prefixes the scope column).
    createScopedIndex<File>({ columns: ['contentHash'], name: 'file_content_hash_idx' }),
    // The copies made from a file, read by that file's id alone: a user's own copies of it, and,
    // when it is deleted, the copies of any user that are still owed their bytes.
    { columns: ['copiedFrom'], name: 'file_copied_from_idx' },
    // The sweep reads the copies whose bytes are due by the date alone.
    { columns: ['bytesNextTry'], name: 'file_bytes_next_try_idx' },
  ];
  // No cascadeDeleteReferences for FileData: byte cleanup (FileData rows included) is owned by
  // FileStorageDriver.deleteFile, invoked for every file-row delete by FileStorageTableWatcher.
  // No deleteRowsOlderThan, ever: a file's rows are never removed by age. The database deletes such
  // a row itself and no watcher is told, so the row's stored bytes and its derived Files would be
  // left; and with no column here that cascades, nothing at table load refuses the declaration.

  /**
   * The options of a column that the library alone writes, as the system (`copiedFrom`,
   * `bytesNextTry`): the three options the `scope` column of a scoped record carries. A write that
   * is not made as the system has the column forced empty at an insert, whatever the insert holds
   * for it, and stripped from the payload of an update. Both are done where the write runs, on the
   * server, so they hold for every way a user's write arrives: the file service's create and its
   * update, and an insert or an update of the table itself. A write made as the system sets the
   * column as it says, and one that says nothing stores it empty.
   */
  private static writtenByTheLibraryAlone(): ColumnOptions {
    return {
      defaultValue: async () => null,
      forceDefaultValue: (runAsSystem) => !runAsSystem,
      immutable: (runAsSystem) => !runAsSystem,
    };
  }
}
