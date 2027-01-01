import { access, copyFile, rename, rm } from 'node:fs/promises';
import { readFileSync, renameSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync, backupDatabase, isDamagedDatabaseError } from './sqlite.mjs';
import { readLegacyLibrary, legacyFiles, recoveryMessages, preserveDamaged } from './library.mjs';
import { refreshSampleMetadata } from './metadata.mjs';
import { joinedWord, matchesJoined, searchWords } from './search.mjs';
import { loopBars, needsReview, sameScaleKeys } from '../public/harmony.js';

export const catalogueFiles = { database: 'library.sqlite', backup: 'library.backup.sqlite' };
// 1: first SQLite catalogue. 2: beat grids and loop lengths. 3: name-order index.
const schemaVersion = 3;
// Bump when a stored value derived from the record (loop_bars, conflict) changes rule,
// so every row is rewritten once on the next start.
const derivedVersion = 2;
const sidecars = ['-wal', '-shm', '-journal'];
const fingerprintToleranceMs = 2000;

// IF NOT EXISTS: the migration may meet a catalogue that already has it.
const nameIndex = 'CREATE INDEX IF NOT EXISTS samples_name ON samples(name_key, name_case, seq, demo, root);';

const schema = `
CREATE TABLE samples (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  path TEXT NOT NULL,
  root TEXT,
  filename TEXT NOT NULL,
  name_key TEXT NOT NULL,
  name_case TEXT NOT NULL,
  type TEXT,
  bpm REAL,
  musical_key TEXT,
  bpm_source TEXT,
  conflicts TEXT,
  duration REAL,
  size INTEGER,
  mtime REAL,
  demo INTEGER NOT NULL DEFAULT 0,
  missing INTEGER NOT NULL DEFAULT 0,
  invalid INTEGER NOT NULL DEFAULT 0,
  conflict INTEGER NOT NULL DEFAULT 0,
  search TEXT NOT NULL,
  analysis_status TEXT,
  analysis_version INTEGER,
  loop_bars INTEGER
);
CREATE INDEX samples_path ON samples(path);
CREATE INDEX samples_root ON samples(root);
CREATE INDEX samples_fingerprint ON samples(size, mtime);
-- The collection's default order. demo and root ride along so browsing a
-- source, and counting it, never leaves the index.
${nameIndex}
-- Full records live apart from the filter columns so scans and sorts stay small.
CREATE TABLE sample_records (seq INTEGER PRIMARY KEY, data TEXT NOT NULL, peaks BLOB, beats BLOB);
CREATE TABLE folders (seq INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE, name TEXT NOT NULL);
CREATE TABLE favorites (seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE);
CREATE TABLE sets (seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, data TEXT NOT NULL);
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
PRAGMA user_version = ${schemaVersion};
`;
const requiredTables = ['samples', 'sample_records', 'folders', 'favorites', 'sets', 'meta'];

// Steps that bring a catalogue saved at version n - 1 up to version n.
const migrations = {
  2: `
ALTER TABLE samples ADD COLUMN loop_bars INTEGER;
ALTER TABLE sample_records ADD COLUMN beats BLOB;
`,
  3: nameIndex
};

const sampleColumns = [
  'id', 'path', 'root', 'filename', 'name_key', 'name_case', 'type', 'bpm', 'musical_key', 'bpm_source', 'conflicts',
  'duration', 'size', 'mtime', 'demo', 'missing', 'invalid', 'conflict', 'search', 'analysis_status', 'analysis_version', 'loop_bars'
];
const upsertSample = `INSERT INTO samples (${sampleColumns.join(', ')}) VALUES (${sampleColumns.map(() => '?').join(', ')})
  ON CONFLICT(id) DO UPDATE SET ${sampleColumns.slice(1).map(column => `${column} = excluded.${column}`).join(', ')}
  RETURNING seq`;
const upsertRecord = `INSERT INTO sample_records (seq, data, peaks, beats) VALUES (?, ?, ?, ?)
  ON CONFLICT(seq) DO UPDATE SET data = excluded.data, peaks = excluded.peaks, beats = excluded.beats`;
const recordColumns = 'r.data, r.peaks, r.beats';
const recordById = `SELECT ${recordColumns} FROM samples s JOIN sample_records r ON r.seq = s.seq WHERE s.id = ?`;

// The name order written so SQLite sorts the matching rows instead of walking
// the name index. See query().
const sortedNameOrder = '+name_key, name_case, seq';

export const sortOrders = {
  name: 'name_key, name_case, seq',
  bpm: 'coalesce(nullif(bpm, 0), 999), seq',
  duration: 'duration IS NULL, duration, seq'
};
export const bpmRanges = {
  slow: 'bpm IS NOT NULL AND bpm <> 0 AND bpm < 90',
  mid: 'bpm >= 90 AND bpm <= 120',
  fast: 'bpm > 120',
  unknown: '(bpm IS NULL OR bpm = 0)'
};

