/** Cells of one GFM table row: outer pipes dropped, split on unescaped `|`, `\|` kept as a literal pipe. */
export function tableCells(line: string): string[] {
  const row = line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '');
  return row.split(/(?<!\\)\|/).map((c) => c.replace(/\\\|/g, '|').trim());
}
