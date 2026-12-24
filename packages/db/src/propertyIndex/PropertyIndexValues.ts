import { moment } from '../opt/moment';
import { PropertyIndexType } from './PropertyIndexDeclaration';
import { PropertyIndexSchema } from './PropertyIndexSchema';

/**
 * What an index row holds for one property of one row: whether the row has no value, and the
 * three typed columns, of which the property's type fills one and the other two hold their
 * fillers.
 */
export type PropertyIndexValue = {
  empty: boolean;
  textValue: string;
  numberValue: number;
  timeValue: moment.Moment;
};

/**
 * The one reading of a property's value: from the value found in a row's JSON to what an index row
 * holds for it. The keeper writes by it, and a read by a property compares by the same reading, so
 * the two can never differ.
 *
 * - A text: a JSON text, folded ({@link fold}). The empty text is no value.
 * - A number: a JSON number that is finite.
 * - A time: a day written `YYYY-MM-DD`, read as its midnight in UTC, or an instant in the ISO form
 *   that names its zone.
 *
 * Anything else is no value, in silence: a save is never refused for what a property holds.
 */
export class PropertyIndexValues {
  /** The first day of year 1 and the last instant of year 9999: the earliest and latest time a column holds. */
  private static readonly FIRST_TIME = '0001-01-01T00:00:00.000Z';
  private static readonly LAST_TIME = '9999-12-31T23:59:59.999Z';
  private static readonly DAY = /^\d{4}-\d{2}-\d{2}$/;
  private static readonly INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})$/;
  /** The Greek small letter final sigma (U+03C2), and the plain small sigma (U+03C3) it is written as. */
  private static readonly FINAL_SIGMA = new RegExp(String.fromCharCode(0x3c2), 'g');
  private static readonly SIGMA = String.fromCharCode(0x3c3);

  /** What an index row holds for a property of type `type` whose value in the row's JSON is `raw`. */
  of(type: PropertyIndexType, raw: unknown): PropertyIndexValue {
    if (type === 'text') {
      return typeof raw === 'string' && raw !== ''
        ? { ...this.none(), empty: false, textValue: this.fold(raw) }
        : this.none();
    }

    if (type === 'number') {
      return typeof raw === 'number' && Number.isFinite(raw)
        ? { ...this.none(), empty: false, numberValue: raw }
        : this.none();
    }

    const time = this.time(raw);
    return time ? { ...this.none(), empty: false, timeValue: time } : this.none();
  }

  /**
   * A text as an index row holds it and as a read compares it: lower case, then the Greek final
   * sigma written as the plain one (lowering follows a word's end, so without it a word and a
   * longer word that starts with it would disagree on their shared letters), then a cut to the
   * column's width in code points. The cut comes last: folding can lengthen a text, and a cut by
   * code units could split a pair.
   */
  fold(text: string): string {
    return Array.from(this.foldWhole(text)).slice(0, PropertyIndexSchema.TEXT_WIDTH).join('');
  }

  /**
   * A text folded and not yet cut. A read counts its code points: a text that a caller compares a
   * property with and that folds to the column's width or more is one the column holds cut, so
   * the read refuses it.
   */
  foldWhole(text: string): string {
    return text.toLowerCase().replace(PropertyIndexValues.FINAL_SIGMA, PropertyIndexValues.SIGMA);
  }

  /** Whether two values are the same value: what the keeper asks before it writes an index row again. */
  same(a: PropertyIndexValue, b: PropertyIndexValue): boolean {
    return (
      a.empty === b.empty &&
      a.textValue === b.textValue &&
      a.numberValue === b.numberValue &&
      moment(a.timeValue).valueOf() === moment(b.timeValue).valueOf()
    );
  }

  /** No value: the flag, and each typed column's filler (the empty text, the number 0, the first day of year 1). */
  none(): PropertyIndexValue {
    return { empty: true, textValue: '', numberValue: 0, timeValue: moment.utc(PropertyIndexValues.FIRST_TIME) };
  }

  /** `raw` as a time, or undefined where it is not one a column can hold. */
  private time(raw: unknown): moment.Moment | undefined {
    if (typeof raw !== 'string') {
      return undefined;
    }

    let time: moment.Moment;
    if (PropertyIndexValues.DAY.test(raw)) {
      time = moment.utc(raw, 'YYYY-MM-DD', true);
    } else if (PropertyIndexValues.INSTANT.test(raw)) {
      time = moment.utc(raw);
    } else {
      return undefined;
    }

    if (
      !time.isValid() ||
      time.isBefore(moment.utc(PropertyIndexValues.FIRST_TIME)) ||
      time.isAfter(moment.utc(PropertyIndexValues.LAST_TIME))
    ) {
      return undefined;
    }

    return time;
  }
}