class DamagedCatalogueError extends Error {}

const text = value => (typeof value === 'string' ? value : null);
const number = value => (Number.isFinite(value) ? value : null);
const flag = value => (value ? 1 : 0);

// ICU's root collation order for ASCII punctuation and symbols, all of which
// sort before digits and letters. Checked against localeCompare in tests.
const punctuationOrder = ` _-,;:!?.'"()[]{}@*/\\&#%\`^+<=>|~$`;
const punctuationKeys = new Map([...punctuationOrder].map((char, rank) => [char, String.fromCharCode(1 + rank)]));
const baseLetters = name => String(name ?? '').normalize('NFKD').replace(/\p{M}/gu, '');

// Sorting by nameKey, then caseKey, matches localeCompare for typical sample
// names: punctuation first, then digits, then letters ignoring case and
// accents, with lowercase before uppercase breaking ties.
export function nameKey(name) {
  let key = '';
  for (const char of baseLetters(name).toLowerCase()) key += punctuationKeys.get(char) ?? char;
  return key;
}

export function caseKey(name) {
  let key = '';
  for (const char of baseLetters(name)) key += char !== char.toLowerCase() ? 'b' : 'a';
  return key;
}

// The text a search looks through.
export function searchText(sample) {
  return `${sample.name} ${sample.filename} ${sample.folder} ${sample.typeHint || ''} ${sample.key || ''} ${sample.type}`.toLowerCase();
}

function clampPage(page, total, pageSize) {
  const lastPage = Math.max(0, Math.ceil(total / pageSize) - 1);
  return Math.max(0, Math.min(page, lastPage));
}

export function hasConflict(sample) {
  return Object.values(sample.conflicts || {}).some(needsReview);
}

function encodePeaks(peaks) {
  if (!Array.isArray(peaks)) return null;
  const values = Float32Array.from(peaks, value => (Number.isFinite(value) ? value : 0));
  return Buffer.from(values.buffer);
}

function decodePeaks(blob) {
  const bytes = Uint8Array.from(blob);
  return Array.from(new Float32Array(bytes.buffer), value => Math.round(value * 1e6) / 1e6);
}

// Beat positions in seconds. Float32 keeps them to a few microseconds over
// the 60 seconds analysis reads.
function encodeBeats(beats) {
  if (!Array.isArray(beats)) return null;
  return Buffer.from(Float32Array.from(beats.filter(Number.isFinite)).buffer);
}

function decodeBeats(blob) {
  const bytes = Uint8Array.from(blob);
  return Array.from(new Float32Array(bytes.buffer), value => Math.round(value * 1e4) / 1e4);
}

// The filter columns and the stored record for one sample.
function sampleRow(sample) {
  const { peaks, beats, ...record } = sample;
  // Waveform peaks live in their own column; analysis no longer keeps a second copy.
  if (record.analysis?.peaks) {
    const { peaks: duplicate, ...analysis } = record.analysis;
    record.analysis = analysis;
  }
  const conflicts = record.conflicts && Object.keys(record.conflicts).length ? JSON.stringify(record.conflicts) : null;
  const columns = [
    sample.id, sample.path, text(sample.root), sample.filename, nameKey(sample.name), caseKey(sample.name),
    text(sample.type), number(sample.bpm), text(sample.key), text(sample.bpmSource), conflicts,
    number(sample.duration), number(sample.size), number(sample.mtime),
    flag(sample.demo), flag(sample.missing), flag(sample.invalid), flag(hasConflict(sample)), searchText(sample),
    text(sample.analysis?.status), Number.isInteger(sample.analysis?.version) ? sample.analysis.version : null,
    loopBars(sample)
  ];
  return { columns, data: JSON.stringify(record), peaks: encodePeaks(peaks), beats: encodeBeats(beats) };
}

function sampleFromRow(row) {
  const sample = JSON.parse(row.data);
  if (row.peaks) sample.peaks = decodePeaks(row.peaks);
  if (row.beats) sample.beats = decodeBeats(row.beats);
  return sample;
}

// Any change to filename tagging or metadata priority must refresh stored
// records once. Hashing the rule sources makes that automatic.
function metadataRulesHash() {
  const hash = createHash('sha256');
  for (const file of ['./metadata.mjs', './audio.mjs', './loop-tempo.mjs']) {
    hash.update(readFileSync(new URL(file, import.meta.url), 'utf8').replace(/\r\n/g, '\n'));
  }
  return hash.digest('hex').slice(0, 16);
}

