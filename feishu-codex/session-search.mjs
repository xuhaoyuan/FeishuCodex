// Only list metadata is searchable. A preview can be the first user message,
// so never turn it into a display title or include it in serialized menu data.
export function searchRow(id, cwd, updatedAt, title, preview) {
  const name = typeof title === 'string' ? title.slice(0, 512).replace(/\s+/gu, ' ').trim() : '';
  const row = {id, cwd, updatedAt, title:name || '未命名会话'};
  if (typeof preview === 'string') Object.defineProperty(row, 'preview', {value:preview.slice(0, 1024)});
  return row;
}

const fold = text => typeof text === 'string' ? text.normalize('NFKC').toLowerCase() : '';
const recency = row => Number.isFinite(row.updatedAt) ? row.updatedAt : 0;

export function searchSessions(rows, query) {
  const terms = [...new Set(fold(query).split(/\s+/u).filter(Boolean))];
  const matches = [];
  for (const {preview, ...row} of rows) {
    const title = fold(row.title);
    const start = fold(preview);
    let titleHits = 0;
    if (terms.every(term => {
      if (title.includes(term)) { titleHits++; return true; }
      return start.includes(term);
    })) matches.push({row, titleHits});
  }
  // Stable ties preserve the order supplied by the CLI, including when
  // timestamps are unavailable. A blank query never reorders the listing.
  if (terms.length) matches.sort((a, b) => b.titleHits - a.titleHits || recency(b.row) - recency(a.row));
  return matches.map(match => match.row);
}
