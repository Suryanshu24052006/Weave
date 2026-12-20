/** Where `query` starts in `text`, without overlaps. A pattern keeps positions right for letters whose case changes their length. */
export function findAll(text: string, query: string, exact = false): number[] {
  if (!query) return [];
  return [...text.matchAll(new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), exact ? 'g' : 'gi'))].map((m) => m.index);
}
export function count(text: string) {
  const words = text.match(/[\p{L}\p{N}]+(?:['’.-][\p{L}\p{N}]+)*/gu)?.length ?? 0;
  return { words, letters: [...text].length, minutes: Math.max(1, Math.round(words / 220)) };
}
/** Where each line touched by a selection starts. A line the selection only just reaches does not count. */
export function lineStarts(text: string, from: number, to: number): number[] {
  const starts = [from ? text.lastIndexOf('\n', from - 1) + 1 : 0];
  for (let k = text.indexOf('\n', from); k >= 0 && k + 1 < to; k = text.indexOf('\n', k + 1)) starts.push(k + 1);
  return starts;
}
