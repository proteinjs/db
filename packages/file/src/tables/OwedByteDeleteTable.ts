import { DateTimeColumn, Record, StringColumn, Table, withRecordColumns } from '@proteinjs/db';
import moment from 'moment';

/**
 * One byte delete that is still owed: the stored bytes of the file `file` are to be deleted once
 * that file's row is gone. Written before the delete of a file's row, in that delete's own write,
 * and dropped once the bytes are gone (`OwedByteDeletes`). `created`, every record's own, is when
 * the row was written.
 */
export interface OwedByteDelete extends Record {
  /**
   * The id of the file whose stored bytes are owed a delete. A plain id, not a reference: the row
   * outlives the file's row, and nothing cascades between the two tables in either direction.
   */
  file: string;
  /**
   * When the sweep may next ask about this row: one sweep period after the row is written, and
   * moved on by every round that reads it.
   */
  nextAsk: moment.Moment;
}

/**
 * The byte deletes that are still owed (`OwedByteDeletes`).
 *
 * A row carries no user: it is not a scoped record. So a delete of everything in a user's scope
 * leaves the rows of that user's files here, and the bytes they name are still found and deleted
 * after the user is gone.
 */
export class OwedByteDeleteTable extends Table<OwedByteDelete> {
  public name = 'file_owed_byte_delete';
  /**
   * No operation is open to anyone, on either api: the library writes and reads these rows itself,
   * as the system (`getDbAsSystem`), which these declarations do not bind. Both blocks are declared
   * because a block a table leaves out answers a caller who holds the admin role, while a declared
   * block opens only what it names; and an empty list of roles names nobody, the admin role
   * included.
   */
  public auth: Table<OwedByteDelete>['auth'] = {
    db: { all: [] },
    service: { all: [] },
  };
  public columns = withRecordColumns<OwedByteDelete>({
    file: new StringColumn('file', { nullable: false }, 36),
    nextAsk: new DateTimeColumn('next_ask', { nullable: false }),
  });
  // The sweep reads the rows that are due by `nextAsk` alone; a file's rows are dropped by the file's id.
  public indexes: Table<OwedByteDelete>['indexes'] = [
    { columns: ['nextAsk'], name: 'file_owed_byte_delete_next_ask_idx' },
    { columns: ['file'], name: 'file_owed_byte_delete_file_idx' },
  ];
}
