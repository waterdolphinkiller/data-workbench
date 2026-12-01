import test from 'node:test';
import assert from 'node:assert/strict';

import { parseCsvToColumnar } from '../packages/csv-engine/index.js';
import { ColumnarTable, DataHandle } from '../packages/engine-core/index.js';
import { runSql, SqlError } from '../packages/sql-engine/index.js';

const ORDERS = parseCsvToColumnar(`order_id,customer_id,region,amount,status,order_date
1,c1,North,120.50,paid,2026-01-03
2,c2,South,80,paid,2026-01-15
3,c1,North,15,refunded,2026-02-01
4,c3,West,300,paid,2026-02-11
5,c2,South,45.5,paid,2026-03-09
6,c4,North,,pending,2026-03-20
7,c9,East,60,paid,2026-03-21
`);
const CUSTOMERS = parseCsvToColumnar(`customer_id,name,tier
c1,Ann Lee,gold
c2,Bob Chan,silver
c3,Cy Diaz,gold
c4,Dee Eng,
`);
// numeric CSV columns arrive as numbers (the columnar engine types them)
const T = { orders: ORDERS, customers: CUSTOMERS };
const q = (sql, opts) => runSql(sql, T, opts).rows;

test('WHERE compares CSV text as numbers, with LIKE, IN, BETWEEN and IS NULL', () => {
  assert.deepEqual(q("SELECT order_id FROM orders WHERE amount > 100 ORDER BY order_id").map((r) => r.order_id), [1, 4]);
  assert.deepEqual(q("SELECT order_id FROM orders WHERE region LIKE 'n%' AND status IN ('paid', 'pending')").map((r) => r.order_id), [1, 6]);
  assert.deepEqual(q("SELECT order_id FROM orders WHERE amount BETWEEN 45.5 AND 80").map((r) => r.order_id), [2, 5, 7]);
  assert.deepEqual(q('SELECT order_id FROM orders WHERE amount IS NULL').map((r) => r.order_id), [6]);
  assert.deepEqual(q("SELECT order_id FROM orders WHERE NOT (status = 'paid' OR status = 'pending')").map((r) => r.order_id), [3]);
});

test('GROUP BY several columns with HAVING, aggregate expressions, ORDER BY alias and LIMIT', () => {
  const rows = q(`
    SELECT region, COUNT(*) AS orders, ROUND(SUM(amount), 2) AS revenue, ROUND(SUM(amount) / COUNT(amount), 2) AS avg_order
    FROM orders WHERE status = 'paid'
    GROUP BY region HAVING SUM(amount) > 50
    ORDER BY revenue DESC LIMIT 2`);
  assert.deepEqual(rows, [
    { region: 'West', orders: 1, revenue: 300, avg_order: 300 },
    { region: 'South', orders: 2, revenue: 125.5, avg_order: 62.75 },
  ]);
});

test('aggregates over the whole table, COUNT(DISTINCT), MEDIAN, MIN/MAX and GROUP_CONCAT', () => {
  const [r] = q("SELECT COUNT(*) AS n, COUNT(amount) AS with_amount, COUNT(DISTINCT customer_id) AS customers, MEDIAN(amount) AS med, MIN(order_date) AS first_day, MAX(amount) AS biggest FROM orders");
  assert.deepEqual(r, { n: 7, with_amount: 6, customers: 5, med: 70, first_day: '2026-01-03', biggest: 300 });
  assert.equal(q("SELECT GROUP_CONCAT(order_id, '|') AS ids FROM orders WHERE region = 'South'")[0].ids, '2|5');
  assert.deepEqual(q("SELECT COUNT(*) AS n, SUM(amount) AS s FROM orders WHERE 1 = 0"), [{ n: 0, s: null }]);
});

test('INNER and LEFT JOIN with table aliases', () => {
  const inner = q(`SELECT o.order_id, c.name FROM orders o JOIN customers c ON o.customer_id = c.customer_id WHERE c.tier = 'gold' ORDER BY o.order_id`);
  assert.deepEqual(inner, [{ order_id: 1, name: 'Ann Lee' }, { order_id: 3, name: 'Ann Lee' }, { order_id: 4, name: 'Cy Diaz' }]);
  const left = q(`SELECT o.order_id, c.name FROM orders AS o LEFT JOIN customers AS c ON c.customer_id = o.customer_id WHERE c.name IS NULL`);
  assert.deepEqual(left, [{ order_id: 7, name: null }]);
  const perTier = q(`SELECT COALESCE(c.tier, 'none') AS tier, SUM(o.amount) AS revenue FROM orders o LEFT JOIN customers c ON o.customer_id = c.customer_id GROUP BY 1 ORDER BY 2 DESC`);
  assert.deepEqual(perTier.map((r) => r.tier), ['gold', 'silver', 'none']);
});

test('CASE, CAST, string and date functions, ||, DISTINCT, ORDER BY ordinal, OFFSET', () => {
  const rows = q(`
    SELECT order_id,
      CASE WHEN amount >= 100 THEN 'large' WHEN amount >= 50 THEN 'medium' ELSE 'small' END AS size,
      UPPER(SUBSTR(region, 1, 1)) || '-' || CAST(amount AS INTEGER) AS code,
      MONTH(order_date) AS m
    FROM orders WHERE amount IS NOT NULL ORDER BY 1 LIMIT 2 OFFSET 1`);
  assert.deepEqual(rows, [{ order_id: 2, size: 'medium', code: 'S-80', m: 1 }, { order_id: 3, size: 'small', code: 'N-15', m: 2 }]);
  assert.deepEqual(q('SELECT DISTINCT region FROM orders ORDER BY region').map((r) => r.region), ['East', 'North', 'South', 'West']);
  assert.deepEqual(q("SELECT 1 + 2 * 3 AS x, 'a' || 'b' AS s"), [{ x: 7, s: 'ab' }]);
});

