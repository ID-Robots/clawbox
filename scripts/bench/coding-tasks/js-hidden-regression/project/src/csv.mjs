// Tiny CSV reader for the contacts import.

/** Split one CSV line into its fields. */
export function parseLine(line) {
  return line.split(",");
}

/** Rows of a CSV text as objects keyed by the header line. */
export function parseCsv(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.length > 0);
  if (!lines.length) return [];
  const [header, ...rows] = lines.map(parseLine);
  return rows.map((fields) => Object.fromEntries(header.map((name, i) => [name, fields[i] ?? ""])));
}
