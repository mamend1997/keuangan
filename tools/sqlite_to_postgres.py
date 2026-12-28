#!/usr/bin/env python3
import argparse
import re
import sqlite3
import sys

import psycopg2
from psycopg2 import sql
from psycopg2.extras import execute_values


def qident(name):
    return '"' + str(name).replace('"', '""') + '"'


def pg_type(declared):
    d = (declared or '').upper()
    if re.search(r'\b(INT|INTEGER|TINYINT|SMALLINT|MEDIUMINT)\b', d):
        return 'BIGINT'
    if re.search(r'(BIGINT|UNSIGNED BIG INT)', d):
        return 'BIGINT'
    if re.search(r'(REAL|FLOA|DOUB)', d):
        return 'NUMERIC'
    if 'NUMERIC' in d or 'DECIMAL' in d:
        return 'NUMERIC'
    if 'BLOB' in d or 'BINARY' in d:
        return 'BYTEA'
    if 'BOOL' in d:
        return 'BOOLEAN'
    if 'DATE' in d or 'TIME' in d:
        return 'TEXT'
    return 'TEXT'


def pg_default(value, column_type):
    if value is None:
        return None
    v = str(value).strip()
    low = v.lower()
    if 'datetime(' in low or 'current_timestamp' in low:
        if column_type in ('TEXT',):
            return "now()::text"
        return 'now()'
    if low == 'true':
        return 'true'
    if low == 'false':
        return 'false'
    if re.fullmatch(r'-?\d+(?:\.\d+)?', v):
        return v
    if v.startswith("'") and v.endswith("'"):
        return v.replace("''", "''")
    if re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*\([^)]*\)", v):
        return None
    return "'" + v.replace("'", "''") + "'"


def table_columns(sqlite, table):
    return sqlite.execute('PRAGMA table_info(%s)' % qident(table)).fetchall()


def create_schema(pg, schema):
    pg.execute(sql.SQL('CREATE SCHEMA IF NOT EXISTS {}').format(sql.Identifier(schema)))


def drop_and_create(pg, sqlite, schema, tables, dry_run):
    for table in tables:
        cols = table_columns(sqlite, table)
        if not cols:
            continue
        pk_cols = sorted([(c[5], c[1]) for c in cols if c[5]], key=lambda x: x[0])
        pk_names = [x[1] for x in pk_cols]
        ddl = []
        for i, c in enumerate(cols):
            cid, name, declared, notnull, default, pk = c
            typ = pg_type(declared)
            if len(pk_cols) == 1 and pk == 1 and re.search(r'\b(INT|INTEGER)\b', (declared or '').upper()):
                line = '%s BIGSERIAL' % qident(name)
            else:
                line = qident(name) + ' ' + typ
                if default is not None:
                    de = pg_default(default, typ)
                    if de:
                        line += ' DEFAULT ' + de
            if notnull and not (len(pk_cols) == 1 and pk == 1):
                line += ' NOT NULL'
            if len(pk_cols) == 1 and pk == 1:
                line += ' PRIMARY KEY'
            ddl.append(line)
        if len(pk_names) > 1:
            ddl.append('PRIMARY KEY (' + ','.join(qident(x) for x in pk_names) + ')')
        statement = sql.SQL('DROP TABLE IF EXISTS {} CASCADE').format(sql.Identifier(schema, table))
        pg.execute(statement)
        statement = sql.SQL('CREATE TABLE {} ({})').format(
            sql.Identifier(schema, table),
            sql.SQL(',').join([sql.SQL(x) for x in ddl])
        )
        pg.execute(statement)


def create_unique_indexes(pg, sqlite, schema, tables):
    for table in tables:
        for idx in sqlite.execute('PRAGMA index_list(%s)' % qident(table)).fetchall():
            seq, name, unique, origin, partial = idx
            if not unique:
                continue
            info = sqlite.execute('PRAGMA index_info(%s)' % qident(name)).fetchall()
            cols = [r[2] for r in info if r[2]]
            if not cols:
                continue
            pg_name = ('uq_' + table + '_' + '_'.join(cols))[:63].lower()
            pg.execute(sql.SQL('CREATE UNIQUE INDEX IF NOT EXISTS {} ON {} ({})').format(
                sql.Identifier(pg_name),
                sql.Identifier(schema, table),
                sql.SQL(',').join(sql.Identifier(c) for c in cols)
            ))


def copy_tables(pg, sqlite, schema, tables, batch=1000):
    for table in tables:
        cols = [r[1] for r in table_columns(sqlite, table)]
        if not cols:
            continue
        cur = sqlite.execute('SELECT ' + ','.join(qident(c) for c in cols) + ' FROM ' + qident(table))
        pg.execute(sql.SQL('TRUNCATE TABLE {} CASCADE').format(sql.Identifier(schema, table)))
        insert = sql.SQL('INSERT INTO {} ({}) VALUES %s').format(
            sql.Identifier(schema, table),
            sql.SQL(',').join(sql.Identifier(c) for c in cols)
        )
        while True:
            rows = cur.fetchmany(batch)
            if not rows:
                break
            execute_values(pg, insert.as_string(pg.connection), rows, page_size=batch)


def reset_sequences(cur, schema, tables):
    for table in tables:
        cur.execute(
            "SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema=%s AND table_name=%s AND column_name='id')",
            (schema, table)
        )
        if not cur.fetchone()[0]:
            continue
        cur.execute(
            "SELECT pg_get_serial_sequence(%s, %s)",
            ('%s.%s' % (schema, table), 'id')
        )
        row = cur.fetchone()
        if not row or not row[0]:
            continue
        cur.execute(
            "SELECT COALESCE(MAX(id), 0) FROM " + qident(schema) + '.' + qident(table)
        )
        maximum = cur.fetchone()[0]
        cur.execute(
            "SELECT setval(%s::regclass, GREATEST(%s, 1), %s)",
            (row[0], maximum, maximum > 0)
        )


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--sqlite', required=True)
    ap.add_argument('--dsn', required=True)
    ap.add_argument('--schema', default='public')
    ap.add_argument('--dry-run', action='store_true')
    ap.add_argument('--truncate-only', action='store_true')
    args = ap.parse_args()

    sqlite = sqlite3.connect('file:' + args.sqlite + '?mode=ro', uri=True)
    tables = [r[0] for r in sqlite.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
    )]
    if args.dry_run:
        print('SQLite tables:', len(tables))
        print('First:', ', '.join(tables[:20]))
        print('Rows:', sum(sqlite.execute('SELECT count(*) FROM ' + qident(t)).fetchone()[0] for t in tables))
        return

    pg = psycopg2.connect(args.dsn)
    pg.autocommit = False
    try:
        with pg.cursor() as cur:
            create_schema(cur, args.schema)
            drop_and_create(cur, sqlite, args.schema, tables, args.dry_run)
            create_unique_indexes(cur, sqlite, args.schema, tables)
            copy_tables(cur, sqlite, args.schema, tables)
            reset_sequences(cur, args.schema, tables)
        pg.commit()
        print('Migrated', len(tables), 'tables from', args.sqlite)
    except Exception:
        pg.rollback()
        raise
    finally:
        pg.close()
        sqlite.close()


if __name__ == '__main__':
    main()
