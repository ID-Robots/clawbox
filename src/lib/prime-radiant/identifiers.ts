/**
 * The identifier filter: two claims about things that carry DIFFERENT
 * identifiers are about two different things, and never a contradiction.
 *
 * On a real vault every open contradiction item sampled was false: two
 * waybills, two bank transfers, two daily sales reports of different days —
 * pages one per shipment / transfer / invoice / day, whose claims read alike
 * ("The parcel was delivered on …", "Total sales were …") because the things
 * are alike. Their titles (and often their claims) carry the identifier that
 * tells them apart; this module reads those identifiers deterministically, so
 * such a pair is never sent to the judge and an item already raised for one
 * can be closed with a reason.
 *
 * Identifiers read:
 *  - in a page TITLE: dates (2026-09-14, 14.09.2026, 4 Jun 2026, Jun 7 2026,
 *    4 юни 2026), months (2026-09, June 2026), and any token of 5+ digits or
 *    of letters and 3+ digits (INV-2026-0012, 1Z999AA1, #48213);
 *  - in a claim TEXT: code-shaped references after a reference word
 *    (waybill, invoice, order, transfer, parcel, tracking, shipment,
 *    reference, #, №) — six digits or more, or letters and digits; never a
 *    bare amount ("order 12 units", "10 EUR against 12 EUR") and never a
 *    date (two dates in claims about one thing may be the contradiction).
 *
 * One reference is one thing however it is written: two refs whose digits
 * agree (six or more, one the tail of the other — "INV-2026-000123" in a
 * title, "invoice 2026-000123" in a claim) are the same ref.
 *
 * Two sides are different subjects when both carry references and those
 * share none, or — sharing none — their TITLES carry different days or
 * months. A shared reference means one thing: never filtered.
 *
 * RECORD pages are stricter. A page per document — an invoice, a receipt, a
 * credit note, a waybill, a customs or export declaration, a bank transfer, a
 * statement, a day's report, a draft invoice ({@link recordPage}) — is one of
 * many alike, and two of them are one document only when they share a
 * reference: two record pages with none in common are different records, even
 * when one side carries no reference at all ("the invoice is dated 15.07.2026
 * with a redacted number"). A pair with a page that is no record (an entity, a
 * synthesis, a decision, a how-to, or a title that names no document) keeps
 * the rules above.
 *
 * Errs towards keeping a pair: anything unclear goes to the judge as before.
 *
 * Pure.
 */

export interface Identifiers {
  date: Set<string>;
  month: Set<string>;
  ref: Set<string>;
  /** The side's page is a record: one document of many alike ({@link recordPage}). */
  record: boolean;
}

/**
 * The words a reference follows. A company's own identifiers are among them
 * (TIN, VAT number, EIK/BULSTAT, IBAN): two claims that name one company by
 * its id are about that company, whatever documents they sit on, so a claim
 * pair "exporter Acme EOOD, TIN X" / "importer Acme OOD, TIN X" is one subject.
 */
const REF_WORDS =
  "waybill|awb|invoice|inv|order|transfer|parcel|package|tracking|shipment|consignment|receipt|reference|ref|transaction|txn|proforma|credit\\s+note|" +
  "tin|vat\\s+(?:no|number|id|reg(?:istration)?(?:\\s+no)?)\\.?|vat|eik|еик|bulstat|булстат|uic|company\\s+(?:id|no|number)|registration\\s+(?:no|number)|ддс\\s*№?|iban|#|№";

