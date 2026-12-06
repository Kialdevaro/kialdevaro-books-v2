import fs from 'node:fs';
import path from 'node:path';

const CHUNK_SIZE = 1000;
const GUTENDEX_PAGES_PER_RUN = 15; // ~480 buku per run
const DOAB_PAGES_PER_RUN = 10;     // ~200 buku per run
const FETCH_TIMEOUT_MS = 6000;

const ROOT = process.cwd();
const CHUNKS_DIR = path.join(ROOT, 'chunks');
const MANIFEST_PATH = path.join(ROOT, 'manifest.json');

fs.mkdirSync(CHUNKS_DIR, { recursive: true });

async function fetchJson(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'KialdevaroDigitalArchive/2.2' }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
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
    summary: (Array.isArray(item.summaries) && item.summaries[0]) || `Arsip buku Public Domain Project Gutenberg (#${item.id}).`,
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

function readPreviousManifest() {
  try {
    if (fs.existsSync(MANIFEST_PATH)) {
      return JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
    }
  } catch {}
  return {};
}

async function fetchGutendexBatch(startPage, timestamp) {
  const urls = [];
  for (let p = startPage; p < startPage + GUTENDEX_PAGES_PER_RUN; p++) {
    urls.push(`https://gutendex.com/books?page=${p}`);
  }
  const results = await Promise.allSettled(urls.map(u => fetchJson(u)));
  const list = [];
  for (const r of results) {
    if (r.status === 'fulfilled' && Array.isArray(r.value?.results)) {
      for (const item of r.value.results) {
        list.push(fromGutendex(item, timestamp));
      }
    }
  }
  return list;
}

async function fetchDoabBatch(startOffsetPage, timestamp) {
  const urls = [];
  for (let i = 0; i < DOAB_PAGES_PER_RUN; i++) {
    const offset = (startOffsetPage + i) * 20;
    urls.push(`https://directory.doabooks.org/rest/search?query=*:*&expand=metadata&limit=20&offset=${offset}`);
  }
  const results = await Promise.allSettled(urls.map(u => fetchJson(u)));
  const list = [];
  results.forEach((r, idx) => {
    if (r.status === 'fulfilled') {
      const rows = Array.isArray(r.value) ? r.value : (r.value?.items || r.value?.results || []);
      rows.forEach((row, rIdx) => {
        list.push(fromDoab(row, (startOffsetPage + idx) * 20 + rIdx, timestamp));
      });
    }
  });
  return list;
}

async function main() {
  const startedAt = Date.now();
  const now = new Date().toISOString();
  const prevManifest = readPreviousManifest();

  // Putar offset halaman tiap run agar katalog terus bertambah secara bertahap
  const nextGutendexStart = ((prevManifest.nextGutendexPage || 1) % 200) || 1;
  const nextDoabStart = ((prevManifest.nextDoabPage || 0) % 200);

  const [gFresh, dFresh] = await Promise.all([
    fetchGutendexBatch(nextGutendexStart, now),
    fetchDoabBatch(nextDoabStart, now)
  ]);

  // Item terbaru selalu diletakkan di bagian paling depan
  const newestBatch = [...gFresh, ...dFresh];
  const oldArchive = loadExistingBooks();

  const seen = new Set();
  const merged = [];
  for (const book of [...newestBatch, ...oldArchive]) {
    if (!book || !book.id || seen.has(book.id)) continue;
    seen.add(book.id);
    merged.push(book);
  }

  for (const f of fs.readdirSync(CHUNKS_DIR)) {
    if (f.endsWith('.json')) fs.unlinkSync(path.join(CHUNKS_DIR, f));
  }

  const chunks = [];
  for (let i = 0; i < merged.length; i += CHUNK_SIZE) {
    const slice = merged.slice(i, i + CHUNK_SIZE);
    const num = String(Math.floor(i / CHUNK_SIZE) + 1).padStart(3, '0');
    const filename = `chunk-${num}.json`;
    fs.writeFileSync(path.join(CHUNKS_DIR, filename), JSON.stringify(slice), 'utf8');
    chunks.push({
      file: `chunks/${filename}`,
      count: slice.length,
      frontLatest: i === 0
    });
  }

  const manifest = {
    updatedAt: now,
    order: 'newest-first',
    chunkSize: CHUNK_SIZE,
    totalBooks: merged.length,
    newInThisRun: newestBatch.length,
    nextGutendexPage: nextGutendexStart + GUTENDEX_PAGES_PER_RUN,
    nextDoabPage: nextDoabStart + DOAB_PAGES_PER_RUN,
    chunks
  };

  fs.writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2), 'utf8');
  const sec = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(`Selesai (${sec}s): Total ${merged.length} buku | Baru di depan: ${newestBatch.length} | Total chunk: ${chunks.length}`);
}

main().catch(err => {
  console.error('Gagal:', err);
  process.exit(1);
});
