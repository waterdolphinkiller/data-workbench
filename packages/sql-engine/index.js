/**
 * Data Workbench SQL engine — zero-dependency SQL over ColumnarTable / DataHandle, in browsers and Node.
 *
 * Supported:
 *   SELECT [DISTINCT] expr [AS alias], … | * | t.*
 *   FROM table [AS] t  [ [INNER | LEFT [OUTER]] JOIN table2 [AS] u ON expr ] …
 *   WHERE expr   GROUP BY expr, …   HAVING expr   ORDER BY expr|alias|ordinal [ASC|DESC], …   LIMIT n [OFFSET m]
 * Expressions: + - * / %, ||, = != <> < <= > >=, AND OR NOT, IS [NOT] NULL, [NOT] IN (…),
 *   [NOT] BETWEEN … AND …, [NOT] LIKE / ILIKE, CASE WHEN … THEN … [ELSE …] END, CAST(x AS type)
 * Aggregates: COUNT(*), COUNT([DISTINCT] x), SUM, AVG, MIN, MAX, MEDIAN, GROUP_CONCAT(x [, sep])
 * Functions: LOWER UPPER TRIM LTRIM RTRIM LENGTH SUBSTR REPLACE CONCAT ROUND ABS FLOOR CEIL
 *   COALESCE IFNULL NULLIF YEAR MONTH DAY DATE
 *
 * Values from CSV are strings; comparisons and arithmetic treat numeric-looking text as numbers,
 * like SQLite's type affinity, so `amount > 100` works on raw CSV columns.
 */

import { DataHandle } from '../engine-core/index.js';

export class SqlError extends Error {
  constructor(message, position = null) {
    super(position === null ? message : `${message} (at character ${position + 1})`);
    this.name = 'SqlError';
    this.position = position;
  }
}

// ---------------------------------------------------------------------------
// Tokenizer
// ---------------------------------------------------------------------------

const KEYWORDS = new Set([
  'SELECT', 'DISTINCT', 'FROM', 'AS', 'JOIN', 'INNER', 'LEFT', 'OUTER', 'ON', 'WHERE', 'GROUP', 'BY', 'HAVING',
  'ORDER', 'ASC', 'DESC', 'LIMIT', 'OFFSET', 'AND', 'OR', 'NOT', 'IS', 'NULL', 'IN', 'BETWEEN', 'LIKE', 'ILIKE',
  'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'CAST', 'TRUE', 'FALSE', 'NULLS', 'FIRST', 'LAST',
]);

export function tokenize(sql) {
  const tokens = [];
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === '-' && sql[i + 1] === '-') { while (i < n && sql[i] !== '\n') i++; continue; }
    if (ch === '/' && sql[i + 1] === '*') { const end = sql.indexOf('*/', i + 2); i = end === -1 ? n : end + 2; continue; }
    const start = i;
    if (ch === "'") {
      let s = '';
      i++;
      for (;;) {
        if (i >= n) throw new SqlError('Unterminated string literal', start);
        if (sql[i] === "'") { if (sql[i + 1] === "'") { s += "'"; i += 2; continue; } i++; break; }
        s += sql[i++];
      }
      tokens.push({ type: 'string', value: s, pos: start });
      continue;
    }
    if (ch === '"' || ch === '`' || ch === '[') {
      const close = ch === '[' ? ']' : ch;
      const end = sql.indexOf(close, i + 1);
      if (end === -1) throw new SqlError('Unterminated quoted identifier', start);
      tokens.push({ type: 'ident', value: sql.slice(i + 1, end), quoted: true, pos: start });
      i = end + 1;
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(sql[i + 1] || ''))) {
      const m = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(sql.slice(i));
      tokens.push({ type: 'number', value: Number(m[0]), pos: start });
      i += m[0].length;
      continue;
    }
    if (/[A-Za-z_À-￿]/.test(ch)) {
      const m = /^[A-Za-z_À-￿][A-Za-z0-9_$À-￿]*/.exec(sql.slice(i));
      const upper = m[0].toUpperCase();
      tokens.push(KEYWORDS.has(upper) ? { type: 'kw', value: upper, pos: start } : { type: 'ident', value: m[0], pos: start });
      i += m[0].length;
      continue;
    }
    const two = sql.slice(i, i + 2);
    if (['<=', '>=', '<>', '!=', '||', '=='].includes(two)) { tokens.push({ type: 'op', value: two === '==' ? '=' : two, pos: start }); i += 2; continue; }
    if ('=<>+-*/%(),.;'.includes(ch)) { tokens.push({ type: 'op', value: ch, pos: start }); i++; continue; }
    throw new SqlError(`Unexpected character "${ch}"`, start);
  }
  tokens.push({ type: 'eof', value: null, pos: n });
  return tokens;
}

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

