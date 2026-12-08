import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { runInNewContext } from 'node:vm';
import test from 'node:test';

// Execute the actual production functions, without loading the Worker or making requests.
const source = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
function section(start, end) {
  const a = source.indexOf(start), b = source.indexOf(end, a + start.length);
  assert.ok(a >= 0 && b > a, `Missing source boundary: ${start}`);
  return source.slice(a, b);
}
const code = section('function safeOrderAttribution(', 'function plainOrderLineMetaText(')
  + section('function plainOrderLineMetaText(', 'function safeOrderLineOptionValue(');
const classify = runInNewContext(stripTypeScriptTypes(code) + '\nsafeOrderAttribution', { URL });
const option = (value, extra = {}) => ({ key: 'Type of Indoor Blinds', value, ...extra });
const item = (value, extra = {}) => ({ product_id: 128, meta_data: [option(value)], ...extra });
const entry = 'https://online.blindmotion.com.au/premium-roller-blinds/?gclid=TEST&gbraid=BRAID&gad_campaignid=123';
const meta = [
  { key: '_wc_order_attribution_session_entry', value: entry },
  { key: '_wc_order_attribution_utm_source', value: 'original-source' },
  { key: '_wc_order_attribution_session_count', value: '2' },
];
function check(lines, intent, types, unknown = false, basis = 'ordered_sample_selections') {
  const order = { meta_data: meta, line_items: lines };
  const original = JSON.stringify(order);
  const actual = JSON.parse(JSON.stringify(classify(order)));
  assert.equal(actual.sample_intent, intent);
  assert.deepEqual(actual.sample_types, types);
  assert.equal(actual.sample_selection_unknown, unknown);
  assert.equal(actual.sample_intent_basis, basis);
  assert.equal(actual.gclid, 'TEST');
  assert.equal(actual.gbraid, 'BRAID');
  assert.equal(actual.gad_campaignid, '123');
  assert.equal(actual.landing_path, '/premium-roller-blinds/');
  assert.equal(actual.landing_product, 'Roller Blinds');
  assert.equal(actual.session_entry, entry);
  assert.equal(actual.utm_source, 'original-source');
  assert.equal(actual.session_count, '2');
  assert.equal(JSON.stringify(order), original, 'Input order must remain unchanged');
}
const cases = [
  ['array TB and roller', [item(['TotalBlock', 'Premium Roller Blinds'])], 'Mixed', ['Roller', 'TotalBlock']],
  ['array roller and ZipGrip', [item(['Everyday Roller Blinds', 'Zip Guided (Track)'])], 'Mixed', ['Roller', 'ZipGrip']],
  ['comma-delimited selection', [item('TotalBlock, Premium Roller Blinds')], 'Mixed', ['Roller', 'TotalBlock']],
  ['unknown mixed with known', [item(['TotalBlock', 'mystery'])], 'Unknown', ['TotalBlock'], true],
  ['empty array', [item([])], 'Unknown', [], true],
  ['object', [item({ name: 'TotalBlock' })], 'Unknown', [], true],
  ['empty token', [item('TotalBlock,')], 'Unknown', ['TotalBlock'], true],
  ['HTML and whitespace', [item(' <b>Premium Roller Blinds</b> ')], 'Roller', ['Roller']],
  ['substring is not an alias', [item('totalblock quotation please')], 'Unknown', [], true],
  ['prototype is not an alias', [item('constructor')], 'Unknown', [], true],
  ['legacy indoor label', [item(null, { meta_data: [option('TotalBlock', { key: 'Type of Roller Blinds' })] })], 'TotalBlock', ['TotalBlock']],
  ['outdoor labels', [item(null, { meta_data: [option(['Wire Guide', 'Straight Drop'], { key: 'Type of Outdoor Blinds' })] })], 'Outdoor', ['Outdoor']],
  ['display key/value for slug', [item(null, { meta_data: [option('slug', { key: 'field123', display_key: 'Type of Indoor Blinds', display_value: 'TotalBlock' })] })], 'TotalBlock', ['TotalBlock']],
  ['array retains all members despite display string', [item(null, { meta_data: [option(['TotalBlock', 'mystery'], { display_value: 'TotalBlock' })] })], 'Unknown', ['TotalBlock'], true],
  ['hidden metadata ignored', [item(null, { meta_data: [option('TotalBlock', { key: '_hidden', display_key: 'Type of Indoor Blinds' })] })], 'Roller', [], false, 'landing_page_inference'],
  ['non-sample excluded', [item('TotalBlock', { product_id: 9413 })], 'Roller', [], false, 'landing_page_inference'],
  ['missing lines fallback', undefined, 'Roller', [], false, 'landing_page_inference'],
  ['multiple lines and repeats', [item(['TotalBlock', 'TotalBlock']), item('Premium Roller Blinds')], 'Mixed', ['Roller', 'TotalBlock']],
  ['100 values accepted', [item(Array(100).fill('TotalBlock'))], 'TotalBlock', ['TotalBlock']],
  ['101 values cannot silently truncate', [item([...Array(100).fill('TotalBlock'), 'mystery'])], 'Unknown', ['TotalBlock'], true],
  ['oversize string', [item('TotalBlock' + ' '.repeat(501))], 'Unknown', [], true],
  ['metadata over bound cannot fallback', [item(null, { meta_data: [...Array(100).fill({ key: 'irrelevant', value: 'x' }), option('TotalBlock')] })], 'Unknown', [], true],
];
for (const [name, lines, intent, types, unknown, basis] of cases) {
  test(name, () => check(lines, intent, types, unknown, basis));
}