export class Catalogue {
  constructor(db, { directory, file }) {
    this.db = db;
    this.directory = directory;
    this.file = file;
    this.revision = 0;
    // Counts sample writes only, so saving the workspace, gems or a set does
    // not discard the combination candidates.
    this.sampleRevision = 0;
    this.backedUpRevision = 0;
    this.backingUp = null;
    this.statements = new Map();
    this.inTransaction = false;
    this.candidateCache = null;
    this.backupTimer = null;
  }

  statement(sql) {
    let prepared = this.statements.get(sql);
    if (!prepared) {
      // Query filters combine into a bounded but large set of statements.
      if (this.statements.size > 256) this.statements.clear();
      prepared = this.db.prepare(sql);
      this.statements.set(sql, prepared);
    }
    return prepared;
  }

  // Runs fn inside one write transaction. fn must be synchronous.
  transaction(fn) {
    if (this.inTransaction) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    this.inTransaction = true;
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw error;
    } finally {
      this.inTransaction = false;
    }
  }

  // Writes one sample's filter columns and record. Call inside transaction().
  writeSample(sample) {
    const { columns, data, peaks, beats } = sampleRow(sample);
    const { seq } = this.statement(upsertSample).get(...columns);
    this.statement(upsertRecord).run(seq, data, peaks, beats);
  }

  // A sample was written or removed.
  changed() {
    this.revision++;
    this.sampleRevision++;
    this.candidateCache = null;
  }

  // Folders, gems, sets or settings changed; samples did not.
  metaChanged() {
    this.revision++;
  }

  // Samples

  get(id) {
    if (typeof id !== 'string') return undefined;
    const row = this.statement(recordById).get(id);
    return row ? sampleFromRow(row) : undefined;
  }

  has(id) {
    return typeof id === 'string' && !!this.statement('SELECT 1 AS found FROM samples WHERE id = ?').get(id);
  }

  getMany(ids) {
    const items = [];
    const seen = new Set();
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      const sample = this.get(id);
      if (sample) items.push(sample);
    }
    return items;
  }

  pathOf(id) {
    if (typeof id !== 'string') return undefined;
    return this.statement('SELECT path FROM samples WHERE id = ?').get(id)?.path;
  }

  put(sample) {
    this.transaction(() => this.writeSample(sample));
    this.changed();
    return sample;
  }

  putMany(samples) {
    this.transaction(() => {
      for (const sample of samples) this.writeSample(sample);
    });
    this.changed();
  }

  // Reads the current record, lets mutate change it, and writes it back.
  // Returning false from mutate skips the write.
  update(id, mutate) {
    return this.transaction(() => {
      const sample = this.get(id);
      if (!sample) return undefined;
      if (mutate(sample) === false) return sample;
      this.put(sample);
      return sample;
    });
  }

  updateMany(ids, mutate) {
    this.transaction(() => {
      for (const id of ids) this.update(id, mutate);
    });
  }

  remove(ids) {
    this.transaction(() => {
      for (const id of ids) {
        this.statement('DELETE FROM sample_records WHERE seq = (SELECT seq FROM samples WHERE id = ?)').run(id);
        this.statement('DELETE FROM samples WHERE id = ?').run(id);
      }
    });
    this.changed();
  }

  allSamples() {
    return this.statement('SELECT data, peaks, beats FROM sample_records ORDER BY seq').all().map(sampleFromRow);
  }

  // Path, size and change time for every sample: enough to identify files
  // during a scan without loading full records.
  fileRecords({ root } = {}) {
    const columns = 'id, path, root, size, mtime, demo, missing, invalid';
    const rows = root === undefined
      ? this.statement(`SELECT ${columns} FROM samples ORDER BY seq`).all()
      : this.statement(`SELECT ${columns} FROM samples WHERE root = ? ORDER BY seq`).all(root);
    return rows.map(row => ({
      id: row.id,
      path: row.path,
      root: row.root ?? undefined,
      size: row.size ?? undefined,
      mtime: row.mtime ?? undefined,
      demo: row.demo === 1,
      missing: row.missing === 1,
      invalid: row.invalid === 1
    }));
  }

  idsForPaths(paths) {
    const found = new Map();
    for (const filepath of paths) {
      const row = this.statement('SELECT id FROM samples WHERE path = ? ORDER BY seq LIMIT 1').get(filepath);
      if (row) found.set(filepath, row.id);
    }
    return found;
  }

  // A file seen under another path (drive letter change, copy, case alias)
  // with the same name, size and change time keeps its finished analysis.
  // Copies keep change times only as precisely as the target file system
  // (2 s on FAT32), so the closest time within 2 s counts as the same.
  analysisForFingerprint({ filename, size, mtime }, version) {
    if (!Number.isFinite(size) || !Number.isFinite(mtime)) return null;
    const row = this.statement(`SELECT ${recordColumns} FROM samples s JOIN sample_records r ON r.seq = s.seq
      WHERE s.size = ? AND s.mtime BETWEEN ? AND ? AND s.filename = ? AND s.analysis_status = 'done' AND s.analysis_version = ?
      ORDER BY abs(s.mtime - ?) LIMIT 1`).get(size, mtime - fingerprintToleranceMs, mtime + fingerprintToleranceMs, filename, version, mtime);
    if (!row) return null;
    const sample = sampleFromRow(row);
    const { duration, rate, channels, bits, type } = sample;
    return { analysis: sample.analysis, peaks: sample.peaks, beats: sample.beats, metadata: { duration, rate, channels, bits }, type };
  }

  // Just enough of each record for AnalysisQueue.enqueue().
  analysisStates(ids) {
    const states = [];
    for (const id of ids) {
      if (typeof id !== 'string') continue;
      const row = this.statement('SELECT missing, invalid FROM samples WHERE id = ?').get(id);
      if (row) states.push({ id, missing: row.missing === 1, invalid: row.invalid === 1 });
    }
    return states;
  }

  pendingAnalysisIds(version) {
    return this.statement(`SELECT id FROM samples
      WHERE missing = 0 AND invalid = 0 AND NOT (coalesce(analysis_version, -1) = ? AND analysis_status IN ('done', 'error'))
      ORDER BY seq`).all(version).map(row => row.id);
  }

  // Every present, readable sample in a source, for reanalysis.
  sourceIds(source = '') {
    const where = ['missing = 0', 'invalid = 0'];
    const params = [];
    this.sourceFilter(source, where, params);
    return this.statement(`SELECT id FROM samples WHERE ${where.join(' AND ')} ORDER BY seq`).all(...params).map(row => row.id);
  }

  recentAnalysisErrors(limit = 50) {
    return this.statement(`SELECT json_extract(r.data, '$.analysis.error') AS error, json_extract(r.data, '$.analysis.analyzedAt') AS at
      FROM samples s JOIN sample_records r ON r.seq = s.seq WHERE s.analysis_status = 'error' ORDER BY at DESC LIMIT ?`).all(limit).map(row => ({ error: row.error, at: row.at }));
  }

  hasRealSamples() {
    return !!this.statement('SELECT 1 AS found FROM samples WHERE demo = 0 LIMIT 1').get();
  }

  // Mirrors sourceSamples() in public/app.js. A source is usually most of
  // the catalogue, where a plain scan beats an index lookup per row; the
  // unary + keeps SQLite from choosing the root index.
  sourceFilter(source, where, params) {
    if (source === 'demo') where.push('demo = 1');
    else if (source) {
      where.push('+root = ?');
      params.push(source);
    } else if (this.hasRealSamples()) where.push('demo = 0');
  }

  // 'unknown' finds samples with no key (drums among them). A key finds
  // samples in it or in its relative major or minor, which share its notes.
  keyFilter(key, where, params) {
    if (key === 'unknown') {
      where.push("(musical_key IS NULL OR musical_key = '')");
      return;
    }
    const keys = sameScaleKeys(key);
    where.push(`musical_key IN (${keys.map(() => '?').join(', ')})`);
    params.push(...keys);
  }

  // Every word must appear, as typed or with its parts spaced or joined
  // differently. Returns whether any word needs that slower second check.
  searchFilter(q, where, params) {
    let loose = false;
    for (const word of searchWords(q)) {
      const joined = joinedWord(word);
      if (!joined) {
        where.push('instr(search, ?) > 0');
        params.push(word);
        continue;
      }
      where.push('(instr(search, ?) > 0 OR joined_match(search, ?))');
      params.push(word, joined);
      loose = true;
    }
    return loose;
  }

  // One page of matches and their total from a single pass, for filters too
  // slow to run twice. A page past the end becomes the last page.
  singlePassPage(clause, params, order, page, pageSize) {
    // The matches keep every column that sortOrders uses.
    const rows = this.statement(`WITH matches AS MATERIALIZED (
        SELECT seq, name_key, name_case, bpm, duration FROM samples ${clause}
      ), counted AS MATERIALIZED (SELECT count(*) AS total FROM matches)
      SELECT seq, (SELECT total FROM counted) AS total FROM matches ORDER BY ${order}
      LIMIT ? OFFSET min(?, max((SELECT total FROM counted) - 1, 0) / ? * ?)`)
      .all(...params, pageSize, page * pageSize, pageSize, pageSize);
    const total = rows[0]?.total ?? 0;
    return { total, page: clampPage(page, total, pageSize), rows };
  }

  // The same, counting first. Quicker for filters SQLite can test cheaply.
  countedPage(clause, params, order, page, pageSize) {
    const total = this.statement(`SELECT count(*) AS total FROM samples ${clause}`).get(...params).total;
    const current = clampPage(page, total, pageSize);
    const rows = this.statement(`SELECT seq FROM samples ${clause} ORDER BY ${order} LIMIT ? OFFSET ?`)
      .all(...params, pageSize, current * pageSize);
    return { total, page: current, rows };
  }

  // Filters and sorts the collection, then returns one page of it.
  query({ source = '', view = 'all', q = '', type = '', bpm = '', key = '', conflicts = false, sort = 'name', page = 0, pageSize = 50 } = {}) {
    const where = [];
    const params = [];
    this.sourceFilter(source, where, params);
    const sourceClauses = where.length;
    if (conflicts) where.push('conflict = 1');
    if (view === 'gems') where.push('id IN (SELECT id FROM favorites)');
    if (type) {
      where.push('type = ?');
      params.push(type);
    }
    const looseSearch = this.searchFilter(q, where, params);
    if (bpm) where.push(bpmRanges[bpm]);
    if (key) this.keyFilter(key, where, params);
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    // Sort row numbers only, then load the page: sorting whole records would
    // drag every record's JSON and peaks through the sorter.
    // Browsing a whole source reads its page straight off the name index,
    // however deep. With any other filter the index would be walked row by
    // row until enough matches turn up, which is slower than a plain scan
    // when matches are rare, so those queries sort the matches as before.
    const browsing = where.length === sourceClauses;
    const order = sort === 'name' && !browsing ? sortedNameOrder : sortOrders[sort];
    const { total, page: current, rows } = looseSearch
      ? this.singlePassPage(clause, params, order, page, pageSize)
      : this.countedPage(clause, params, order, page, pageSize);
    const load = this.statement('SELECT data, peaks, beats FROM sample_records WHERE seq = ?');
    return { total, page: current, pageSize, items: rows.map(row => sampleFromRow(load.get(row.seq))) };
  }

  counts() {
    const row = this.statement(`SELECT count(*) AS total, sum(demo = 0) AS real, sum(demo = 1) AS demo, sum(conflict) AS conflicts,
      sum(missing) AS missing, sum(invalid) AS invalid,
      sum(analysis_status = 'done') AS analyzed, sum(analysis_status = 'error') AS analysisErrors FROM samples`).get();
    const byRoot = {};
    for (const entry of this.statement('SELECT root, count(*) AS total FROM samples WHERE demo = 0 AND root IS NOT NULL GROUP BY root').all()) {
      byRoot[entry.root] = entry.total;
    }
    const counts = {};
    for (const [key, value] of Object.entries(row)) counts[key] = value ?? 0;
    return { ...counts, byRoot };
  }

  // Light records with the fields chooseCombination() reads, for one source.
  combinationCandidates(source = '') {
    const cacheKey = `${source}\0${this.sampleRevision}`;
    if (this.candidateCache?.key === cacheKey) return this.candidateCache.samples;
    const where = ['missing = 0', 'invalid = 0'];
    const params = [];
    this.sourceFilter(source, where, params);
    const rows = this.statement(`SELECT id, type, bpm, musical_key, bpm_source, conflicts, size, duration, demo, root, loop_bars
      FROM samples WHERE ${where.join(' AND ')} ORDER BY seq`).all(...params);
    const samples = rows.map(row => ({
      id: row.id,
      type: row.type,
      bpm: row.bpm,
      key: row.musical_key,
      bpmSource: row.bpm_source,
      conflicts: row.conflicts ? JSON.parse(row.conflicts) : {},
      size: row.size,
      duration: row.duration,
      demo: row.demo === 1,
      root: row.root ?? undefined,
      // Whole bars (1, 2, 4 or 8) for loops, null otherwise; see loopBars().
      loopBars: row.loop_bars ?? null
    }));
    this.candidateCache = { key: cacheKey, samples };
    return samples;
  }

  // Folders, gems, sets, workspace

  meta(key) {
    const row = this.statement('SELECT value FROM meta WHERE key = ?').get(key);
    return row ? JSON.parse(row.value) : undefined;
  }

  setMeta(key, value) {
    this.statement('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value));
    this.metaChanged();
  }

  get folders() {
    return this.statement('SELECT path, name FROM folders ORDER BY seq').all().map(row => ({ path: row.path, name: row.name }));
  }

  addFolder(folder) {
    this.statement('INSERT OR IGNORE INTO folders (path, name) VALUES (?, ?)').run(folder.path, folder.name);
    this.metaChanged();
  }

  hasFolder(root) {
    return !!this.statement('SELECT 1 AS found FROM folders WHERE path = ?').get(root);
  }

  // Forgets a source folder: its samples, their gems, and every layer in a
  // saved set or the workspace that used one of them. Returns null for an
  // unknown folder. No audio file is touched.
  removeFolder(root) {
    const result = this.transaction(() => {
      if (!this.hasFolder(root)) return null;
      const inFolder = 'root = ? AND demo = 0';
      const ids = new Set(this.statement(`SELECT id FROM samples WHERE ${inFolder}`).all(root).map(row => row.id));
      this.statement(`DELETE FROM favorites WHERE id IN (SELECT id FROM samples WHERE ${inFolder})`).run(root);
      this.statement(`DELETE FROM sample_records WHERE seq IN (SELECT seq FROM samples WHERE ${inFolder})`).run(root);
      this.statement(`DELETE FROM samples WHERE ${inFolder}`).run(root);
      this.statement('DELETE FROM folders WHERE path = ?').run(root);
      return { removed: ids.size, clearedLayers: this.clearLayers(ids) };
    });
    if (result) this.changed();
    return result;
  }

  // Empties every saved-set and workspace layer that holds one of these
  // sample IDs. Call inside transaction(). Returns how many were emptied.
  clearLayers(ids) {
    let cleared = 0;
    const emptied = track => {
      if (!ids.has(track.id)) return track;
      cleared++;
      // A start offset belongs to the sample that was removed.
      return { ...track, id: null, timing: { ...track.timing, offset: null } };
    };
    for (const row of this.statement('SELECT id, data FROM sets').all()) {
      const set = JSON.parse(row.data);
      const before = cleared;
      set.tracks = set.tracks.map(emptied);
      if (cleared > before) this.statement('UPDATE sets SET data = ? WHERE id = ?').run(JSON.stringify(set), row.id);
    }
    const workspace = this.workspace;
    if (workspace?.tracks) {
      const before = cleared;
      workspace.tracks = workspace.tracks.map(emptied);
      if (cleared > before) this.setWorkspace(workspace);
    }
    return cleared;
  }

  get favorites() {
    return this.statement('SELECT id FROM favorites ORDER BY seq').all().map(row => row.id);
  }

  // Keeps known sample IDs only, once each, in the given order.
  setFavorites(ids) {
    const kept = [...new Set(ids)].filter(id => this.has(id));
    this.transaction(() => {
      this.statement('DELETE FROM favorites').run();
      for (const id of kept) this.statement('INSERT INTO favorites (id) VALUES (?)').run(id);
    });
    this.metaChanged();
    return kept;
  }

  // Newest first, as the JSON catalogue kept them.
  get sets() {
    return this.statement('SELECT data FROM sets ORDER BY seq DESC').all().map(row => JSON.parse(row.data));
  }

  // replaces: the id of an earlier set this one overwrites. Returns whether it existed.
  addSet(set, replaces = null) {
    let replaced = false;
    this.transaction(() => {
      if (replaces) replaced = this.statement('DELETE FROM sets WHERE id = ?').run(replaces).changes > 0;
      this.statement('INSERT INTO sets (id, data) VALUES (?, ?)').run(set.id, JSON.stringify(set));
    });
    this.metaChanged();
    return replaced;
  }

  getSet(id) {
    if (typeof id !== 'string') return undefined;
    const row = this.statement('SELECT data FROM sets WHERE id = ?').get(id);
    return row ? JSON.parse(row.data) : undefined;
  }

  // Returns the renamed set, or undefined when there is no such set.
  renameSet(id, name) {
    const set = this.getSet(id);
    if (!set) return undefined;
    set.name = name;
    this.statement('UPDATE sets SET data = ? WHERE id = ?').run(JSON.stringify(set), id);
    this.metaChanged();
    return set;
  }

  // Returns whether the set existed.
  removeSet(id) {
    if (typeof id !== 'string') return false;
    const removed = this.statement('DELETE FROM sets WHERE id = ?').run(id).changes > 0;
    if (removed) this.metaChanged();
    return removed;
  }

  get workspace() {
    return this.meta('workspace') ?? null;
  }

  setWorkspace(workspace) {
    this.setMeta('workspace', workspace);
  }

  get analysisPaused() {
    return this.meta('analysisPaused') === true;
  }

  setAnalysisPaused(paused) {
    this.setMeta('analysisPaused', paused === true);
  }

  // Sample IDs that gems, sets or the workspace still point to.
  referencedIds() {
    return new Set([
      ...this.favorites,
      ...(this.workspace?.tracks || []).map(track => track.id),
      ...this.sets.flatMap(set => set.tracks.map(track => track.id))
    ].filter(Boolean));
  }

  importLibrary(library, { migratedFrom }) {
    this.transaction(() => {
      for (const sample of library.samples) this.writeSample(sample);
      for (const folder of library.folders) this.addFolder(folder);
      for (const id of new Set(library.favorites)) this.statement('INSERT OR IGNORE INTO favorites (id) VALUES (?)').run(id);
      for (const set of [...library.sets].reverse()) this.statement('INSERT OR IGNORE INTO sets (id, data) VALUES (?, ?)').run(set.id, JSON.stringify(set));
      if (library.workspace) this.setWorkspace(library.workspace);
      this.setAnalysisPaused(library.analysisPaused);
      this.setMeta('migratedFrom', migratedFrom);
      this.setMeta('migratedAt', new Date().toISOString());
    });
    this.changed();
  }

  // Rewrites every stored sample through transform, in batches.
  rewriteSamples(transform, batchSize = 1000) {
    let last = 0;
    let rewritten = 0;
    while (true) {
      const rows = this.statement('SELECT seq, data, peaks, beats FROM sample_records WHERE seq > ? ORDER BY seq LIMIT ?').all(last, batchSize);
      if (!rows.length) break;
      this.transaction(() => {
        for (const row of rows) this.writeSample(transform(sampleFromRow(row)));
      });
      last = rows.at(-1).seq;
      rewritten += rows.length;
    }
    this.changed();
    return rewritten;
  }

  // Applies changed metadata rules to every stored sample, once per change.
  refreshMetadata({ force = false, batchSize = 1000 } = {}) {
    const rules = metadataRulesHash();
    if (!force && this.meta('metadataRules') === rules) return 0;
    const refreshed = this.rewriteSamples(refreshSampleMetadata, batchSize);
    this.setMeta('metadataRules', rules);
    // Writing a sample stores its derived columns too.
    this.setMeta('derivedColumns', derivedVersion);
    return refreshed;
  }

  // Fills derived columns (loop_bars, conflict) after a migration or a rule change.
  refreshDerivedColumns({ batchSize = 1000 } = {}) {
    if (this.meta('derivedColumns') === derivedVersion) return 0;
    const refreshed = this.rewriteSamples(sample => sample, batchSize);
    this.setMeta('derivedColumns', derivedVersion);
    return refreshed;
  }

  // Backups

  backupFile() {
    return path.join(this.directory, catalogueFiles.backup);
  }

  // A consistent copy of the live catalogue, written beside it atomically.
  backup() {
    const target = this.backupFile();
    const temporary = `${target}.tmp`;
    rmSync(temporary, { force: true });
    this.statement('VACUUM INTO ?').run(temporary);
    renameSync(temporary, target);
    this.backedUpRevision = this.revision;
  }

  backupIfChanged() {
    if (this.revision === this.backedUpRevision) return false;
    this.backup();
    return true;
  }

  // The same copy as backup(), made a few pages at a time so a large
  // catalogue does not stall requests while it is written.
  async backupInBackground() {
    if (!backupDatabase) {
      this.backup();
      return;
    }
    const target = this.backupFile();
    const temporary = `${target}.partial`;
    const revision = this.revision;
    await rm(temporary, { force: true });
    await backupDatabase(this.db, temporary);
    await rename(temporary, target);
    this.backedUpRevision = revision;
  }

  // Resolves to whether a backup was written. Calls made while one is
  // running share it.
  backupIfChangedInBackground() {
    if (this.backingUp) return this.backingUp;
    if (this.revision === this.backedUpRevision) return Promise.resolve(false);
    this.backingUp = this.backupInBackground().then(() => true).finally(() => {
      this.backingUp = null;
    });
    return this.backingUp;
  }

  startBackups({ interval = 30 * 60 * 1000, onError = error => console.warn(`Catalogue backup failed: ${error.message}`) } = {}) {
    this.stopBackups();
    this.backupTimer = setInterval(() => {
      this.backupIfChangedInBackground().catch(onError);
    }, interval);
    this.backupTimer.unref();
  }

  stopBackups() {
    clearInterval(this.backupTimer);
    this.backupTimer = null;
  }

  close({ backup = true } = {}) {
    this.stopBackups();
    try {
      if (backup) this.backupIfChanged();
    } finally {
      this.db.close();
    }
  }
}