const REF_AFTER_WORD = new RegExp(`(?:^|[^\\p{L}])(?:${REF_WORDS})\\s*[:#№]?\\s*([A-Za-z]{0,6}[-/]?\\d[\\dA-Za-z/-]{2,})`, "giu");
const HASH_REF = /[#№]\s*([A-Za-z]{0,6}\d[\dA-Za-z-]{2,})/gu;

/** Month names and their abbreviations, English and Bulgarian. */
const MONTHS: Readonly<Record<string, number>> = {
  january: 1, jan: 1, february: 2, feb: 2, march: 3, mar: 3, april: 4, apr: 4, may: 5, june: 6, jun: 6, july: 7, jul: 7,
  august: 8, aug: 8, september: 9, sept: 9, sep: 9, october: 10, oct: 10, november: 11, nov: 11, december: 12, dec: 12,
  януари: 1, яну: 1, февруари: 2, фев: 2, март: 3, мар: 3, април: 4, апр: 4, май: 5, юни: 6, юли: 7, август: 8, авг: 8,
  септември: 9, септ: 9, сеп: 9, октомври: 10, окт: 10, ноември: 11, ное: 11, декември: 12, дек: 12,
};
/** The month names (and abbreviations) a date may be written with, longest first, as a regex alternation. */
export const MONTH_NAMES = Object.keys(MONTHS).sort((a, b) => b.length - a.length).join("|");
const MONTH = `(${MONTH_NAMES})(?!\\p{L})\\.?`;

/** The month (1-12) a month name or abbreviation names, or null. */
export function monthNumber(name: string): number | null {
  return MONTHS[name.toLowerCase().replace(/\.$/, "")] ?? null;
}
/** Not inside a word or a number, and not the decimals of an amount ("0.02 Jun 2026" is no 2 June). */
const START = "(?<![\\p{L}\\p{N}])(?<!\\d[.,])";
const END = "(?![\\p{L}\\p{N}])";
const ORDINAL = "(?:st|nd|rd|th)?";
/** "4 Jun 2026", "04-Jun-2026", "4th of June, 2026", "4 юни 2026". */
const DAY_MONTH_YEAR = new RegExp(`${START}(\\d{1,2})${ORDINAL}\\.?[\\s/-]*(?:of\\s+)?${MONTH},?[\\s/-]*(\\d{4})${END}`, "giu");
/** "Jun 7 2026", "June 7th, 2026". */
const MONTH_DAY_YEAR = new RegExp(`${START}${MONTH}[\\s/-]*(\\d{1,2})${ORDINAL},?[\\s/-]+(\\d{4})${END}`, "giu");
/** "June 2026", "Jun-2026". */
const MONTH_YEAR = new RegExp(`${START}${MONTH},?[\\s/-]*(\\d{4})${END}`, "giu");

function empty(): Identifiers {
  return { date: new Set(), month: new Set(), ref: new Set(), record: false };
}

function pad(n: string): string {
  return n.length === 1 ? `0${n}` : n;
}

function normRef(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9]/g, "").replace(/^0+(?=\d)/, "");
}

function year(y: string): boolean {
  return /^(19|20)\d{2}$/.test(y);
}

/** A day that is on the calendar: never "31 June" or "29 Feb" of a common year. */
function addDay(out: Identifiers, y: string, m: string | number, d: string): void {
  const month = +m;
  const day = +d;
  if (!year(y) || month < 1 || month > 12) return;
  const lastDay = new Date(Date.UTC(+y, month, 0)).getUTCDate();
  if (day >= 1 && day <= lastDay) out.date.add(`${y}-${pad(String(month))}-${pad(String(day))}`);
}

/** Dates and months in a text, normalised to YYYY-MM-DD / YYYY-MM; their spans are blanked so they are not read as refs. */
function readDates(text: string, out: Identifiers): string {
  let rest = text.replace(/\b(20\d{2}|19\d{2})[-_./](\d{1,2})[-_./](\d{1,2})\b/g, (_m, y: string, m: string, d: string) => {
    addDay(out, y, m, d);
    return " ";
  });
  rest = rest.replace(/\b(\d{1,2})[./-](\d{1,2})[./-](20\d{2}|19\d{2})\b/g, (_m, d: string, m: string, y: string) => {
    addDay(out, y, m, d);
    return " ";
  });
  const named = (m: string, name: string, y: string, d?: string) => {
    const mo = MONTHS[name.toLowerCase()];
    if (!year(y)) return m;
    if (d === undefined) out.month.add(`${y}-${pad(String(mo))}`);
    else addDay(out, y, mo, d);
    return " ";
  };
  rest = rest.replace(DAY_MONTH_YEAR, (m, d: string, name: string, y: string) => named(m, name, y, d));
  rest = rest.replace(MONTH_DAY_YEAR, (m, name: string, d: string, y: string) => named(m, name, y, d));
  rest = rest.replace(MONTH_YEAR, (m, name: string, y: string) => named(m, name, y));
  rest = rest.replace(/\b(20\d{2})[-_./](\d{1,2})\b(?![-./]\d)/g, (m, y: string, mo: string) => {
    if (+mo >= 1 && +mo <= 12) {
      out.month.add(`${y}-${pad(mo)}`);
      return " ";
    }
    return m;
  });
  return rest;
}

/** A text with its dates and months blanked: what names a thing, without when. */
export function withoutDates(text: string): string {
  return readDates(text, empty());
}

/**
 * The days and months a claim's text names (YYYY-MM-DD, YYYY-MM).
 * {@link claimIdentifiers} leaves them out on purpose; a rule that compares
 * two claims' dates reads them here.
 */
export function textDates(text: string): Pick<Identifiers, "date" | "month"> {
  const out = empty();
  readDates(text, out);
  return { date: out.date, month: out.month };
}

// ── postal addresses ──────────────────────────────────────────────────────

