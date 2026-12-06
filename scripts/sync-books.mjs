import fs from 'node:fs';
import path from 'node:path';

const CHUNK_SIZE = 1000;
const GUTENDEX_PAGES = 20; // ~640 buku per run
const DOAB_PAGES = 15;     // ~300 buku per run

const ROOT = process.cwd();
const CHUNKS_DIR = path.join(ROOT, 'chunks');
const MANIFEST_PATH = path.join(ROOT, 'manifest.json');

fs.mkdirSync(CHUNKS_DIR, { recursive: true });

async function fetchJson(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'KialdevaroBookLibrary/2.0' }
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} (${url})`);
  return res.json();
}

function fromGutendex(item, timestamp) {
  const f = item.formats || {};
  const htmlUrl = f['text/html'] || f['text/html; charset=utf-8'] || '';
  const txtUrl = f['text/plain; charset=utf-8'] || f['text/plain'] || '';
  const epubUrl = f['application/epub+zip'] || '';
  const cover = f['image/jpeg'] || `https://www.gutenberg.org/cache/epub/${item.id}/pg${item.id}.cover.medium.jpg`;
  const pageUrl = `https://www.gutenberg.org/ebooks/${item.id}`;

  return {
    id: `gutendex-${item.id}`,
    source: 'Gutendex',
    title: item.title || 'Tanpa Judul',
    author: (item.authors || []).map(a => a.name).join(', ') || 'Penulis Anonim',
    cover,
    readUrl: htmlUrl || txtUrl || pageUrl,
    textUrl: txtUrl || htmlUrl || '',
    downloadUrl: epubUrl || txtUrl || pageUrl,
    sourceUrl: pageUrl,
    summary: (Array.isArray(item.summaries) && item.summaries[0]) || `Buku Public Domain Project Gutenberg (#${item.id}).`,
    subjects: Array.isArray(item.subjects) ? item.subjects.slice(0, 8) : [],
    languages: (item.languages || ['en']).join(', ').toUpperCase(),
    addedAt: timestamp,
    fullAccess: true
  };
}

function fromDoab(row, idx, timestamp) {
  const rawId = row.handle || row.uuid || row.id || `item-${idx}`;
  const handle = String(rawId).replace(/^.*handle\//, '');
  const url = handle ? `https://directory.doabooks.org/handle/${handle}` : 'https://directory.doabooks.org';
  const authors = Array.isArray(row.author) ? row.author.join(', ') : (row.author || 'Penulis Akademik');
  const subjects = Array.isArray(row.subject) ? row.subject.slice(0, 8) : (row.subject ? [row.subject] : ['Open Access']);

  return {
    id: `doab-${handle || idx}`,
    source: 'DOAB',
    title: row.name || row.title || 'Tanpa Judul',
    author: authors,
    cover: 'https://cdn-icons-png.flaticon.com/512/13/13973.png',
    readUrl: url,
    textUrl: '',
    downloadUrl: url,
    sourceUrl: url,
    summary: row.abstract || 'Buku Open Access berlisensi terbuka dari Directory of Open Access Books (DOAB).',
    subjects,
    languages: String(row.language || 'EN').toUpperCase(),
    addedAt: timestamp,
    fullAccess: true
  };
}

async function fetchGutendexLatest(timestamp) {
  const list = [];
  let url = 'https://gutendex.com/books?sort=popular&page=1';
  for (let p = 1; p <= GUTENDEX_PAGES && url; p++) {
    try {
      const data = await fetchJson(url);
      for (const r of (data.results || [])) list.push(fromGutendex(r, timestamp));
      url = data.next;
    } catch {
      break;
    }
  }
  return list;
}

async function fetchDoabLatest(timestamp) {
  const list = [];
  for (let page = 0; page < DOAB_PAGES; page++) {
    try {
      const offset = page * 20;
      const url = `https://directory.doabooks.org/rest/search?query=*:*&expand=metadata&limit=20&offset=${offset}`;
      const data = await fetchJson(url);
      const rows = Array.isArray(data) ? data : (data.items || data.results || []);
      if (!rows.length) break;
      rows.forEach((r, idx) => list.push(fromDoab(r, offset + idx, timestamp)));
    } catch {
      break;
    }
  }
  return list;
}

function loadExistingBooks() {
  if (!fs.existsSync(CHUNKS_DIR)) return [];
  const files = fs.readdirSync(CHUNKS_DIR).filter(f => f.endsWith('.json')).sort();
  const existing = [];
  for (const f of files) {
    try {
      const arr = JSON.parse(fs.readFileSync(path.join(CHUNKS_DIR, f), 'utf8'));
      if (Array.isArray(arr)) existing.push(...arr);
    } catch {}
  }
  return existing;
}

async function main() {
  const now = new Date().toISOString();
  const [gBooks, dBooks] = await Promise.all([
    fetchGutendexLatest(now),
    fetchDoabLatest(now)
  ]);

  // Update terbaru selalu ditaruh di paling depan, lalu digabung dengan data lama tanpa duplikat ID
  const freshFront = [...gBooks, ...dBooks];
  const oldBooks = loadExistingBooks();

  const seen = new Set();
  const mergedNewestFirst = [];
  for (const item of [...freshFront, ...oldBooks]) {
    if (!item || !item.id || seen.has(item.id)) continue;
    seen.add(item.id);
    mergedNewestFirst.push(item);
  }

  for (const f of fs.readdirSync(CHUNKS_DIR)) {
    if (f.endsWith('.json')) fs.unlinkSync(path.join(CHUNKS_DIR, f));
  }

  const chunkMeta = [];
  for (let i = 0; i < mergedNewestFirst.length; i += CHUNK_SIZE) {
    const slice = mergedNewestFirst.slice(i, i + CHUNK_SIZE);
    const num = String(Math.floor(i / CHUNK_SIZE) + 1).padStart(3, '0');
    const filename = `chunk-${num}.json`;
    fs.writeFileSync(path.join(CHUNKS_DIR, filename), JSON.stringify(slice), 'utf8');
    chunkMeta.push({
      file: `chunks/${filename}`,
      count: slice.length,
      isLatestFront: i === 0
    });
  }

  const manifest = {
    updatedAt: now,
    order: 'newest-first',
    chunkSize: CHUNK_SIZE,
    totalBooks: mergedNewestFirst.length,
    latestBatchCount: freshFront.length,
    chunks: chunkMeta
  };

  fs.writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2), 'utf8');
  console.log(`Selesai: ${mergedNewestFirst.length} buku (${freshFront.length} update terbaru di paling depan) -> ${chunkMeta.length} chunk.`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