test('SELECT * and t.* expand columns; output names stay unique', () => {
  const r = q('SELECT * FROM customers LIMIT 1')[0];
  assert.deepEqual(Object.keys(r), ['customer_id', 'name', 'tier']);
  const j = runSql('SELECT o.*, c.* FROM orders o JOIN customers c ON o.customer_id = c.customer_id LIMIT 1', T);
  assert.ok(j.columns.includes('customer_id') && j.columns.includes('customer_id_2'));
});

test('helpful errors', () => {
  assert.throws(() => q('SELECT amout FROM orders'), /Unknown column "amout" — did you mean "amount"\?/);
  assert.throws(() => q('SELECT * FROM ordrs'), /Unknown table "ordrs".*did you mean "orders"/);
  assert.throws(() => q('SELECT region FROM orders WHERE SUM(amount) > 1'), /use HAVING/);
  assert.throws(() => q('SELECT customer_id FROM orders o JOIN customers c ON o.customer_id = c.customer_id'), /ambiguous/);
  assert.throws(() => q("SELECT * FROM orders WHERE region = 'x"), SqlError);
  assert.throws(() => q('SELECT FOO(amount) FROM orders'), /Unknown function FOO/);
});

test('legacy aggregate names for saved workflows', () => {
  const r = runSql('SELECT region, COUNT(*), SUM(amount) FROM data GROUP BY region ORDER BY region LIMIT 1', { data: ORDERS }, { legacyAggregateNames: true }).rows[0];
  assert.deepEqual(Object.keys(r), ['region', 'count_rows', 'sum_amount']);
});

test('accepts plain row arrays and {columns, rows} as tables', () => {
  const people = new DataHandle({ kind: 'rows', columns: ['n', 'age'], rows: [{ n: 'a', age: 30 }, { n: 'b', age: 41 }] });
  assert.deepEqual(runSql('SELECT n FROM people WHERE age > 35', { people }).rows, [{ n: 'b' }]);
});

test('200,000-row group-by aggregate stays fast', () => {
  const n = 200_000;
  const regions = ['North', 'South', 'East', 'West'];
  const cols = [Array.from({ length: n }, (_, i) => regions[i % 4]), Array.from({ length: n }, (_, i) => String((i % 1000) / 10))];
  const big = ColumnarTable.fromColumnArrays(['region', 'amount'], cols, n);
  const t0 = Date.now();
  const out = runSql('SELECT region, COUNT(*) AS n, ROUND(SUM(amount), 1) AS total FROM sales WHERE amount > 10 GROUP BY region ORDER BY region', { sales: new DataHandle({ kind: 'columnar', columnar: big }) });
  const ms = Date.now() - t0;
  assert.equal(out.rows.length, 4);
  assert.equal(out.rows.reduce((a, r) => a + r.n, 0), 179_800);
  assert.ok(ms < 4000, `took ${ms} ms`);
});

test('dw sql: JOIN across --table files, table output and --output json', async () => {
  const { execFileSync } = await import('node:child_process');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const cli = fileURLToPath(new URL('../apps/cli/bin/dw.js', import.meta.url));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-sql-'));
  fs.writeFileSync(path.join(dir, 'orders.csv'), 'order_id,customer_id,amount\n1,c1,120\n2,c2,80\n3,c1,15\n');
  fs.writeFileSync(path.join(dir, 'customers.csv'), 'customer_id,name\nc1,Ann\nc2,Bob\n');
  const table = execFileSync(process.execPath, [cli, 'sql', 'SELECT c.name, SUM(o.amount) AS total FROM orders o JOIN customers c ON o.customer_id = c.customer_id GROUP BY c.name ORDER BY total DESC', '--input', path.join(dir, 'orders.csv'), '--table', `customers=${path.join(dir, 'customers.csv')}`], { encoding: 'utf8' });
  assert.match(table, /\| name \| total \|/);
  assert.match(table, /\| Ann  \| 135   \|/);
  const out = path.join(dir, 'big.json');
  execFileSync(process.execPath, [cli, 'sql', 'SELECT order_id FROM data WHERE amount >= 80', '--input', path.join(dir, 'orders.csv'), '--output', out], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(fs.readFileSync(out, 'utf8')), [{ order_id: 1 }, { order_id: 2 }]);
});

test('MCP query_sql answers questions about sandboxed files', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { handleToolCall } = await import('../apps/mcp-server/src/server.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-mcp-sql-'));
  fs.writeFileSync(path.join(dir, 'orders.csv'), 'customer_id,amount\nc1,120\nc2,80\nc1,15\n');
  const res = await handleToolCall('query_sql', { sql: 'SELECT customer_id, SUM(amount) AS total FROM orders GROUP BY 1 ORDER BY total DESC', tables: { orders: 'orders.csv' } }, dir);
  assert.deepEqual(res.rows, [{ customer_id: 'c1', total: 135 }, { customer_id: 'c2', total: 80 }]);
  await assert.rejects(() => handleToolCall('query_sql', { sql: 'SELECT 1', tables: { x: '../outside.csv' } }, dir), /outside authorized sandbox/);
});