/** The words that end a street's name, with their abbreviations ("St.", "Rd"). */
const STREET_TYPE =
  "(?:Drive|Street|Road|Avenue|Boulevard|Lane|Way|Court|Place|Crescent|Close|Terrace|Highway|Parkway|Trail|Square|Circle|Grove|Gardens|Mews|Row|Alley|" +
  "(?:Dr|St|Rd|Ave|Av|Blvd|Ln|Ct|Pl|Cres|Terr|Hwy|Pkwy|Sq|Cir)\\.?)";
/** A word of a street's name: capitalised, or a numbered street ("5th"). */
const STREET_WORD = "(?:\\p{Lu}[\\p{L}'’-]*|\\d{1,3}(?:st|nd|rd|th))";
/** A word of a city's or region's name ("Springfield", "AB", "St. Albert"). */
const PLACE_WORD = "(?:(?:St|Ste|Mt|Ft)\\.?[ \\t]+)?\\p{Lu}[\\p{L}'’-]*(?![\\p{L}\\p{N}])";
const PLACE = `${PLACE_WORD}(?:[ \\t]+${PLACE_WORD}){0,2}`;
/** A Canadian postcode ("T4N 1A1") or a US ZIP ("95999", "95999-1234"). */
const POSTCODE = "(?:[A-Z]\\d[A-Z][ \\t]?\\d[A-Z]\\d|\\d{5}(?:-\\d{4})?)(?![\\p{L}\\p{N}])";
/** A province's or state's two-letter code ("AB", "NY"). */
const REGION = "[A-Z]{2}(?![\\p{L}\\p{N}])";
/**
 * A company's name up to its legal suffix ("Contoso Pharmacy Ltd"): after a
 * street's comma it is a company, never a city. A two-letter Latin suffix
 * ("AB", "SA") is left out: there it reads as a region code.
 */
const COMPANY =
  "(?:\\p{Lu}[\\p{L}\\p{N}&'’-]*[ \\t]+){0,4}(?:Ltd|Limited|GmbH|Inc|LLC|OOD|EOOD|EAD|Corp|PLC|SRL|Oy|ApS|ООД|ЕООД|АД|ЕАД)(?![\\p{L}\\p{N}])";
/**
 * A postal address: a house number, the street's capitalised words and its
 * type word ("12 Maple Grove Drive"), then its city and region parts and a
 * postcode — by commas ("…, Springfield, AB T4N 1A1"), or by spaces when they
 * end in a region code or a postcode ("… Springfield AB T4N 1A1"), so the
 * capitalised words of a next sentence are never taken for a city, nor a
 * company's name with its legal suffix ("… Drive, Contoso Pharmacy Ltd."). A full
 * stop ends it. A street with no city after it is one only where a punctuation
 * mark or the text's end follows ("ships to 12 Maple Grove Drive.", "… Drive
 * (rear door)"): a count or an amount before a name ("200 Google Drive files",
 * "1200 Acme Way Ltd") is no house number. A hyphen, an apostrophe or an
 * ampersand goes on with a name ("Drive-in", "Acme Way & Sons") and ends no
 * street. Read by its shape, never from a list of places: a name with no house
 * number before it ("Google Drive") is no address.
 */
const POSTAL_ADDRESS = new RegExp(
  `(?<![\\p{L}\\p{N}])\\d{1,6}[A-Za-z]?[ \\t]+(?:${STREET_WORD}[ \\t]+){1,4}${STREET_TYPE}(?![\\p{L}\\p{N}])` +
    `(?:[ \\t]+(?:NE|NW|SE|SW|N|S|E|W)(?![\\p{L}\\p{N}]))?` +
    `(?:(?:,[ \\t]*(?!${COMPANY})${PLACE}){1,3}(?:,?[ \\t]+${POSTCODE})?` +
    `|(?:,?[ \\t]+${PLACE_WORD}){0,3},?[ \\t]+(?:${REGION}(?:,?[ \\t]+${POSTCODE})?|${POSTCODE})` +
    `|(?=[ \\t]*(?:[.,;:!?()\\[\\]{}"“”«»–—\\r\\n]|$)))`,
  "gu",
);

/**
 * A text with its postal addresses blanked: a street or a city is no name of
 * a company, a person or a product, however capitalised. The blank breaks the
 * words on either side apart, so no name is made across it.
 */
export function withoutAddresses(text: string): string {
  return text.replace(POSTAL_ADDRESS, " ; ");
}