const AGGREGATES = new Set(['COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'MEDIAN', 'GROUP_CONCAT']);

export function parseSql(sql) {
  const t = tokenize(sql);
  let p = 0;
  const peek = (o = 0) => t[p + o];
  const isKw = (kw, o = 0) => peek(o).type === 'kw' && peek(o).value === kw;
  const isOp = (op, o = 0) => peek(o).type === 'op' && peek(o).value === op;
  const fail = (msg) => { throw new SqlError(msg, peek().pos); };
  const expectKw = (kw) => { if (!isKw(kw)) fail(`Expected ${kw} but found ${describe(peek())}`); p++; };
  const expectOp = (op) => { if (!isOp(op)) fail(`Expected "${op}" but found ${describe(peek())}`); p++; };
  const describe = (tok) => (tok.type === 'eof' ? 'end of query' : tok.type === 'string' ? `'${tok.value}'` : `"${tok.value}"`);
  const ident = () => {
    const tok = peek();
    if (tok.type !== 'ident') fail(`Expected a name but found ${describe(tok)}`);
    p++;
    return tok.value;
  };

  function parseQuery() {
    expectKw('SELECT');
    const q = { distinct: false, select: [], from: null, joins: [], where: null, groupBy: [], having: null, orderBy: [], limit: null, offset: null };
    if (isKw('DISTINCT')) { p++; q.distinct = true; }
    do {
      if (isOp('*')) { p++; q.select.push({ star: true, table: null }); continue; }
      if (peek().type === 'ident' && isOp('.', 1) && isOp('*', 2)) { const tbl = ident(); p += 2; q.select.push({ star: true, table: tbl }); continue; }
      const pos = peek().pos;
      const expr = parseExpr();
      let alias = null;
      if (isKw('AS')) { p++; alias = peek().type === 'string' ? t[p++].value : ident(); }
      else if (peek().type === 'ident') alias = ident();
      q.select.push({ expr, alias, text: sql.slice(pos, peek().pos).trim().replace(/\s+AS\s+.*$/i, '') });
    } while (isOp(',') && ++p);
    if (isKw('FROM')) {
      p++;
      q.from = parseTableRef();
      for (;;) {
        let type = null;
        if (isKw('JOIN')) { type = 'INNER'; p++; }
        else if (isKw('INNER') && isKw('JOIN', 1)) { type = 'INNER'; p += 2; }
        else if (isKw('LEFT')) { p++; if (isKw('OUTER')) p++; expectKw('JOIN'); type = 'LEFT'; }
        else break;
        const table = parseTableRef();
        expectKw('ON');
        q.joins.push({ type, table, on: parseExpr() });
      }
    }
    if (isKw('WHERE')) { p++; q.where = parseExpr(); }
    if (isKw('GROUP')) { p++; expectKw('BY'); do q.groupBy.push(parseExpr()); while (isOp(',') && ++p); }
    if (isKw('HAVING')) { p++; q.having = parseExpr(); }
    if (isKw('ORDER')) {
      p++;
      expectKw('BY');
      do {
        const expr = parseExpr();
        let desc = false;
        if (isKw('ASC')) p++;
        else if (isKw('DESC')) { p++; desc = true; }
        let nullsFirst = null;
        if (isKw('NULLS')) { p++; if (isKw('FIRST')) { p++; nullsFirst = true; } else { expectKw('LAST'); nullsFirst = false; } }
        q.orderBy.push({ expr, desc, nullsFirst });
      } while (isOp(',') && ++p);
    }
    if (isKw('LIMIT')) {
      p++;
      if (peek().type !== 'number') fail('LIMIT needs a number');
      q.limit = t[p++].value;
      if (isOp(',')) { p++; q.offset = q.limit; q.limit = t[p++].value; }
    }
    if (isKw('OFFSET')) { p++; if (peek().type !== 'number') fail('OFFSET needs a number'); q.offset = t[p++].value; }
    if (isOp(';')) p++;
    if (peek().type !== 'eof') fail(`Unexpected ${describe(peek())}`);
    return q;
  }

  function parseTableRef() {
    const name = ident();
    let alias = name;
    if (isKw('AS')) { p++; alias = ident(); }
    else if (peek().type === 'ident') alias = ident();
    return { name, alias };
  }

  function parseExpr() { return parseOr(); }
  function parseOr() {
    let left = parseAnd();
    while (isKw('OR')) { p++; left = { type: 'bin', op: 'OR', left, right: parseAnd() }; }
    return left;
  }
  function parseAnd() {
    let left = parseNot();
    while (isKw('AND')) { p++; left = { type: 'bin', op: 'AND', left, right: parseNot() }; }
    return left;
  }
  function parseNot() {
    if (isKw('NOT')) { p++; return { type: 'not', expr: parseNot() }; }
    return parseComparison();
  }
  function parseComparison() {
    const left = parseAdditive();
    if (peek().type === 'op' && ['=', '!=', '<>', '<', '<=', '>', '>='].includes(peek().value)) {
      const op = t[p++].value;
      return { type: 'cmp', op: op === '<>' ? '!=' : op, left, right: parseAdditive() };
    }
    if (isKw('IS')) {
      p++;
      let negate = false;
      if (isKw('NOT')) { p++; negate = true; }
      expectKw('NULL');
      return { type: 'isnull', expr: left, negate };
    }
    let negate = false;
    if (isKw('NOT') && (isKw('IN', 1) || isKw('BETWEEN', 1) || isKw('LIKE', 1) || isKw('ILIKE', 1))) { p++; negate = true; }
    if (isKw('IN')) {
      p++;
      expectOp('(');
      const list = [];
      do list.push(parseExpr()); while (isOp(',') && ++p);
      expectOp(')');
      return { type: 'in', expr: left, list, negate };
    }
    if (isKw('BETWEEN')) {
      p++;
      const lo = parseAdditive();
      expectKw('AND');
      return { type: 'between', expr: left, lo, hi: parseAdditive(), negate };
    }
    if (isKw('LIKE') || isKw('ILIKE')) {
      p++;
      return { type: 'like', expr: left, pattern: parseAdditive(), negate };
    }
    return left;
  }
  function parseAdditive() {
    let left = parseMultiplicative();
    while (isOp('+') || isOp('-') || isOp('||')) { const op = t[p++].value; left = { type: 'bin', op, left, right: parseMultiplicative() }; }
    return left;
  }
  function parseMultiplicative() {
    let left = parseUnary();
    while (isOp('*') || isOp('/') || isOp('%')) { const op = t[p++].value; left = { type: 'bin', op, left, right: parseUnary() }; }
    return left;
  }
  function parseUnary() {
    if (isOp('-')) { p++; return { type: 'neg', expr: parseUnary() }; }
    if (isOp('+')) { p++; return parseUnary(); }
    return parsePrimary();
  }
  function parsePrimary() {
    const tok = peek();
    if (tok.type === 'number') { p++; return { type: 'lit', value: tok.value }; }
    if (tok.type === 'string') { p++; return { type: 'lit', value: tok.value }; }
    if (isKw('NULL')) { p++; return { type: 'lit', value: null }; }
    if (isKw('TRUE')) { p++; return { type: 'lit', value: true }; }
    if (isKw('FALSE')) { p++; return { type: 'lit', value: false }; }
    if (isOp('(')) { p++; const e = parseExpr(); expectOp(')'); return e; }
    if (isKw('CASE')) {
      p++;
      let subject = null;
      if (!isKw('WHEN')) subject = parseExpr();
      const whens = [];
      while (isKw('WHEN')) { p++; const cond = parseExpr(); expectKw('THEN'); whens.push({ cond, value: parseExpr() }); }
      if (!whens.length) fail('CASE needs at least one WHEN');
      let otherwise = null;
      if (isKw('ELSE')) { p++; otherwise = parseExpr(); }
      expectKw('END');
      return { type: 'case', subject, whens, otherwise };
    }
    if (isKw('CAST')) {
      p++;
      expectOp('(');
      const expr = parseExpr();
      expectKw('AS');
      const typeName = ident().toUpperCase();
      if (isOp('(')) { while (!isOp(')')) p++; p++; } // VARCHAR(20) etc.
      expectOp(')');
      return { type: 'cast', expr, to: typeName };
    }
    if (tok.type === 'ident') {
      p++;
      if (isOp('(')) {
        p++;
        const name = tok.value.toUpperCase();
        const fn = { type: 'call', name, args: [], distinct: false, star: false, pos: tok.pos };
        if (isOp('*')) { p++; fn.star = true; }
        else if (!isOp(')')) {
          if (isKw('DISTINCT')) { p++; fn.distinct = true; }
          do fn.args.push(parseExpr()); while (isOp(',') && ++p);
        }
        expectOp(')');
        fn.aggregate = AGGREGATES.has(name);
        return fn;
      }
      if (isOp('.')) { p++; return { type: 'col', table: tok.value, name: ident(), pos: tok.pos }; }
      return { type: 'col', table: null, name: tok.value, pos: tok.pos };
    }
    fail(`Unexpected ${describe(tok)}`);
  }

  return parseQuery();
}

// ---------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------

const NUMERIC_RE = /^\s*[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?\s*$/;
const isNull = (v) => v === null || v === undefined;

function asNumber(v) {
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'string' && NUMERIC_RE.test(v)) return Number(v);
  return NaN;
}

/** -1 / 0 / 1, numeric when both sides look numeric, text otherwise; null if either side is NULL. */
function compare(a, b) {
  if (isNull(a) || isNull(b)) return null;
  const na = asNumber(a);
  const nb = asNumber(b);
  if (!Number.isNaN(na) && !Number.isNaN(nb)) return na < nb ? -1 : na > nb ? 1 : 0;
  const sa = String(a);
  const sb = String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

const truthy = (v) => !isNull(v) && v !== false && v !== 0 && v !== '0' && v !== '';

function likeToRegex(pattern, caseInsensitive) {
  let re = '';
  for (const ch of String(pattern)) re += ch === '%' ? '[\\s\\S]*' : ch === '_' ? '[\\s\\S]' : ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${re}$`, caseInsensitive ? 'i' : '');
}

function toDate(v) {
  if (isNull(v)) return null;
  const s = String(v);
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (iso) return { y: +iso[1], m: +iso[2], d: +iso[3] };
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate() };
}

const SCALARS = {
  LOWER: (s) => (isNull(s) ? null : String(s).toLowerCase()),
  UPPER: (s) => (isNull(s) ? null : String(s).toUpperCase()),
  TRIM: (s) => (isNull(s) ? null : String(s).trim()),
  LTRIM: (s) => (isNull(s) ? null : String(s).trimStart()),
  RTRIM: (s) => (isNull(s) ? null : String(s).trimEnd()),
  LENGTH: (s) => (isNull(s) ? null : [...String(s)].length),
  SUBSTR: (s, start, len) => {
    if (isNull(s)) return null;
    const chars = [...String(s)];
    const from = Math.max(0, asNumber(start) - 1);
    return chars.slice(from, isNull(len) ? undefined : from + asNumber(len)).join('');
  },
  REPLACE: (s, a, b) => (isNull(s) ? null : String(s).split(String(a ?? '')).join(String(b ?? ''))),
  CONCAT: (...xs) => xs.map((x) => (isNull(x) ? '' : String(x))).join(''),
  ROUND: (x, d = 0) => { const n = asNumber(x); if (Number.isNaN(n)) return null; const f = 10 ** asNumber(d); return Math.round(n * f) / f; },
  ABS: (x) => { const n = asNumber(x); return Number.isNaN(n) ? null : Math.abs(n); },
  FLOOR: (x) => { const n = asNumber(x); return Number.isNaN(n) ? null : Math.floor(n); },
  CEIL: (x) => { const n = asNumber(x); return Number.isNaN(n) ? null : Math.ceil(n); },
  COALESCE: (...xs) => xs.find((x) => !isNull(x) && x !== '') ?? null,
  NULLIF: (a, b) => (compare(a, b) === 0 ? null : a),
  YEAR: (v) => toDate(v)?.y ?? null,
  MONTH: (v) => toDate(v)?.m ?? null,
  DAY: (v) => toDate(v)?.d ?? null,
  DATE: (v) => { const d = toDate(v); return d ? `${d.y}-${String(d.m).padStart(2, '0')}-${String(d.d).padStart(2, '0')}` : null; },
};
SCALARS.SUBSTRING = SCALARS.SUBSTR;
SCALARS.IFNULL = SCALARS.COALESCE;
SCALARS.CEILING = SCALARS.CEIL;
SCALARS.LEN = SCALARS.LENGTH;

function castValue(v, to) {
  if (isNull(v)) return null;
  if (['INTEGER', 'INT', 'BIGINT'].includes(to)) { const n = asNumber(v); return Number.isNaN(n) ? null : Math.trunc(n); }
  if (['REAL', 'FLOAT', 'DOUBLE', 'NUMERIC', 'DECIMAL', 'NUMBER'].includes(to)) { const n = asNumber(v); return Number.isNaN(n) ? null : n; }
  if (['TEXT', 'VARCHAR', 'STRING', 'CHAR'].includes(to)) return String(v);
  if (to === 'DATE') return SCALARS.DATE(v);
  if (to === 'BOOLEAN' || to === 'BOOL') return truthy(v);
  throw new SqlError(`Unknown CAST type ${to}`);
}

function levenshtein(a, b) {
  const dp = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j];
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + (a[i - 1].toLowerCase() === b[j - 1].toLowerCase() ? 0 : 1));
      prev = tmp;
    }
  }
  return dp[b.length];
}

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------

function toColumnar(input) {
  const handle = input instanceof DataHandle ? input : DataHandle.fromAny(input);
  return handle.asColumnar();
}

function hasAggregate(e) {
  if (!e || typeof e !== 'object') return false;
  if (e.type === 'call' && e.aggregate) return true;
  return Object.values(e).some((v) => (Array.isArray(v) ? v.some(hasAggregate) : typeof v === 'object' && v !== null && hasAggregate(v)));
}

/**
 * Run a SQL query.
 * @param {string} sql
 * @param {Record<string, DataHandle|object>} tables name → DataHandle / ColumnarTable / {columns, rows} / array of objects
 * @param {{ maxRows?: number, legacyAggregateNames?: boolean }} [options]
 * @returns {DataHandle} rows result with meta { sql, rowsScanned, elapsedMs }
 */
export function runSql(sql, tables, options = {}) {
  const started = Date.now();
  const q = parseSql(String(sql || ''));
  const lookup = new Map(Object.entries(tables).map(([k, v]) => [k.toLowerCase(), v]));
  const sources = [];

  const addSource = (ref) => {
    const input = lookup.get(ref.name.toLowerCase());
    if (!input) {
      const names = [...lookup.keys()];
      const best = names.sort((a, b) => levenshtein(ref.name, a) - levenshtein(ref.name, b))[0];
      throw new SqlError(`Unknown table "${ref.name}". Available: ${names.join(', ') || '(none)'}${best && levenshtein(ref.name, best) <= 3 ? ` — did you mean "${best}"?` : ''}`);
    }
    const table = toColumnar(input);
    const colMap = new Map(table.columns.map((c) => [c.toLowerCase(), c]));
    const getters = new Map();
    const getter = (name) => {
      const real = colMap.get(name.toLowerCase());
      if (!getters.has(real)) {
        const vec = table.getColumn(real);
        getters.set(real, (i) => (i < 0 ? null : vec.get(table.physicalIndex(i))));
      }
      return getters.get(real);
    };
    sources.push({ alias: ref.alias, name: ref.name, table, colMap, getter });
  };

  if (!q.from) {
    // SELECT without FROM: evaluate once
    sources.push(null);
  } else {
    addSource(q.from);
    for (const j of q.joins) addSource(j.table);
  }

  // rows of the (joined) relation: one Int32Array of row indices per source
  let positions;

  const resolveColumn = (node) => {
    if (!q.from) throw new SqlError(`Unknown column "${node.name}" (no FROM clause)`, node.pos);
    const cands = node.table
      ? sources.map((s, i) => [s, i]).filter(([s]) => s.alias.toLowerCase() === node.table.toLowerCase() || s.name.toLowerCase() === node.table.toLowerCase())
      : sources.map((s, i) => [s, i]).filter(([s]) => s.colMap.has(node.name.toLowerCase()));
    if (node.table && !cands.length) throw new SqlError(`Unknown table alias "${node.table}"`, node.pos);
    const withCol = cands.filter(([s]) => s.colMap.has(node.name.toLowerCase()));
    if (!withCol.length) {
      const all = [...new Set(sources.flatMap((s) => s.table.columns))];
      const best = all.sort((a, b) => levenshtein(node.name, a) - levenshtein(node.name, b))[0];
      throw new SqlError(`Unknown column "${node.name}"${best && levenshtein(node.name, best) <= 3 ? ` — did you mean "${best}"?` : ''}`, node.pos);
    }
    if (withCol.length > 1) throw new SqlError(`Column "${node.name}" is ambiguous; prefix it with a table alias`, node.pos);
    const [src, idx] = withCol[0];
    const get = src.getter(node.name);
    return { srcIndex: idx, get, direct: src.direct === true };
  };

  // compile an expression to (r) => value, r = position in the joined relation
  const compile = (e, ctx = 'row') => {
    switch (e.type) {
      case 'lit': { const v = e.value; return () => v; }
      case 'col': {
        const { srcIndex, get, direct } = resolveColumn(e);
        if (direct) return () => get();
        return (r) => get(positions[srcIndex][r]);
      }
      case 'neg': { const f = compile(e.expr, ctx); return (r) => { const n = asNumber(f(r)); return Number.isNaN(n) ? null : -n; }; }
      case 'not': { const f = compile(e.expr, ctx); return (r) => { const v = f(r); return isNull(v) ? null : !truthy(v); }; }
      case 'bin': {
        const l = compile(e.left, ctx);
        const rt = compile(e.right, ctx);
        switch (e.op) {
          case 'AND': return (r) => truthy(l(r)) && truthy(rt(r));
          case 'OR': return (r) => truthy(l(r)) || truthy(rt(r));
          case '||': return (r) => { const a = l(r), b = rt(r); return isNull(a) || isNull(b) ? null : `${a}${b}`; };
          default: {
            const op = e.op;
            return (r) => {
              const a = asNumber(l(r)), b = asNumber(rt(r));
              if (Number.isNaN(a) || Number.isNaN(b)) return null;
              if (op === '+') return a + b;
              if (op === '-') return a - b;
              if (op === '*') return a * b;
              if (op === '/') return b === 0 ? null : a / b;
              return b === 0 ? null : a % b;
            };
          }
        }
      }
      case 'cmp': {
        const l = compile(e.left, ctx);
        const rt = compile(e.right, ctx);
        const test = { '=': (c) => c === 0, '!=': (c) => c !== 0, '<': (c) => c < 0, '<=': (c) => c <= 0, '>': (c) => c > 0, '>=': (c) => c >= 0 }[e.op];
        return (r) => { const c = compare(l(r), rt(r)); return c === null ? null : test(c); };
      }
      case 'isnull': { const f = compile(e.expr, ctx); return (r) => { const v = f(r); const nul = isNull(v) || v === ''; return e.negate ? !nul : nul; }; }
      case 'in': {
        const f = compile(e.expr, ctx);
        const items = e.list.map((x) => compile(x, ctx));
        return (r) => { const v = f(r); if (isNull(v)) return null; const hit = items.some((g) => compare(v, g(r)) === 0); return e.negate ? !hit : hit; };
      }
      case 'between': {
        const f = compile(e.expr, ctx), lo = compile(e.lo, ctx), hi = compile(e.hi, ctx);
        return (r) => { const v = f(r); const a = compare(v, lo(r)), b = compare(v, hi(r)); if (a === null || b === null) return null; const inside = a >= 0 && b <= 0; return e.negate ? !inside : inside; };
      }
      case 'like': {
        const f = compile(e.expr, ctx);
        // SQLite-style: LIKE is case-insensitive for ASCII; ILIKE kept for Postgres users
        if (e.pattern.type === 'lit') {
          const re = likeToRegex(e.pattern.value, true);
          return (r) => { const v = f(r); if (isNull(v)) return null; const m = re.test(String(v)); return e.negate ? !m : m; };
        }
        const pat = compile(e.pattern, ctx);
        return (r) => { const v = f(r), pv = pat(r); if (isNull(v) || isNull(pv)) return null; const m = likeToRegex(pv, true).test(String(v)); return e.negate ? !m : m; };
      }
      case 'case': {
        const subject = e.subject ? compile(e.subject, ctx) : null;
        const whens = e.whens.map((w) => ({ cond: compile(w.cond, ctx), value: compile(w.value, ctx) }));
        const other = e.otherwise ? compile(e.otherwise, ctx) : () => null;
        return (r) => {
          const s = subject ? subject(r) : undefined;
          for (const w of whens) if (subject ? compare(s, w.cond(r)) === 0 : truthy(w.cond(r))) return w.value(r);
          return other(r);
        };
      }
      case 'cast': { const f = compile(e.expr, ctx); return (r) => castValue(f(r), e.to); }
      case 'call': {
        if (e.aggregate) {
          if (ctx !== 'group') throw new SqlError(`${e.name}() is an aggregate; use it in SELECT/HAVING/ORDER BY with GROUP BY, or over the whole table`, e.pos);
          return compileAggregate(e);
        }
        const fn = SCALARS[e.name];
        if (!fn) throw new SqlError(`Unknown function ${e.name}()`, e.pos);
        const args = e.args.map((a) => compile(a, ctx));
        return (r) => fn(...args.map((a) => a(r)));
      }
      default: throw new SqlError(`Unsupported expression ${e.type}`);
    }
  };

  // in group context, r is a group object { rows: number[] }; aggregates scan its rows
  const compileAggregate = (e) => {
    const inner = e.star ? null : e.args[0] ? compile(e.args[0], 'row') : null;
    if (!e.star && !inner) throw new SqlError(`${e.name}() needs an argument`, e.pos);
    const sep = e.args[1] ? compile(e.args[1], 'row') : null;
    return (g) => {
      const rows = g.rows;
      if (e.name === 'COUNT') {
        if (e.star) return rows.length;
        if (e.distinct) { const s = new Set(); for (const r of rows) { const v = inner(r); if (!isNull(v) && v !== '') s.add(String(v)); } return s.size; }
        let c = 0;
        for (const r of rows) { const v = inner(r); if (!isNull(v) && v !== '') c++; }
        return c;
      }
      let values = [];
      for (const r of rows) { const v = inner(r); if (!isNull(v) && v !== '') values.push(v); }
      if (e.distinct) values = [...new Map(values.map((v) => [String(v), v])).values()];
      if (e.name === 'GROUP_CONCAT') return values.length ? values.map(String).join(sep ? String(sep(rows[0]) ?? ',') : ',') : null;
      if (e.name === 'MIN' || e.name === 'MAX') {
        if (!values.length) return null;
        let best = values[0];
        for (const v of values) { const c = compare(v, best); if ((e.name === 'MIN' && c < 0) || (e.name === 'MAX' && c > 0)) best = v; }
        const n = asNumber(best);
        return Number.isNaN(n) ? best : n;
      }
      const nums = [];
      for (const v of values) { const n = asNumber(v); if (!Number.isNaN(n)) nums.push(n); }
      if (!nums.length) return null;
      if (e.name === 'SUM') return nums.reduce((a, b) => a + b, 0);
      if (e.name === 'AVG') return nums.reduce((a, b) => a + b, 0) / nums.length;
      nums.sort((a, b) => a - b);
      const mid = nums.length >> 1;
      return nums.length % 2 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
    };
  };


  // does an expression read any column of sources[srcIdx] (or a later source)?
  const referencesSource = (e, srcIdx) => {
    if (!e || typeof e !== 'object') return false;
    if (Array.isArray(e)) return e.some((x) => referencesSource(x, srcIdx));
    if (e.type === 'col') {
      try { return resolveColumn(e).srcIndex >= srcIdx; } catch { return true; }
    }
    return Object.values(e).some((v) => referencesSource(v, srcIdx));
  };

  // ---- FROM / JOIN ----
  if (!q.from) {
    positions = [new Int32Array([0])];
  } else {
    const n0 = sources[0].table.rowCount;
    positions = [Int32Array.from({ length: n0 }, (_, i) => i)];
    for (let j = 0; j < q.joins.length; j++) {
      const join = q.joins[j];
      const srcIdx = j + 1;
      const right = sources[srcIdx];
      const nRight = right.table.rowCount;
      const leftCount = positions[0].length;
      // equi-join fast path: <left expr> = <right column>
      let hashed = null;
      if (join.on.type === 'cmp' && join.on.op === '=') {
        for (const [a, b] of [[join.on.left, join.on.right], [join.on.right, join.on.left]]) {
          if (b.type !== 'col') continue;
          let rb;
          try { rb = resolveColumn(b); } catch { continue; }
          if (rb.srcIndex !== srcIdx) continue;
          if (referencesSource(a, srcIdx)) continue;
          hashed = { leftExpr: a, rightGet: rb.get };
          break;
        }
      }
      const outPos = positions.map(() => []);
      const rightPos = [];
      if (hashed) {
        const index = new Map();
        for (let i = 0; i < nRight; i++) {
          const v = hashed.rightGet(i);
          if (isNull(v) || v === '') continue;
          const n = asNumber(v);
          const key = Number.isNaN(n) ? `s:${v}` : `n:${n}`;
          if (!index.has(key)) index.set(key, []);
          index.get(key).push(i);
        }
        positions.push(new Int32Array(0)); // placeholder so compile() can reference srcIdx
        const leftFn = compile(hashed.leftExpr, 'row');
        positions.pop();
        for (let r = 0; r < leftCount; r++) {
          const v = leftFn(r);
          const n = asNumber(v);
          const matches = isNull(v) || v === '' ? null : index.get(Number.isNaN(n) ? `s:${v}` : `n:${n}`);
          if (matches) for (const m of matches) { for (let s = 0; s < positions.length; s++) outPos[s].push(positions[s][r]); rightPos.push(m); }
          else if (join.type === 'LEFT') { for (let s = 0; s < positions.length; s++) outPos[s].push(positions[s][r]); rightPos.push(-1); }
        }
      } else {
        if (leftCount * nRight > 5_000_000) throw new SqlError('This JOIN is not an equality on a column and would compare more than 5 million row pairs; join on equal columns instead');
        // nested loop: evaluate ON against each candidate pair
        const pairPositions = [...positions.map(() => []), []];
        for (let r = 0; r < leftCount; r++) for (let i = 0; i < nRight; i++) { for (let s = 0; s < positions.length; s++) pairPositions[s].push(positions[s][r]); pairPositions[srcIdx].push(i); }
        const saved = positions;
        positions = pairPositions.map((a) => Int32Array.from(a));
        const on = compile(join.on, 'row');
        const keep = [];
        for (let k = 0; k < positions[0].length; k++) if (truthy(on(k))) keep.push(k);
        const matchedLeft = new Set(keep.map((k) => Math.floor(k / nRight)));
        for (const k of keep) { for (let s = 0; s < saved.length; s++) outPos[s].push(positions[s][k]); rightPos.push(positions[srcIdx][k]); }
        if (join.type === 'LEFT') for (let r = 0; r < leftCount; r++) if (!matchedLeft.has(r)) { for (let s = 0; s < saved.length; s++) outPos[s].push(saved[s][r]); rightPos.push(-1); }
        positions = saved;
      }
      positions = [...outPos.map((a) => Int32Array.from(a)), Int32Array.from(rightPos)];
    }
  }
  const rowsScanned = positions[0].length;

  // ---- WHERE ----
  if (q.where) {
    if (hasAggregate(q.where)) throw new SqlError('Aggregates are not allowed in WHERE; use HAVING');
    const pred = compile(q.where, 'row');
    const keep = [];
    for (let r = 0; r < positions[0].length; r++) if (truthy(pred(r))) keep.push(r);
    positions = positions.map((col) => Int32Array.from(keep, (k) => col[k]));
  }
  const count = positions[0].length;

  // ---- SELECT list expansion ----
  const items = [];
  for (const s of q.select) {
    if (s.star) {
      const srcs = s.table ? sources.filter((x) => x && x.alias.toLowerCase() === s.table.toLowerCase()) : sources.filter(Boolean);
      if (s.table && !srcs.length) throw new SqlError(`Unknown table alias "${s.table}"`);
      const multi = sources.filter(Boolean).length > 1;
      for (const src of srcs) for (const c of src.table.columns) items.push({ expr: { type: 'col', table: src.alias, name: c }, alias: multi && !s.table && items.some((it) => it.alias === c) ? `${src.alias}.${c}` : c });
    } else {
      let alias = s.alias || (s.expr.type === 'col' ? s.expr.name : s.text);
      // workflows saved before v3 expect "count_rows" / "sum_amount" for unaliased aggregates
      if (!s.alias && options.legacyAggregateNames && s.expr.type === 'call' && s.expr.aggregate) {
        const arg = s.expr.star ? 'rows' : s.expr.args[0]?.type === 'col' ? s.expr.args[0].name : 'value';
        alias = `${s.expr.name.toLowerCase()}_${arg}`;
      }
      items.push({ expr: s.expr, alias });
    }
  }
  const aliasIndex = new Map(items.map((it, i) => [it.alias.toLowerCase(), i]));

  const grouped = q.groupBy.length > 0 || items.some((it) => hasAggregate(it.expr)) || hasAggregate(q.having);
  let outRows = [];
  let sortKeys = [];

  const orderExprFor = (o) => {
    if (o.expr.type === 'lit' && typeof o.expr.value === 'number') {
      const idx = o.expr.value - 1;
      if (idx < 0 || idx >= items.length) throw new SqlError(`ORDER BY ${o.expr.value} is out of range`);
      return { outIndex: idx };
    }
    if (o.expr.type === 'col' && !o.expr.table && aliasIndex.has(o.expr.name.toLowerCase())) return { outIndex: aliasIndex.get(o.expr.name.toLowerCase()) };
    return { expr: o.expr };
  };
  const orders = q.orderBy.map((o) => ({ ...o, ...orderExprFor(o) }));

  if (grouped) {
    const keyFns = q.groupBy.map((g) => {
      if (g.type === 'lit' && typeof g.value === 'number') return compile(items[g.value - 1].expr, 'row');
      if (g.type === 'col' && !g.table && aliasIndex.has(g.name.toLowerCase()) && !sources.some((s) => s && s.colMap.has(g.name.toLowerCase()))) return compile(items[aliasIndex.get(g.name.toLowerCase())].expr, 'row');
      return compile(g, 'row');
    });
    const groups = new Map();
    for (let r = 0; r < count; r++) {
      const key = keyFns.length ? keyFns.map((f) => { const v = f(r); return isNull(v) ? '\u0000' : String(v); }).join('\u0001') : '';
      let g = groups.get(key);
      if (!g) { g = { rows: [] }; groups.set(key, g); }
      g.rows.push(r);
    }
    if (!keyFns.length && !groups.size) groups.set('', { rows: [] }); // aggregate over empty input → one row
    const itemFns = items.map((it) => groupFn(it.expr));
    const havingFn = q.having ? groupFn(q.having) : null;
    const orderFns = orders.map((o) => (o.outIndex !== undefined ? null : groupFn(o.expr)));
    for (const g of groups.values()) {
      if (havingFn && !truthy(havingFn(g))) continue;
      const vals = itemFns.map((f) => f(g));
      outRows.push(vals);
      sortKeys.push(orders.map((o, k) => (o.outIndex !== undefined ? vals[o.outIndex] : orderFns[k](g))));
    }
  } else {
    if (q.having) throw new SqlError('HAVING needs GROUP BY or an aggregate');
    const itemFns = items.map((it) => compile(it.expr, 'row'));
    const orderFns = orders.map((o) => (o.outIndex !== undefined ? null : compile(o.expr, 'row')));
    for (let r = 0; r < count; r++) {
      const vals = itemFns.map((f) => f(r));
      outRows.push(vals);
      if (orders.length) sortKeys.push(orders.map((o, k) => (o.outIndex !== undefined ? vals[o.outIndex] : orderFns[k](r))));
    }
  }

  function groupFn(expr) {
    if (!hasAggregate(expr)) { const f = compile(expr, 'row'); return (g) => (g.rows.length ? f(g.rows[0]) : null); }
    return compileGroupExpr(expr);
  }
  function compileGroupExpr(e) {
    if (e.type === 'call' && e.aggregate) return compileAggregate(e);
    if (!hasAggregate(e)) { const f = compile(e, 'row'); return (g) => (g.rows.length ? f(g.rows[0]) : null); }
    // evaluate aggregate sub-expressions per group, then the surrounding expression on those values
    const holes = [];
    const replaced = JSON.parse(JSON.stringify(e));
    const walk = (n, orig) => {
      if (!n || typeof n !== 'object') return n;
      if (Array.isArray(n)) return n.map((x, i) => walk(x, orig[i]));
      if (n.type === 'call' && n.aggregate) { holes.push(compileAggregate(orig)); return { type: 'col', table: '__agg__', name: String(holes.length - 1) }; }
      const out = {};
      for (const k of Object.keys(n)) out[k] = walk(n[k], orig[k]);
      return out;
    };
    const shape = walk(replaced, e);
    const evalShape = buildShapeEvaluator(shape, holes);
    return evalShape;
  }
  function buildShapeEvaluator(shape, holes) {
    // temporarily expose aggregate results as a virtual source column "__agg__.<n>"
    const current = { group: null, values: [] };
    const aggSource = {
      alias: '__agg__', name: '__agg__', direct: true, colMap: new Map(holes.map((_, i) => [String(i), String(i)])),
      table: { columns: holes.map((_, i) => String(i)) },
      getter: (name) => () => current.values[Number(name)],
    };
    sources.push(aggSource);
    let f;
    try { f = compile(shape, 'row'); } finally { sources.pop(); }
    return (g) => {
      current.group = g;
      current.values = holes.map((h) => h(g));
      return f(g.rows.length ? g.rows[0] : 0);
    };
  }

  // ---- ORDER BY ----
  if (orders.length) {
    const idx = outRows.map((_, i) => i);
    idx.sort((a, b) => {
      for (let k = 0; k < orders.length; k++) {
        const va = sortKeys[a][k], vb = sortKeys[b][k];
        const na = isNull(va) || va === '', nb = isNull(vb) || vb === '';
        if (na || nb) {
          if (na && nb) continue;
          const nullsFirst = orders[k].nullsFirst ?? !orders[k].desc; // NULLs sort low, like SQLite
          return (na ? -1 : 1) * (nullsFirst ? 1 : -1);
        }
        const c = compare(va, vb);
        if (c) return orders[k].desc ? -c : c;
      }
      return a - b;
    });
    outRows = idx.map((i) => outRows[i]);
  }

  // ---- DISTINCT / OFFSET / LIMIT ----
  if (q.distinct) {
    const seen = new Set();
    outRows = outRows.filter((r) => { const k = JSON.stringify(r); if (seen.has(k)) return false; seen.add(k); return true; });
  }
  if (q.offset) outRows = outRows.slice(q.offset);
  if (q.limit !== null) outRows = outRows.slice(0, q.limit);
  const cap = options.maxRows ?? Infinity;
  const truncated = outRows.length > cap;
  if (truncated) outRows = outRows.slice(0, cap);

  // unique output column names
  const columns = [];
  for (const it of items) { let name = it.alias; let n = 2; while (columns.includes(name)) name = `${it.alias}_${n++}`; columns.push(name); }
  const rows = outRows.map((vals) => Object.fromEntries(columns.map((c, i) => [c, vals[i] === undefined ? null : vals[i]])));
  return new DataHandle({ kind: 'rows', columns, rows, meta: { sql: String(sql).trim(), rowsScanned, rowsReturned: rows.length, truncated, elapsedMs: Date.now() - started } });
}