async function exists(filename) {
  try {
    await access(filename);
    return true;
  } catch {
    return false;
  }
}

async function removeDatabase(file) {
  for (const suffix of ['', ...sidecars]) await rm(file + suffix, { force: true });
}

function verifySchema(db) {
  const version = db.prepare('PRAGMA user_version').get().user_version;
  if (version > schemaVersion) {
    throw Object.assign(new Error('This catalogue was saved by a newer version of Sift. Update Sift to open it.'), { code: 'SIFT_CATALOGUE_NEWER' });
  }
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name));
  if (version === 0) {
    if (tables.size) throw new DamagedCatalogueError('Unknown catalogue schema.');
    db.exec(schema);
    return;
  }
  if (requiredTables.some(table => !tables.has(table))) throw new DamagedCatalogueError('Catalogue tables are missing.');
  for (let next = version + 1; next <= schemaVersion; next++) migrate(db, next);
}

function migrate(db, version) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(migrations[version]);
    db.exec(`PRAGMA user_version = ${version}`);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

// Opens a catalogue database and confirms it is intact. Throws
// DamagedCatalogueError (or a SQLite corruption error) for a damaged file.
function openDatabase(file) {
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = NORMAL');
    // Up to 64 MB of pages, so repeated collection queries stay in memory.
    db.exec('PRAGMA cache_size = -65536');
    db.function('joined_match', { deterministic: true }, (text, joined) => (matchesJoined(text, joined) ? 1 : 0));
    const check = db.prepare('PRAGMA quick_check').all();
    if (check.length !== 1 || Object.values(check[0])[0] !== 'ok') throw new DamagedCatalogueError('Catalogue integrity check failed.');
    verifySchema(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

const isDamaged = error => error instanceof DamagedCatalogueError || isDamagedDatabaseError(error);

// Opens file, or preserves it byte-for-byte and returns null when damaged.
async function openOrPreserve(file, preserved) {
  try {
    return openDatabase(file);
  } catch (error) {
    if (!isDamaged(error)) throw error;
  }
  preserved.push(await preserveDamaged(file));
  if (await exists(`${file}-wal`)) preserved.push(await preserveDamaged(`${file}-wal`));
  await removeDatabase(file);
  return null;
}

async function restoreBackup(directory, file, preserved) {
  const backup = path.join(directory, catalogueFiles.backup);
  if (!(await exists(backup))) return null;
  // A stale write-ahead log must never be replayed onto the restored copy.
  await removeDatabase(file);
  await copyFile(backup, `${file}.restoring`);
  await rename(`${file}.restoring`, file);
  try {
    return openDatabase(file);
  } catch (error) {
    if (!isDamaged(error)) throw error;
  }
  preserved.push(await preserveDamaged(backup));
  await removeDatabase(file);
  return null;
}

async function migrateLegacy(directory, file, library) {
  const temporary = `${file}.migrating`;
  await removeDatabase(temporary);
  const db = openDatabase(temporary);
  try {
    new Catalogue(db, { directory, file: temporary }).importLibrary(library, { migratedFrom: legacyFiles.primary });
    // Leave WAL mode so the finished file is self-contained before the rename.
    db.exec('PRAGMA journal_mode = DELETE');
  } finally {
    db.close();
  }
  await rename(temporary, file);
  return openDatabase(file);
}

// Moves migrated JSON aside so it is kept but never imported again.
async function retireLegacyFiles(directory) {
  for (const [from, to] of [[legacyFiles.primary, legacyFiles.migratedPrimary], [legacyFiles.backup, legacyFiles.migratedBackup]]) {
    const source = path.join(directory, from);
    const target = path.join(directory, to);
    if (!(await exists(source)) || (await exists(target))) continue;
    try {
      await rename(source, target);
    } catch (error) {
      console.warn(`Could not rename ${from} after migration: ${error.message}`);
    }
  }
}

// Opens data/library.sqlite. On first run it migrates library.json once. A
// damaged database is preserved and replaced by the rolling backup, or by a
// fresh catalogue when no intact backup exists.
export async function openCatalogue(directory) {
  const file = path.join(directory, catalogueFiles.database);
  const preserved = [];
  let recovery = null;
  let db = null;
  const hadDatabase = await exists(file);
  if (hadDatabase) db = await openOrPreserve(file, preserved);
  if (!db) {
    db = await restoreBackup(directory, file, preserved);
    if (db) recovery = { message: recoveryMessages.restored, preserved };
  }
  if (!db && !hadDatabase && !preserved.length) {
    const legacy = await readLegacyLibrary(directory);
    if (legacy) {
      db = await migrateLegacy(directory, file, legacy.db);
      recovery = legacy.recovery;
    }
  }
  if (!db) {
    if (preserved.length) recovery = { message: recoveryMessages.fresh, preserved };
    await removeDatabase(file);
    db = openDatabase(file);
  }
  const catalogue = new Catalogue(db, { directory, file });
  if (catalogue.meta('migratedFrom')) await retireLegacyFiles(directory);
  catalogue.refreshMetadata();
  catalogue.refreshDerivedColumns();
  if (await exists(catalogue.backupFile())) catalogue.backedUpRevision = catalogue.revision;
  return { catalogue, recovery };
}