/** The identifiers a page title carries. */
export function titleIdentifiers(title: string | null | undefined): Identifiers {
  const out = empty();
  if (!title) return out;
  const rest = readDates(title, out);
  for (const raw of rest.split(/[\s,;:()[\]{}"'“”]+/)) {
    const tok = raw.replace(/^[#№]/, "").replace(/[.]+$/, "");
    if (tok === "") continue;
    const digits = (tok.match(/\d/g) ?? []).length;
    const letters = /[A-Za-z]/.test(tok);
    if (digits >= 5 || (letters && digits >= 3 && /^[A-Za-z0-9/-]+$/.test(tok))) {
      // A bare year is a date's part, not an identifier.
      if (/^(19|20)\d{2}$/.test(tok)) continue;
      out.ref.add(normRef(tok));
    }
  }
  return out;
}

// ── record pages ──────────────────────────────────────────────────────────

/** Page types that are never one record of many: what a person reads about a thing, not the thing's paper. */
const NON_RECORD_TYPES: ReadonlySet<string> = new Set(["entity", "synthesis", "decision", "howto"]);

const words = (alternatives: readonly string[]) =>
  new RegExp(`(?<![\\p{L}\\p{N}])(?:${alternatives.map((a) => a.replace(/ /g, "[\\s_-]*")).join("|")})(?![\\p{L}])`, "iu");

/** Title words that name a document of which there are many: the title alone makes the page a record. */
const RECORD_WORDS = words([
  "invoices?", "e-?invoices?", "inv", "pro ?formas?", "receipts?", "credit notes?", "debit notes?", "credit memos?",
  "waybills?", "air ?waybills?", "awb", "bills? of lading", "consignment notes?", "delivery notes?", "packing lists?",
  "customs declarations?", "export declarations?", "import declarations?", "customs entr(?:y|ies)",
  "bank transfers?", "wire transfers?", "payment orders?", "remittances?", "bank statements?", "account statements?",
  "card statements?", "statements? of account", "daily (?:sales )?reports?", "z ?reports?", "shift reports?",
  "end of day reports?", "purchase orders?", "order confirmations?", "payment confirmations?", "pay ?slips?",
  // Bulgarian: фактура, проформа, кредитно/дебитно известие, касова бележка, разписка, товарителница,
  // митническа/износна/експортна декларация, платежно нареждане, банково извлечение, дневен отчет.
  "фактур[аи]", "проформ[аи]", "кредитн[оия]+ извести[ея]", "дебитн[оия]+ извести[ея]", "касов[аи] бележк[аи]", "разписк[аи]",
  "товарителниц[аи]", "митническ[аи] декларации?я?", "износн[аи] декларации?я?", "експортн[аи] декларации?я?",
  "платежн[оия]+ нарежд(?:ане|ания)", "банков[оия]+ извлечени[ея]", "дневен отчет", "дневни отчети", "z ?отчети?",
]);

/** Words that name a document only next to an identifier: "correction draft 4100000318", "Statement 2026-09". */
const DOCUMENT_WORDS = words([
  "drafts?", "corrections?", "corrective", "declarations?", "transfers?", "statements?", "reports?", "orders?", "bills?",
  "shipments?", "parcels?", "consignments?", "payments?", "payouts?", "refunds?", "quotes?", "quotations?", "vouchers?",
  "tickets?", "bookings?", "settlements?", "deposits?", "withdrawals?", "filings?", "returns?",
  "декларации?я?", "извлечени[ея]", "отчети?", "преводи?", "поръчк[аи]", "плащан(?:е|ия)", "протоколи?",
]);

/** Words of a page ABOUT such documents, not one of them: "Invoice process", "Receipt policy", "Waybill template". */
const TOPIC_WORDS = words([
  "process(?:es|ing)?", "polic(?:y|ies)", "procedures?", "rules?", "templates?", "guides?", "guidelines?", "how ?to",
  "workflows?", "overview", "checklists?", "formats?", "requirements?", "numbering", "setup", "settings", "system", "faq",
  "процес", "политика", "правила", "шаблон", "ръководство", "инструкци[яи]",
]);

/** Whether a title is about documents rather than one of them ("Invoice process", "Receipt policy", "Waybill template"). */
export function topicTitle(title: string | null | undefined): boolean {
  return !!title && TOPIC_WORDS.test(title);
}

/**
 * Whether a page is a RECORD — one document of many alike (an invoice, a
 * receipt, a waybill, a declaration, a transfer, a statement, a day's report):
 * its title names such a document, or names a draft, a correction, a report,
 * an order … next to an identifier (a reference, a day or a month). An
 * entity, a synthesis, a decision or a how-to page never is, nor a page about
 * such documents ("Invoice process", "Receipt policy").
 */
export function recordPage(title: string | null | undefined, type?: string | null): boolean {
  if (!title || (type && NON_RECORD_TYPES.has(type)) || TOPIC_WORDS.test(title)) return false;
  if (RECORD_WORDS.test(title)) return true;
  if (!DOCUMENT_WORDS.test(title)) return false;
  const ids = titleIdentifiers(title);
  return ids.ref.size + ids.date.size + ids.month.size > 0;
}

// ── claims, sides, pairs ──────────────────────────────────────────────────

/** A reference that looks like a code, not an amount: six digits or more, or letters with three digits or more. */
function codeShaped(tok: string): boolean {
  const digits = (tok.match(/\d/g) ?? []).length;
  return digits >= 6 || (/[A-Za-z]/.test(tok) && digits >= 3);
}

/** The references a claim text carries after a reference word. Dates in a claim are left out on purpose. */
export function claimIdentifiers(text: string): Identifiers {
  const out = empty();
  const rest = readDates(text, empty());
  for (const re of [REF_AFTER_WORD, HASH_REF]) {
    re.lastIndex = 0;
    for (const m of rest.matchAll(re)) {
      const tok = m[1].replace(/[-/]+$/, "");
      if (!codeShaped(tok)) continue;
      out.ref.add(normRef(tok));
    }
  }
  return out;
}

/** An invoice's number after the word ("cites invoice INV-2026-0031", "фактура № 0000123456"), or one that is written as an invoice's ("INV-2026-0031"). */
const INVOICE_REFS = [
  new RegExp(`(?:^|[^\\p{L}])(?:invoice|e-?invoice|proforma|фактура|фактурата|фактури)\\s*[:#№]?\\s*([A-Za-z]{0,6}[-/]?\\d[\\dA-Za-z/-]{2,})`, "giu"),
  /(?<![\p{L}\p{N}])(inv[-/]?\d[\dA-Za-z/-]{2,})/giu,
];

/** The invoices a claim text cites by number: each as a reference ({@link sharedReference} reads it) and as written. */
export function invoiceCitations(text: string): Array<{ ref: string; written: string }> {
  const rest = readDates(text, empty());
  const out: Array<{ ref: string; written: string }> = [];
  for (const re of INVOICE_REFS) {
    for (const m of rest.matchAll(re)) {
      const tok = m[1].replace(/[-/]+$/, "");
      const ref = normRef(tok);
      if (codeShaped(tok) && !out.some((x) => x.ref === ref)) out.push({ ref, written: tok });
    }
  }
  return out;
}

function merge(a: Identifiers, b: Identifiers): Identifiers {
  return {
    date: new Set([...a.date, ...b.date]),
    month: new Set([...a.month, ...b.month]),
    ref: new Set([...a.ref, ...b.ref]),
    record: a.record || b.record,
  };
}

/** Everything one side of a pair is identified by: its page title's identifiers and its claim's, and whether its page is a record. */
export function sideIdentifiers(title: string | null | undefined, text: string, type?: string | null): Identifiers {
  return { ...merge(titleIdentifiers(title), claimIdentifiers(text)), record: recordPage(title, type) };
}

/** The fewest digits that make a reference's number its own, whatever letters and separators it is written with. */
const MIN_REF_DIGITS = 6;

/**
 * One reference written two ways: the same, or digits that agree — six or
 * more, one the tail of the other ("AC-INV-2026-000123" in a title and
 * "invoice 2026-000123" in a claim). Errs towards one thing: a pair is kept.
 * Leading zeros are padding, not digits: "INV-000001" is no tail of "INV-1000001".
 */
function sameRef(x: string, y: string): boolean {
  if (x === y) return true;
  const dx = x.replace(/\D/g, "").replace(/^0+/, "");
  const dy = y.replace(/\D/g, "").replace(/^0+/, "");
  const [short, long] = dx.length <= dy.length ? [dx, dy] : [dy, dx];
  return short.length >= MIN_REF_DIGITS && long.endsWith(short);
}

function sharedRef(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  for (const x of a) for (const y of b) if (sameRef(x, y)) return true;
  return false;
}

/** Whether two sets of references name one thing: a reference on both sides, however each is written. */
export function sharedReference(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  return sharedRef(a, b);
}

function disjoint(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size === 0 || b.size === 0) return false;
  for (const x of a) if (b.has(x)) return false;
  return true;
}

// ── document numbers ──────────────────────────────────────────────────────

const inflected = (stems: string, endings: string) => `(?:${stems})(?:${endings})?`;
/** The words a document's or a record's number stands behind, in English and Bulgarian, and an invoice's in the languages a supplier may write. */
const NUMBERED_DOCUMENT = new RegExp(
  `^(?:${[
    inflected("invoice|proforma|order|waybill|airwaybill|declaration|receipt|note|memo|voucher|contract|agreement|shipment|parcel|consignment|tracking|transfer|transaction|statement|offer|quote|quotation|ticket|protocol|certificate|document|record|bill|payment|booking|entry|ref|reference", "s"),
    "inv|po|awb|cmr|mrn|entries|faktura(?:ta)?|fakturi(?:te)?|factura|facture|fattura|factuur|rechnung|por[au]chka(?:ta)?|tovaritelnitsa(?:ta)?",
    inflected("фактур|проформ|поръчк|товарителниц|разписк|бележк|пратк|оферт", "а|и|ата|ите"),
    inflected("деклараци", "я|и|ята|ите"),
    inflected("протокол|договор|превод|документ|сертификат|запис", "а|ът|и|ите"),
    inflected("извести|нареждани|плащани|извлечени", "е|я|ето|ята"),
  ].join("|")})$`,
  "iu",
);
/** What may stand between such a word and its number, and names a number by itself: "invoice no. 417", "№ 417". */
const NUMBER_WORD = /^(?:no|nr|num|number|номер(?:а|ът)?|id|code|код)$/iu;
const MONEY = /(?:€|\$|£|(?<!\p{L})(?:EUR|USD|BGN|GBP|лв\.?))\s?\d[\d.,]*|\d[\d.,]*\s?(?:€|\$|£|%|(?:EUR|USD|BGN|GBP|лв|лева|евро)(?![\p{L}\p{N}]))(?!\s?\d)/giu;
/** Behind a whole number that a currency follows: "invoice 417 EUR" may still be invoice 417, where "payment 660 EUR" is an amount. */
const AMOUNT = "\u00a4";
/** What one number may be spaced or dashed with. */
const JOINT = "[\\s\\p{Pd}\\u2212./_]";
/**
 * A company's own number behind its word, spaced or not: seven digits or more
 * ("VAT 20" is a rate), with the letters some countries write in it
 * ("NL123456789B01", "ESB12345678"), or an IBAN. Two documents of one company
 * both carry it.
 */
const COMPANY_NUMBER = new RegExp(
  "(?<!\\p{L})(?:vat|tin|eik|еик|bulstat|булстат|uic|ддс|iban|tax|company)(?!\\p{L})" +
    "(?:[^\\p{L}\\p{N},;]*(?:no|nr|num|number|номер(?:а|ът)?|id|code|код|reg|registration|identification|is|was|е)(?!\\p{L}))*[^\\p{L}\\p{N},;]*" +
    "(?:([a-z]{2}\\d{2}[ -]?[a-z0-9]{4}(?:[ -]?(?=[a-z]*\\d)[a-z0-9]{4}){2,6}(?:[ -]?\\d{1,3})?(?![\\p{L}\\p{N}]))|" +
    `(?:(?:at|be|bg|ch|cy|cz|de|dk|ee|el|es|eu|fi|fr|gb|gr|hr|hu|ie|it|lt|lu|lv|mt|nl|pl|pt|ro|se|si|sk|xi)(?:${JOINT}*[a-z]{1,2})?${JOINT}*)?(\\d+(?:${JOINT}+\\d+)*)(${JOINT}*b${JOINT}*\\d{2}(?![\\p{L}\\p{N}]))?)`,
  "giu",
);

const plainText = (text: string) => text.normalize("NFKC").replace(/[\u00ad\u200b-\u200d\u2060\ufeff]/g, "").replace(/#/g, " no ").replace(/\s+/g, " ");
const plainNumber = (digits: string) => digits.replace(/^0+(?=\d)/, "");

/** The companies' own numbers in these texts; `branches` with the few digits of a branch behind them ("123456789 0001"), which may be something else's. */
function companyNumbers(texts: readonly string[]): { own: string[]; branches: string[] } {
  const [own, branches] = [new Set<string>(), new Set<string>()];
  for (const text of texts) {
    for (const [, iban, number, tail] of plainText(text).matchAll(COMPANY_NUMBER)) {
      if (iban) own.add(iban.replace(/[ -]/g, "").toLowerCase());
      const groups = number?.match(/\d+/g) ?? [];
      let digits = "";
      let used = 0;
      // "EIK 123 456 789 417 boxes": it ends with the group that makes it long enough. A day is none.
      for (const group of groups.length > 1 && year(groups[0] ?? "") ? [] : groups) {
        digits += group;
        used += 1;
        if (digits.length >= (digits === group ? 7 : 9)) break;
      }
      if (digits.length < 7) continue;
      own.add(plainNumber(digits));
      if (tail && used === groups.length) own.add(plainNumber(digits) + tail.replace(/[^a-z0-9]/giu, "").toLowerCase());
      if (/^00\d{1,2}$/.test(groups[used] ?? "")) branches.add(plainNumber(digits + groups[used]));
    }
  }
  return { own: [...own], branches: [...branches] };
}

/** A pattern that finds each of these numbers however it is spaced; null for none. */
function spelled(numbers: readonly string[]): RegExp | null {
  if (numbers.length === 0) return null;
  const spaced = [...numbers].sort((a, b) => b.length - a.length).map((n) => [...n].join(`${JOINT}*`));
  return new RegExp(`(?<!\\p{N})0*(?:${spaced.join("|")})(?!\\p{N})`, "giu");
}

interface DocumentNumbers {
  /** Every number of three digits or more, its groups one by one and joined: "2026 000417" is 417 and 2026000417. */
  long: Set<string>;
  /** Any number with the letters directly before it ("so12"; "#12" behind a document's word), where the two belong together. */
  lettered: Set<string>;
  /** The same behind an ordinary word: "for 12" is a count, unless the other side writes "FOR-12". */
  loose: Set<string>;
  /** A document is named by its number. */
  named: boolean;
}

/** The numbers in these texts that may be a document's: without amounts, days, years and the companies' own. */
function documentNumbers(texts: readonly string[], own: RegExp | null): DocumentNumbers {
  const out: DocumentNumbers = { long: new Set(), lettered: new Set(), loose: new Set(), named: false };
  /** `days`: the text with its days, for a number a day would eat ("INV-2026-05"). */
  const read = (text: string, days: boolean) => {
    const none = { letters: [] as string[], doc: false, tight: false, upper: false, plural: false, sum: false };
    let before = none;
    let lead = none;
    let groups: string[] = [];
    let numbered = false;
    let last = "";
    const tokens = text.match(/\p{L}+|\d+|[^\p{L}\d]+/gu) ?? [];
    for (const [i, token] of tokens.entries()) {
      if (/^\d/.test(token)) {
        if (groups.length === 0 || groups.length > 20) [lead, groups] = [groups.length === 0 ? before : none, []];
        const behind = lead.letters.includes("#");
        const amount = tokens[i + 1]?.startsWith(AMOUNT) ?? false;
        // "Invoice 417 300 EUR" may be 417300 too, but 300 is an amount.
        const apart = amount && groups.length > 0 && /\s/.test(tokens[i - 1] ?? "");
        groups.push(token);
        if (amount && (lead.sum || !(behind || lead.tight))) {
          // "AB 417 EUR" is a number only where the other side writes "AB-417".
          if (groups.length === 1) for (const letters of lead.letters) if (letters !== "#") out.loose.add(letters + plainNumber(token));
          [before, groups] = [none, []];
          continue;
        }
        for (let k = 0; k < (apart ? 1 : groups.length); k++) {
          const digits = groups.slice(k).join("");
          const [number, undated] = [plainNumber(digits), groups.slice(k).filter((g) => !year(g)).join("")];
          const led = k === 0 || (k === 1 && year(groups[0]));
          if (!days && undated !== "" && digits.length >= 3) out.long.add(number);
          // "Invoice 202605" may be the other side's "2026-05"; two sides that both only name that month are no document.
          if (days && digits.length >= 5) {
            if (led && (behind || lead.tight)) out.lettered.add(number);
            else if (digits.length < 8) out.loose.add(number);
          }
          // "Orders 2026" are a year's, and so is the first part of "INV-2026-0012".
          const only = undated === "" && ((!lead.tight && (!behind || lead.plural)) || (/^[^\p{L},;]+$/u.test(tokens[i + 1] ?? "") && /^\d/.test(tokens[i + 2] ?? "")));
          if (days || !led || only) continue;
          for (const letters of lead.letters) (behind || lead.tight || lead.upper ? out.lettered : out.loose).add(letters + number);
          if (!amount && (lead.doc || (behind && digits.length >= 3 && numbered))) out.named = true;
        }
        // "Orders 12, 13 and 14": each of them is one.
        before = before.plural ? { ...before, tight: false } : none;
        if (amount) groups = [];
      } else if (/^\p{L}/u.test(token)) {
        const [upper, behind] = [/\p{Lu}/u.test(token), before.letters.includes("#")];
        groups = [];
        if (NUMBERED_DOCUMENT.test(token)) before = { letters: ["#"], doc: true, tight: true, upper, plural: /(?:s|и|ите)$/iu.test(token), sum: /^(?:payment|плащани)/iu.test(token) };
        else if (NUMBER_WORD.test(token)) [before, numbered] = [{ ...before, letters: [...before.letters, "#"], tight: true, sum: false }, true];
        // "The invoice number is 417"; "the order is 417" may be an amount.
        else if (behind && /^(?:is|was|е)$/iu.test(token)) before = { ...before, doc: before.doc && numbered, sum: !numbered };
        else if (!(before.plural && /^\d/.test(last) && /^(?:and|и)$/iu.test(token))) {
          const prefix = behind && /^\p{Lu}{1,6}$/u.test(token);
          before = monthNumber(token) !== null ? none : { letters: [...(prefix ? ["#"] : []), token.toLowerCase()], doc: prefix && before.doc, tight: true, upper, plural: false, sum: false };
        }
      } else {
        if (/[,;]/.test(token)) [before, numbered, groups] = [before.plural && /^\d/.test(last) ? before : none, false, []];
        else if (/\s/.test(token)) before = { ...before, tight: false };
      }
      if (/[\p{L}\d]/u.test(token)) last = token;
    }
  };
  for (const text of texts) {
    const plain = plainText(text);
    // "660.50 EUR" is an amount wherever it stands.
    const rest = (own ? plain.replace(own, " ; ") : plain).replace(MONEY, (sum) => {
      const whole = /^(\d+(?:\.\d{3,}|(?:\.\d+){2,})?)\s?[^\d\s.,%]/.exec(sum)?.[1];
      return whole ? `${whole.replace(/\./g, "")}${AMOUNT} ; ` : " ; ";
    });
    read(withoutDates(rest), false);
    read(rest, true);
  }
  return out;
}

/** Whether these texts of one side name a document by its number; "payment 660 EUR" is an amount. */
export function namesDocument(texts: readonly string[]): boolean {
  const { own, branches } = companyNumbers(texts);
  return documentNumbers(texts, spelled([...own, ...branches])).named;
}

/**
 * Whether two sides may name one document or record by its number, however
 * each writes it: any number of three digits or more on both, or a shorter one
 * with the same letters before it ("SO12", "SO 12", "SO-12"). Broad on
 * purpose, for a doubt means "the same one" here. Amounts, days, years and a
 * company's own numbers (VAT, EIK, IBAN), named so on either side, are none.
 */
export function sharesDocumentNumber(a: readonly string[], b: readonly string[]): boolean {
  const [mine, theirs] = [companyNumbers(a), companyNumbers(b)];
  // "EIK 123456789 0012" on one side alone may end with the other's invoice.
  const own = spelled([...mine.own, ...theirs.own, ...mine.branches.filter((n) => theirs.branches.includes(n))]);
  const [x, y] = [documentNumbers(a, own), documentNumbers(b, own)];
  const lettered = (p: DocumentNumbers, q: DocumentNumbers) => [...p.lettered].some((n) => q.lettered.has(n) || q.loose.has(n));
  return sharedRef(x.long, y.long) || lettered(x, y) || lettered(y, x);
}

/** The reason {@link differentSubjects} gives two record pages that share no reference. */
export const DIFFERENT_RECORDS = "different records (no shared reference)";

/**
 * Why two sides are about different things, or null when nothing says so:
 * different refs (waybill, invoice, transfer, order numbers), different days,
 * different months (a day's month counts as its month), or two record pages
 * with no reference in common.
 */
export function differentSubjects(a: Identifiers, b: Identifiers): string | null {
  // One reference on both sides: the same thing, whatever its dates say.
  if (sharedRef(a.ref, b.ref)) return null;
  if (a.ref.size > 0 && b.ref.size > 0) return "different identifiers";
  if (disjoint(a.date, b.date)) return "different dates";
  const months = (x: Identifiers) => new Set([...x.month, ...[...x.date].map((d) => d.slice(0, 7))]);
  const ma = months(a);
  const mb = months(b);
  if (a.month.size + b.month.size > 0 && disjoint(ma, mb)) return "different months";
  // Two invoices, two receipts, two declarations: one document only when a reference says so.
  if (a.record && b.record) return DIFFERENT_RECORDS;
  return null;
}

/** One side of a pair: its page's title (and type, when known) and its claim text. */
export interface PairSide {
  title?: string | null;
  type?: string | null;
  text: string;
}

/** Shorthand: different subjects for two (title, type, claim text) sides. */
export function differentSubjectSides(a: PairSide, b: PairSide): string | null {
  return differentSubjects(sideIdentifiers(a.title, a.text, a.type), sideIdentifiers(b.title, b.text, b.type));
}

/** The resolution note an item closed by this filter carries. */
export const IDENTIFIER_FILTER_NOTE = "auto: different subjects (identifier filter)";
/** The note of an item closed because its two sides are two record pages with no reference in common. */
export const RECORD_FILTER_NOTE = "auto: different records, no shared reference (identifier filter)";
