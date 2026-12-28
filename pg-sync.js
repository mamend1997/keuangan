'use strict';

const { Client } = require('pg');
const deasync = require('deasync');

function connectSync(client) {
  let done = false;
  let error;
  client.connect(e => {
    error = e;
    done = true;
  });
  deasync.loopWhile(() => !done);
  if (error) throw error;
}

function endSync(client) {
  let done = false;
  let error;
  client.end(e => {
    error = e;
    done = true;
  });
  deasync.loopWhile(() => !done);
  if (error) throw error;
}

function querySync(client, text, params = []) {
  let done = false;
  let result;
  let error;
  client.query({ text: String(text), values: params }, (e, r) => {
    error = e;
    result = r;
    done = true;
  });
  deasync.loopWhile(() => !done);
  if (error) throw error;
  return result;
}

function qident(v) {
  return '"' + String(v).replace(/"/g, '""') + '"';
}

function escSql(v) {
  return "'" + String(v).replace(/'/g, "''") + "'";
}

function normalizeParams(args) {
  if (args.length === 1 && Array.isArray(args[0])) return args[0];
  return Array.from(args);
}

function normalizeValue(v) {
  if (v === undefined) return null;
  if (typeof v === 'bigint') return String(v);
  if (v instanceof Date) return v.toISOString();
  return v;
}

function parsePgArray(v) {
  if (Array.isArray(v)) return v;
  return String(v || '').replace(/^\{/, '').replace(/\}$/, '').split(',').filter(Boolean);
}

function sqlValue(v) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
  if (typeof v === 'bigint') return String(v);
  if (Buffer.isBuffer(v)) return "decode('" + v.toString('hex') + "','hex')";
  if (v instanceof Date) return "'" + v.toISOString().replace('T', ' ').replace('Z', '') + "'";
  if (typeof v === 'object') return "'" + JSON.stringify(v).replace(/'/g, "''") + "'";
  return "'" + String(v).replace(/'/g, "''") + "'";
}

function replacePlaceholders(sql) {
  let count = 0;
  let out = '';
  let quote = '';
  let lineComment = false;
  let blockComment = false;
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i];
    const n = sql[i + 1];
    if (lineComment) {
      out += c;
      if (c === '\n') lineComment = false;
      continue;
    }
    if (blockComment) {
      out += c;
      if (c === '*' && n === '/') {
        out += n;
        i++;
        blockComment = false;
      }
      continue;
    }
    if (!quote && c === '-' && n === '-') {
      out += '--';
      lineComment = true;
      i++;
      continue;
    }
    if (!quote && c === '/' && n === '*') {
      out += '/*';
      blockComment = true;
      i++;
      continue;
    }
    if (quote) {
      out += c;
      if (c === quote) {
        if (n === quote) {
          out += n;
          i++;
        } else quote = '';
      }
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      quote = c;
      out += c;
      continue;
    }
    if (c === '?') {
      count++;
      out += '$' + count;
    } else out += c;
  }
  return out;
}

function convertDdl(sql) {
  let s = String(sql || '');
  s = s.replace(/INTEGER\s+PRIMARY\s+KEY\s+AUTOINCREMENT/gi, 'BIGSERIAL PRIMARY KEY');
  s = s.replace(/INTEGER\s+PRIMARY\s+KEY/gi, 'BIGINT PRIMARY KEY');
  s = s.replace(/\bREAL\b/gi, 'NUMERIC');
  s = s.replace(/\bINTEGER\b/gi, 'BIGINT');
  s = s.replace(/\bBLOB\b/gi, 'BYTEA');
  s = s.replace(/\bAUTOINCREMENT\b/gi, '');
  s = s.replace(/\s+COLLATE\s+NOCASE\b/gi, '');
  s = s.replace(/\s+WITHOUT\s+ROWID\b/gi, '');
  s = s.replace(/\s+STRICT\b/gi, '');
  s = s.replace(/\s{2,}/g, ' ');
  return s;
}

function tableFromSql(sql) {
  const m = /^\s*INSERT\s+(?:OR\s+(?:IGNORE|REPLACE)\s+)?INTO\s+(?:["`]?)([A-Za-z_][A-Za-z0-9_]*)(?:["`]?)\s*(?:\(([^)]*)\))?/i.exec(sql);
  return m ? {
    table: m[1],
    cols: m[2] ? m[2].split(',').map(x => x.trim().replace(/^["`]|["`]$/g, '')) : []
  } : null;
}

function translateSqliteMaster(sql) {
  let s = sql;
  if (/sqlite_master/i.test(s) && /SELECT\s+type\s*,\s*name\s*,\s*sql/i.test(s)) {
    return `
      SELECT 'table' AS type, table_name AS name, '' AS sql
      FROM information_schema.tables WHERE table_schema=current_schema()
      UNION ALL
      SELECT 'index' AS type, indexname AS name, indexdef AS sql
      FROM pg_indexes WHERE schemaname=current_schema()
      ORDER BY type,name
    `;
  }
  if (/sqlite_master/i.test(s) && /COUNT\(\s*\*\s*\)/i.test(s)) {
    return s
      .replace(/FROM\s+sqlite_master/i, 'FROM information_schema.tables')
      .replace(/WHERE\s+type\s*=\s*['"]table['"]/i, 'WHERE table_schema=current_schema()');
  }
  if (/sqlite_master/i.test(s)) {
    s = s.replace(/FROM\s+sqlite_master/i, 'FROM information_schema.tables');
    s = s.replace(/SELECT\s+name/i, 'SELECT table_name AS name');
    s = s.replace(/WHERE\s+type\s*=\s*['"]table['"]/i, 'WHERE table_schema=current_schema()');
    s = s.replace(/\bname\s*(=|IN|NOT\s+LIKE)/gi, 'table_name $1');
    s = s.replace(/AND\s+name\s+NOT\s+LIKE\s+'sqlite_%'/i, '');
    s = s.replace(/AND\s+table_name\s+NOT\s+LIKE\s+'sqlite_%'/i, '');
  }
  return s;
}

function translatePragma(sql) {
  const m = /^(?:PRAGMA\s+)?table_info\(\s*(?:"([^"]+)"|`([^`]+)`|([A-Za-z_][A-Za-z0-9_]*))\s*\)/i.exec(sql);
  if (m) {
    const table = escSql(m[1] || m[2] || m[3]);
    return `
      SELECT column_name AS name, data_type AS type,
             (is_nullable='NO') AS notnull, column_default AS dflt_value,
             ordinal_position AS cid,
             EXISTS (
               SELECT 1 FROM pg_constraint pc
               JOIN pg_attribute a ON a.attrelid=pc.conrelid AND a.attnum=ANY(pc.conkey)
               WHERE pc.conrelid = (quote_ident(current_schema()) || '.' || quote_ident(${table}))::regclass
                 AND pc.contype='p' AND a.attname=columns.column_name
             ) AS pk
      FROM information_schema.columns columns
      WHERE table_schema=current_schema() AND table_name=${table}
      ORDER BY ordinal_position
    `;
  }
  if (/^(?:PRAGMA\s+)?integrity_check/i.test(sql)) return "SELECT 'ok' AS integrity_check";
  if (/^(?:PRAGMA\s+)?journal_mode/i.test(sql)) return "SELECT 'wal' AS journal_mode";
  if (/^(?:PRAGMA\s+)?foreign_keys/i.test(sql)) return 'SELECT 1 AS foreign_keys';
  return sql;
}

function translateFunctions(sql) {
  let s = sql;
  s = s.replace(/date\(\s*['"]now['"]\s*\)/gi, 'today_wib()');
  s = s.replace(/datetime\(\s*['"]now['"]\s*,\s*['"]localtime['"]\s*\)/gi, 'now_wib()');
  s = s.replace(/datetime\(\s*['"]now['"]\s*\)/gi, "(now() AT TIME ZONE 'UTC')::text");
  s = s.replace(/strftime\(\s*'([^']+)'\s*,\s*([^,]+),\s*'\+([0-9]+)\s*hours'\s*\)/gi,
    "to_char(($2::timestamp + interval '$3 hours'),'$1')");
  s = s.replace(/strftime\(\s*'([^']+)'\s*,\s*([^)]+)\s*\)/gi, "to_char($2::timestamp,'$1')");
  s = s.replace(/\btypeof\(([^)]+)\)/gi, 'pg_typeof($1)::text');
  s = s.replace(/\bIFNULL\s*\(/gi, 'COALESCE(');
  s = s.replace(/\bGROUP_CONCAT\s*\(([^,]+),\s*([^)]*)\)/gi, 'STRING_AGG($1,$2)');
  s = s.replace(/\bGROUP_CONCAT\s*\(([^)]+)\)/gi, "STRING_AGG($1,',')");
  s = s.replace(/\bNOT\s+GLOB\s+/gi, '!~ ');
  s = s.replace(/\bGLOB\s+/gi, '~ ');
  s = s.replace(/([A-Za-z_][A-Za-z0-9_.]*)\s+COLLATE\s+NOCASE/gi, 'lower($1)');
  return s;
}

class SyncPgConnection {
  constructor(dsn, schema) {
    this.dsn = String(dsn || '');
    this.schema = String(schema || 'public').replace(/[^a-zA-Z0-9_]/g, '_');
    this.open = true;
    this._txDepth = 0;
    this._spCounter = 0;
    this._idCache = new Map();
    this._conflictCache = new Map();
    this.client = new Client({
      connectionString: this.dsn,
      application_name: 'simkeu-' + this.schema
    });
    connectSync(this.client);
    this._querySync('CREATE SCHEMA IF NOT EXISTS ' + qident(this.schema));
    this._querySync('SET search_path TO ' + qident(this.schema) + ', public');
    this._querySync(`
      CREATE OR REPLACE FUNCTION now_wib() RETURNS text
      LANGUAGE sql STABLE AS $$ SELECT to_char(now() AT TIME ZONE 'Asia/Jakarta','YYYY-MM-DD HH24:MI:SS') $$;
    `);
    this._querySync(`
      CREATE OR REPLACE FUNCTION today_wib() RETURNS text
      LANGUAGE sql STABLE AS $$ SELECT to_char(now() AT TIME ZONE 'Asia/Jakarta','YYYY-MM-DD') $$;
    `);
  }

  _querySync(text, params = []) {
    return querySync(this.client, text, params.map(normalizeValue));
  }

  _hasIdColumn(table) {
    if (this._idCache.has(table)) return this._idCache.get(table);
    const r = this._querySync(
      "SELECT EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=$1 AND column_name='id') ok",
      [table]
    );
    const value = !!r.rows[0].ok;
    this._idCache.set(table, value);
    return value;
  }

  _conflictTarget(table, cols) {
    const key = table + ':' + cols.join(',');
    if (this._conflictCache.has(key)) return this._conflictCache.get(key);
    const r = this._querySync(`
      SELECT pc.contype, array_agg(a.attname ORDER BY array_position(pc.conkey,a.attnum)) cols
      FROM pg_constraint pc
      JOIN pg_attribute a ON a.attrelid=pc.conrelid AND a.attnum=ANY(pc.conkey)
      WHERE pc.conrelid = (quote_ident(current_schema()) || '.' || quote_ident($1))::regclass
        AND pc.contype IN ('p','u')
      GROUP BY pc.conname, pc.contype, pc.conkey
    `, [table]);
    const colSet = new Set(cols);
    const candidates = r.rows
      .map(x => ({ type: x.contype, cols: parsePgArray(x.cols) }))
      .filter(x => x.cols.every(c => colSet.has(c)))
      .sort((a, b) => (b.cols.length - a.cols.length) || (b.type === 'p' ? 1 : -1));
    const target = candidates[0] ? candidates[0].cols : [];
    this._conflictCache.set(key, target);
    return target;
  }

  _insertOrReplace(sql) {
    if (!/^\s*INSERT\s+OR\s+REPLACE\s+INTO/i.test(sql)) return sql;
    const info = tableFromSql(sql);
    if (!info || !info.cols.length) return sql.replace(/^\s*INSERT\s+OR\s+REPLACE\s+INTO/i, 'INSERT INTO');
    const target = this._conflictTarget(info.table, info.cols);
    if (!target.length) return sql.replace(/^\s*INSERT\s+OR\s+REPLACE\s+INTO/i, 'INSERT INTO');
    const sets = info.cols.map(c => qident(c) + '=EXCLUDED.' + qident(c)).join(',');
    return sql
      .replace(/^\s*INSERT\s+OR\s+REPLACE\s+INTO/i, 'INSERT INTO')
      .replace(/;\s*$/, '') +
      ' ON CONFLICT (' + target.map(qident).join(',') + ') DO UPDATE SET ' + sets;
  }

  _insertOrIgnore(sql) {
    const isIgnore = /^\s*INSERT\s+OR\s+IGNORE\s+INTO/i.test(sql);
    if (!isIgnore) return sql;
    return sql
      .replace(/^\s*INSERT\s+OR\s+IGNORE\s+INTO/i, 'INSERT INTO')
      .replace(/;\s*$/, '') + ' ON CONFLICT DO NOTHING';
  }

  _translate(sql) {
    let s = String(sql || '');
    if (/^\s*(CREATE|ALTER|DROP)\b/i.test(s)) s = convertDdl(s);
    s = translatePragma(s);
    s = translateSqliteMaster(s);
    s = translateFunctions(s);
    s = s.replace(/last_insert_rowid\(\)/gi, String(this._lastInsertRowid || 0));
    s = this._insertOrReplace(s);
    s = this._insertOrIgnore(s);
    s = replacePlaceholders(s);
    return s;
  }

  _ensureReturningId(sql) {
    if (!/^\s*INSERT\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) return sql;
    const info = tableFromSql(sql);
    if (!info || !this._hasIdColumn(info.table)) return sql;
    return sql.replace(/;\s*$/, '') + ' RETURNING id';
  }

  _withSavepoint(fn) {
    if (this._txDepth <= 0) return fn();
    const sp = 'sp_q_' + (++this._spCounter);
    this._querySync('SAVEPOINT ' + sp);
    try {
      const value = fn();
      this._querySync('RELEASE SAVEPOINT ' + sp);
      return value;
    } catch (error) {
      this._querySync('ROLLBACK TO SAVEPOINT ' + sp);
      this._querySync('RELEASE SAVEPOINT ' + sp);
      throw error;
    }
  }

  _query(sql, params, mode) {
    return this._withSavepoint(() => {
      let text = this._translate(sql);
      if (mode === 'run') text = this._ensureReturningId(text);
      const r = this._querySync(text, params);
      if (mode === 'run') {
        if (/^\s*INSERT\b/i.test(text) && r.rows.length) {
          this._lastInsertRowid = Number(r.rows[0].id || 0);
        } else if (/^\s*INSERT\b/i.test(text)) {
          this._lastInsertRowid = 0;
        }
        return { changes: r.rowCount || 0, lastInsertRowid: this._lastInsertRowid || 0 };
      }
      if (mode === 'get') return r.rows[0];
      return r.rows;
    });
  }

  _request(op, sql, params, mode) {
    if (!this.open) throw new Error('Koneksi PostgreSQL sudah ditutup.');
    if (op === 'query') return this._query(sql, params, mode);
    if (op === 'exec') {
      return this._withSavepoint(() => {
        this._querySync(convertDdl(sql));
        return true;
      });
    }
    if (op === 'pragma') {
      return this._withSavepoint(() => {
        return this._querySync(translatePragma(sql)).rows;
      });
    }
    if (op === 'begin') {
      this._querySync('BEGIN');
      return true;
    }
    if (op === 'savepoint') {
      this._querySync('SAVEPOINT sp' + params[0]);
      return true;
    }
    if (op === 'release') {
      this._querySync('RELEASE SAVEPOINT sp' + params[0]);
      return true;
    }
    if (op === 'rollbackTo') {
      this._querySync('ROLLBACK TO SAVEPOINT sp' + params[0]);
      return true;
    }
    if (op === 'commit') {
      this._querySync('COMMIT');
      return true;
    }
    if (op === 'rollback') {
      this._querySync('ROLLBACK');
      return true;
    }
    if (op === 'close') {
      endSync(this.client);
      return true;
    }
    throw new Error('Operasi PostgreSQL tidak dikenal.');
  }

  prepare(sql) {
    const source = String(sql || '');
    const statement = {
      reader: /^(select|with|pragma|explain)\b/i.test(source),
      get: (...args) => this._request('query', source, normalizeParams(args), 'get'),
      all: (...args) => this._request('query', source, normalizeParams(args), 'all'),
      run: (...args) => this._request('query', source, normalizeParams(args), 'run'),
      iterate: (...args) => statement.all(...args),
      pluck: () => statement,
      raw: () => statement
    };
    return statement;
  }

  exec(sql) {
    this._request('exec', sql, [], 'exec');
  }

  pragma(sql) {
    const s = String(sql || '').trim();
    if (/^(journal_mode|foreign_keys|busy_timeout|synchronous)\s*(=|$)/i.test(s)) return [];
    if (/^integrity_check$/i.test(s)) return [{ integrity_check: 'ok' }];
    return this._request('pragma', s, [], 'all');
  }

  function() {
    return this;
  }

  transaction(fn) {
    const self = this;
    const wrapped = function (...args) {
      const nested = self._txDepth > 0;
      const depth = self._txDepth + 1;
      if (nested) self._request('savepoint', null, [depth], 'exec');
      else self._request('begin', null, [], 'exec');
      self._txDepth = depth;
      try {
        const value = fn.apply(this, args);
        if (nested) self._request('release', null, [depth], 'exec');
        else self._request('commit', null, [], 'exec');
        self._txDepth = depth - 1;
        return value;
      } catch (error) {
        if (nested) {
          self._request('rollbackTo', null, [depth], 'exec');
          self._request('release', null, [depth], 'exec');
        } else {
          self._request('rollback', null, [], 'exec');
        }
        self._txDepth = depth - 1;
        throw error;
      }
    };
    wrapped.immediate = () => wrapped;
    wrapped.deferred = () => wrapped;
    wrapped.exclusive = () => wrapped;
    return wrapped;
  }

  close() {
    if (!this.open) return;
    try { this._request('close', null, [], 'exec'); } finally {
      this.open = false;
    }
  }
}

function openPostgres(dsn, schema) {
  return new SyncPgConnection(dsn, schema);
}

function dumpPostgresSql(conn, title = 'SIMKEU PostgreSQL') {
  const schema = conn.prepare('SELECT current_schema() AS s').get().s;
  const out = [
    '-- ================================================================',
    '-- ' + title,
    '-- Export PostgreSQL portabel',
    '-- ================================================================',
    'BEGIN;'
  ];
  const tables = conn.prepare(
    "SELECT table_name AS name FROM information_schema.tables WHERE table_schema=current_schema() AND table_type='BASE TABLE' ORDER BY table_name"
  ).all();
  let total = 0;
  for (const t of tables) {
    const table = t.name;
    const cols = conn.prepare(
      "SELECT column_name AS name,data_type,column_default,is_nullable FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=? ORDER BY ordinal_position"
    ).all(table);
    const constraints = conn.prepare(`
      SELECT pc.contype, pc.conname, array_agg(a.attname ORDER BY array_position(pc.conkey,a.attnum)) cols
      FROM pg_constraint pc
      JOIN pg_attribute a ON a.attrelid=pc.conrelid AND a.attnum=ANY(pc.conkey)
      WHERE pc.conrelid=(quote_ident(current_schema()) || '.' || quote_ident($1))::regclass
        AND pc.contype IN ('p','u')
      GROUP BY pc.conname,pc.contype,pc.conkey
    `).all(table);
    const indexes = conn.prepare(
      "SELECT indexname,indexdef FROM pg_indexes WHERE schemaname=current_schema() AND tablename=? ORDER BY indexname"
    ).all(table);
    const constraintNames = new Set(constraints.map(c => c.conname));
    const defs = cols.map(c => {
      let type = String(c.data_type || 'text').toUpperCase();
      if (type === 'CHARACTER VARYING') type = 'VARCHAR';
      if (type === 'CHARACTER') type = 'CHAR';
      if (type === 'TIMESTAMP WITHOUT TIME ZONE') type = 'TIMESTAMP';
      if (type === 'TIMESTAMP WITH TIME ZONE') type = 'TIMESTAMPTZ';
      if (type === 'DOUBLE PRECISION') type = 'DOUBLE PRECISION';
      const serial = /nextval\(/i.test(String(c.column_default || ''));
      let line = qident(c.name) + ' ' + (serial ? 'BIGSERIAL' : type);
      if (c.is_nullable === 'NO' && !serial) line += ' NOT NULL';
      if (c.column_default && !serial) line += ' DEFAULT ' + c.column_default;
      return line;
    });
    for (const x of constraints) {
      const names = parsePgArray(x.cols);
      if (x.contype === 'p') defs.push('PRIMARY KEY (' + names.map(qident).join(',') + ')');
      if (x.contype === 'u') defs.push('UNIQUE (' + names.map(qident).join(',') + ')');
    }
    out.push(`DROP TABLE IF EXISTS ${qident(table)} CASCADE;`);
    out.push(`CREATE TABLE ${qident(table)} (${defs.join(',')});`);
    for (const idx of indexes) {
      if (constraintNames.has(idx.indexname)) continue;
      out.push(`DROP INDEX IF EXISTS ${qident(idx.indexname)};`);
      const def = String(idx.indexdef)
        .replace(new RegExp(' ON ' + schema + '\\.' + table, 'i'), ' ON ' + qident(table))
        .replace(/;$/, '');
      out.push(def + ';');
    }
    const rows = conn.prepare(`SELECT * FROM ${qident(table)}`).all();
    if (rows.length) {
      const keys = Object.keys(rows[0]);
      const colSql = keys.map(qident).join(',');
      for (const r of rows) {
        out.push(`INSERT INTO ${qident(table)} (${colSql}) VALUES (${keys.map(k => sqlValue(r[k])).join(',')});`);
        total++;
      }
    }
  }
  out.push('COMMIT;');
  out.push(`-- total ${total} baris dari ${tables.length} tabel`);
  return { sql: out.join('\n') + '\n', rows: total, tables: tables.length };
}

module.exports = { openPostgres, SyncPgConnection, dumpPostgresSql };
