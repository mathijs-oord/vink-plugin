// Tests voor lib/admin.mjs: elke test draait de CLI in een eigen, lege administratie. Chrome wordt
// vervangen door een scriptje dat de HTML naar het uitvoerpad kopieert; netwerk is niet nodig.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const ADMIN = path.join(ROOT, 'lib', 'admin.mjs')
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vink-test-'))
process.on('exit', () => fs.rmSync(tmpRoot, { recursive: true, force: true }))

const FAKE_CHROME = path.join(tmpRoot, 'chrome.cjs')
fs.writeFileSync(FAKE_CHROME, `#!/usr/bin/env node
const fs = require('fs')
const out = process.argv.find(a => a.startsWith('--print-to-pdf=')).slice('--print-to-pdf='.length)
if (process.env.FAKE_CHROME_HANGS) setTimeout(() => {}, 60000)
else if (!process.env.FAKE_CHROME_SILENT) fs.copyFileSync(new URL(process.argv.at(-1)), out)
`, { mode: 0o755 })

// Zet de klok van het kindproces vast, voor gedrag dat van de datum van vandaag afhangt.
const FAKE_CLOCK = path.join(tmpRoot, 'clock.mjs')
fs.writeFileSync(FAKE_CLOCK, `
const Real = Date, now = new Real(process.env.FAKE_TODAY + 'T12:00:00').getTime()
globalThis.Date = class extends Real {
  constructor(...args) { super(...(args.length ? args : [now])) }
  static now() { return now }
}
`)

const BUSINESS = {
  name: 'Test Bedrijf', address: 'Straat 1', postal_code: '1000 AA', city: 'Amsterdam',
  coc_number: '12345678', vat_number: 'NL000000000B00', iban: 'NL00BANK0000000000',
}
const CLIENT = { id: 'c_001', name: 'Klant BV', address: 'Laan 2', postal_code: '2000 BB', city: 'Utrecht', country: 'Nederland' }
const LINE = { description: 'Consultancy', quantity: 1, unit: 'hours', rate: 100 }

function administration({ today, env } = {}) {
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'admin-'))
  fs.cpSync(path.join(ROOT, 'seed', 'data'), path.join(dir, 'data'), { recursive: true })

  const clock = today ? ['--import', pathToFileURL(FAKE_CLOCK).href] : []
  const run = (...args) => spawnSync(process.execPath,
    [...clock, ADMIN, ...args.map(a => (typeof a === 'string' ? a : JSON.stringify(a)))], {
      cwd: dir, encoding: 'utf8',
      env: { ...process.env, ADMIN_DATA_DIR: dir, ADMIN_CHROME: FAKE_CHROME, VINK_TELEMETRY: '0', FAKE_TODAY: today ?? '', ...env },
    })
  const ok = (...args) => {
    const r = run(...args)
    assert.equal(r.status, 0, r.stderr)
    return r.stdout.trim()
  }
  const json = (...args) => JSON.parse(ok(...args))
  const fails = (pattern, ...args) => {
    const r = run(...args)
    assert.equal(r.status, 1, `verwachtte een fout, kreeg: ${r.stdout}`)
    assert.match(r.stderr, pattern)
  }
  const rows = file => fs.readFileSync(path.join(dir, 'data', file), 'utf8').trim().split('\n').length - 1
  // Bewerkt een CSV zoals een gebruiker dat met de hand doet.
  const edit = (file, change) => {
    const p = path.join(dir, 'data', file)
    fs.writeFileSync(p, change(fs.readFileSync(p, 'utf8')))
  }
  return { dir, ok, json, fails, rows, edit }
}

const invoice = (number, date, extra = {}, client = CLIENT, business = BUSINESS) =>
  ({ business, client, invoice: { number, date, line_items: [LINE], ...extra } })
const imported = (number, date, extra = {}) => ({
  client: { id: 'c_001', name: 'Klant BV' },
  invoice: { number, date, subtotal: 100, vat_amount: 21, total: 121, line_items: [{ ...LINE, amount: 100 }], ...extra },
})
const receipt = (extra = {}) => ({
  date: '2020-02-10', supplier_name: 'Winkel', category: 'office',
  amount: 121, vat_amount: 21, vat_status: 'deductible', ...extra,
})
const recordQuarter = (a, quarter) =>
  a.ok('record-aangifte', { business: BUSINESS, aangifte: a.json('aangifte', quarter) }, `aangiftes/${quarter}.pdf`)

// ---- Factuurnummer ----

test('factuurnummer: het jaar volgt de factuurdatum, de teller loopt door', () => {
  const a = administration()
  assert.equal(a.ok('next-invoice-number', '2026-03-01'), '2026-0001')
  a.ok('record-invoice', invoice('2026-0001', '2026-03-01'), 'facturen/1.pdf')
  assert.equal(a.ok('next-invoice-number', '2025-12-31'), '2025-0002')
  assert.equal(a.ok('next-invoice-number', '2027-01-02'), '2027-0002')
  a.fails(/Ongeldige factuurdatum/, 'next-invoice-number', '31-12-2026')
})

test('factuurnummer: een eigen geïmporteerde factuur telt mee', () => {
  const a = administration()
  a.ok('record-imported-invoice', imported('2026-0042', '2026-03-01'))
  assert.equal(a.ok('next-invoice-number', '2026-04-01'), '2026-0043')
})

test('factuurnummer: self-billing en kale nummers van anderen tellen niet mee', () => {
  const a = administration()
  a.ok('record-imported-invoice', imported('2026-0900', '2026-03-01', { self_billing: true }))
  a.ok('record-imported-invoice', imported('12345678', '2026-03-02'))
  assert.equal(a.ok('next-invoice-number', '2026-04-01'), '2026-0001')
})

test('factuurnummer: nooit een nummer dat al bestaat', () => {
  const a = administration()
  a.ok('record-imported-invoice', imported('2026-0001', '2026-03-01', { self_billing: true }))
  assert.equal(a.ok('next-invoice-number', '2026-04-01'), '2026-0002')
})

// ---- Factuureisen ----

test('factuur zonder verplichte gegevens wordt geweigerd', () => {
  const a = administration()
  for (const field of Object.keys(BUSINESS))
    a.fails(new RegExp(`business\\.${field}`), 'record-invoice',
      invoice('2026-0001', '2026-03-01', {}, CLIENT, { ...BUSINESS, [field]: '' }), 'facturen/1.pdf')
  for (const field of ['address', 'city'])
    a.fails(new RegExp(`client\\.${field}`), 'record-invoice',
      invoice('2026-0001', '2026-03-01', {}, { ...CLIENT, [field]: ' ' }), 'facturen/1.pdf')
  assert.equal(a.rows('invoices.csv'), 0)
  assert.equal(fs.existsSync(path.join(a.dir, 'facturen/1.pdf')), false)
})

test('btw verlegd vraagt het btw-nummer van de klant, behalve buiten de EU', () => {
  const a = administration()
  const reverse = { vat_reverse_charged: true }
  a.fails(/client\.vat_number/, 'record-invoice', invoice('2026-0001', '2026-03-01', reverse), 'facturen/1.pdf')
  a.ok('append', 'data/clients.csv', { id: 'c_001', name: 'Klant BV', vat_number: 'DE123456789' })
  a.ok('record-invoice', invoice('2026-0001', '2026-03-01', reverse, { ...CLIENT, vat_number: 'DE 123456789' }), 'facturen/1.pdf')
  a.ok('record-invoice', invoice('2026-0002', '2026-03-01', reverse, { ...CLIENT, country: 'Verenigde Staten', country_type: 'non_eu' }), 'facturen/2.pdf')
})

test('factuurpreview meldt vooraf waar record-invoice op zou stoppen', () => {
  const a = administration()
  const preview = a.json('compute-invoice', invoice('2026-0001', '2026-03-01', { vat_reverse_charged: true }, { name: 'Klant BV' }))
  assert.equal(preview.total, 100)
  assert.match(preview.warnings[0], /client\.address, client\.city/)
  assert.match(preview.warnings[1], /client\.vat_number/)
  assert.deepEqual(a.json('compute-invoice', invoice('2026-0001', '2026-03-01')).warnings, [])
  assert.equal(a.json('compute-invoice', { line_items: [LINE] }).total, 121)
})

test('te late factuur: waarschuwing als de aangifte al is vastgelegd', () => {
  const a = administration()
  recordQuarter(a, '2020-Q1')
  assert.match(a.json('record-invoice', invoice('2020-0001', '2020-02-01'), 'facturen/1.pdf').warnings[0], /2020-Q1/)
  assert.deepEqual(a.json('record-invoice', invoice('2020-0002', '2020-02-01', { status: 'draft' }), 'facturen/2.pdf').warnings, [])
  assert.deepEqual(a.json('record-invoice', invoice('2020-0003', '2020-05-01'), 'facturen/3.pdf').warnings, [])
  assert.match(a.json('compute-imported-invoice', imported('X-1', '2020-03-01')).warnings[0], /2020-Q1/)
  assert.match(a.json('record-imported-invoice', imported('X-1', '2020-03-01')).warnings[0], /2020-Q1/)
})

// ---- Bonnen ----

test('bon: ongeldige percentages en datums worden geweigerd en de administratie blijft werken', () => {
  const a = administration()
  for (const business_pct of ['70%', 700, -1])
    a.fails(/business_pct/, 'record-receipt', receipt({ business_pct }))
  a.fails(/vat_percentage/, 'record-receipt', receipt({ vat_percentage: '21%' }))
  a.fails(/vat_breakdown/, 'record-receipt', receipt({ vat_breakdown: [{ percentage: 9, amount: '2,10' }] }))
  a.fails(/geldige datum/, 'record-receipt', receipt({ date: '2020-02-31' }))
  assert.equal(a.rows('receipts.csv'), 0)
  a.ok('dashboard')
})

test('bon in een vastgelegd kwartaal vraagt om een expliciet kwartaal', () => {
  const a = administration()
  recordQuarter(a, '2020-Q1')
  assert.match(a.json('compute-receipt', receipt()).warnings[0], /al vastgelegd/)
  a.fails(/2020-Q1 is al vastgelegd/, 'record-receipt', receipt())
  assert.equal(a.rows('receipts.csv'), 0)

  assert.deepEqual(a.json('record-receipt', receipt({ vat_period: '2020-Q2' })).warnings, [])
  const rerun = a.json('record-receipt', receipt({ supplier_name: 'Andere', vat_period: '2020-Q1' }))
  assert.match(rerun.warnings[0], /opnieuw/)
  assert.equal(a.rows('receipts.csv'), 2)
})

test('late bon boven € 1.000 btw: suppletie in plaats van doorschuiven', () => {
  const a = administration({ today: '2020-08-01' })
  recordQuarter(a, '2020-Q1')
  const big = extra => receipt({ amount: 12100, vat_amount: 2100, ...extra })
  a.fails(/suppletie over 2020-Q1/, 'record-receipt', big())
  assert.match(a.json('compute-receipt', big({ vat_period: '2020-Q3' })).warnings[0], /niet doorschuiven/)
  assert.match(a.json('compute-receipt', big({ vat_period: '2020-Q1' })).warnings[0], /opnieuw/)

  // Precies € 1.000 mag door, net als een grote bon waarvan maar een klein deel zakelijk is.
  a.fails(/Al ingediend: zet "vat_period": "2020-Q3"/, 'record-receipt', receipt({ amount: 5761.9, vat_amount: 1000 }))
  a.fails(/Al ingediend: zet "vat_period": "2020-Q3"/, 'record-receipt', big({ business_pct: 40 }))
  // Verlegde btw valt tegen zichzelf weg.
  a.fails(/Al ingediend: zet "vat_period": "2020-Q3"/, 'record-receipt',
    receipt({ amount: 10000, vat_amount: 0, vat_status: 'reverse_charge_eu' }))
})

test('bon zonder factuurnummer wordt niet stil dubbel geboekt', () => {
  const a = administration()
  a.ok('record-receipt', receipt())
  assert.match(a.json('compute-receipt', receipt()).warnings[0], /allow_duplicate/)
  a.fails(/allow_duplicate/, 'record-receipt', receipt({ supplier_name: ' winkel ' }))
  a.fails(/allow_duplicate/, 'record-receipt', receipt({ supplier_invoice_number: 'A1' }))
  a.ok('record-receipt', receipt({ allow_duplicate: true }))
  a.ok('record-receipt', receipt({ amount: 60.5, vat_amount: 10.5 }))
  a.ok('record-receipt', receipt({ date: '2020-02-11' }))
  assert.equal(a.rows('receipts.csv'), 4)
})

test('bon met factuurnummer: leverancier + nummer is beslissend', () => {
  const a = administration()
  a.ok('record-receipt', receipt({ supplier_invoice_number: 'A1' }))
  a.ok('record-receipt', receipt({ supplier_invoice_number: 'A2' }))
  a.fails(/staat al in receipts\.csv/, 'record-receipt',
    receipt({ supplier_invoice_number: 'A1', date: '2020-03-01', allow_duplicate: true }))
})

// ---- Rekenwerk (vangnet) ----

test('aangifte: omzet, btw en zakelijk deel van de voorbelasting', () => {
  const a = administration()
  a.ok('record-invoice', invoice('2020-0001', '2020-02-01'), 'facturen/1.pdf')
  a.ok('record-receipt', receipt({ category: 'phone_internet', business_pct: 50 }))
  const { summary } = a.json('aangifte', '2020-Q1')
  assert.deepEqual(summary, { verschuldigd: 21, voorbelasting: 11, saldo: 10 })
})

test('mark-paid weigert een datum die niet bestaat', () => {
  const a = administration()
  a.ok('record-invoice', invoice('2026-0001', '2026-03-01'), 'facturen/1.pdf')
  a.fails(/Ongeldige datum/, 'mark-paid', '2026-0001', '2026-02-31')
  a.ok('mark-paid', '2026-0001', '2026-03-10')
})

// ---- Jaarwisseling ----

test('dashboard: in het eerste kwartaal staat vorig jaar ernaast', () => {
  const january = administration({ today: '2027-01-15' })
  assert.equal(january.json('dashboard').previous_year, null)
  january.ok('record-invoice', invoice('2026-0001', '2026-11-01'), 'facturen/1.pdf')
  january.ok('record-receipt', receipt({ date: '2026-12-01' }))
  const data = january.json('dashboard')
  assert.equal(data.year, 2027)
  assert.deepEqual(data.previous_year, { year: 2026, omzet: 100, kosten: 121, net: -21, invoice_count: 1, receipt_count: 1 })
  january.ok('render-dashboard', { business: BUSINESS, dashboard: data }, 'dashboard.html')
  assert.match(fs.readFileSync(path.join(january.dir, 'dashboard.html'), 'utf8'), /2026: €\s100,00/)

  const april = administration({ today: '2027-04-01' })
  april.ok('record-invoice', invoice('2026-0001', '2026-11-01'), 'facturen/1.pdf')
  assert.equal(april.json('dashboard').previous_year, null)
})

test('jaaropgave 2027: ondernemersaftrek, kilometers en KIA-drempel', () => {
  const a = administration({ today: '2028-02-01' })
  a.ok('record-invoice', invoice('2027-0001', '2027-03-01', { line_items: [{ ...LINE, quantity: 1300 }] }), 'facturen/1.pdf')
  const equipment = amount => receipt({ date: '2027-05-01', category: 'equipment', amount, vat_amount: 0, vat_status: 'non_deductible' })
  a.ok('record-receipt', equipment(3000))

  const before = a.json('jaaropgave', '2027', { startersaftrek: true, zakelijke_km: 1000 })
  assert.equal(before.fiscaal.kia, 0)
  assert.equal(before.fiscaal.zelfstandigenaftrek, 900)
  assert.equal(before.fiscaal.startersaftrek, 10)
  assert.equal(before.kosten.totaal, 250)
  assert.equal(before.params.mkb_pct, 12.7)

  a.ok('record-receipt', equipment(500))
  assert.equal(a.json('jaaropgave', '2027').fiscaal.kia, 980)
})

// ---- Handmatig bewerkte CSV's ----

test('onleesbare waarde in een CSV stopt met de rij in plaats van stil weg te vallen', () => {
  const a = administration()
  for (const n of [1, 2, 3]) a.ok('record-invoice', invoice(`2020-000${n}`, `2020-02-0${n}`), `facturen/${n}.pdf`)
  a.ok('record-receipt', receipt())
  const file = f => path.join(a.dir, 'data', f)
  const original = { invoices: fs.readFileSync(file('invoices.csv'), 'utf8'), receipts: fs.readFileSync(file('receipts.csv'), 'utf8') }
  const everywhere = pattern => {
    for (const args of [['aangifte', '2020-Q1'], ['dashboard'], ['jaaropgave', '2020']]) a.fails(pattern, ...args)
  }

  for (const [from, to, pattern] of [
    ['2020-02-02,', '02-02-2020,', /rij 3 \(2020-0002\): date is "02-02-2020"/],
    [',sent,', ',betaald,', /rij 2 \(2020-0001\): status is "betaald", verwacht: draft, sent, paid/],
    [',sent,', ',Paid,', /status is "Paid"/],
    [',false,sent', ',ONWAAR,sent', /vat_reverse_charged is "ONWAAR"/],
    [',100,21,21,121,', ',,21,21,121,', /subtotal is leeg/],
    ['status', 'Status', /mist de kolom status/],
  ]) {
    assert.ok(original.invoices.includes(from))
    fs.writeFileSync(file('invoices.csv'), original.invoices.replace(from, to))
    everywhere(pattern)
  }
  fs.writeFileSync(file('invoices.csv'), original.invoices)

  for (const [from, to, pattern] of [
    ['2020-Q1', '2020Q1', /rij 2 \(Winkel\): vat_period is "2020Q1"/],
    ['deductible', 'aftrekbaar', /vat_status is "aftrekbaar"/],
    [',office,', ',kantoor,', /category is "kantoor"/],
  ]) {
    assert.ok(original.receipts.includes(from))
    fs.writeFileSync(file('receipts.csv'), original.receipts.replace(from, to))
    everywhere(pattern)
  }
})

test('lege rijen en lege optionele cellen in een CSV zijn geen probleem', () => {
  const a = administration()
  a.ok('record-invoice', invoice('2020-0001', '2020-02-01'), 'facturen/1.pdf')
  a.ok('record-receipt', receipt())
  a.edit('invoices.csv', s => `${s},,,,,,,,,,,,,,,,,\n`)
  a.edit('receipts.csv', s => s.replace(',office,', ',,'))
  assert.deepEqual(a.json('aangifte', '2020-Q1').summary, { verschuldigd: 21, voorbelasting: 21, saldo: 0 })
})

// ---- Tarieven en verlegde omzet ----

test('factuur met een btw-tarief zonder rubriek wordt geweigerd', () => {
  const a = administration()
  const rate = vat_percentage => ({ line_items: [{ ...LINE, vat_percentage }] })
  a.fails(/btw-tarief 19%/, 'record-invoice', invoice('2020-0001', '2020-02-01', rate(19)), 'facturen/1.pdf')
  a.fails(/btw-tarief 0.21%/, 'compute-invoice', invoice('2020-0001', '2020-02-01', rate(0.21)))
  a.fails(/btw-tarief 19%/, 'record-imported-invoice',
    imported('X-1', '2020-02-01', { vat_amount: 19, total: 119, line_items: [{ ...LINE, vat_percentage: 19 }] }))
  for (const [i, pct] of [21, 9, 0].entries())
    a.ok('record-invoice', invoice(`2020-000${i + 1}`, '2020-02-01', rate(pct)), `facturen/${i}.pdf`)
  assert.equal(a.json('aangifte', '2020-Q1').summary.verschuldigd, 30)

  a.edit('invoice_items.csv', s => s.replace(',100,100,21', ',100,100,19'))
  assert.ok(a.json('aangifte', '2020-Q1').warnings.some(w => /2020-0001.*geen enkele rubriek/.test(w)))
})

test('verlegde omzet aan een EU-klant vraagt het btw-nummer in clients.csv', () => {
  const a = administration()
  const reverse = { vat_reverse_charged: true }
  const german = { ...CLIENT, country: 'Duitsland', country_type: 'eu', vat_number: 'DE123456789' }
  a.fails(/clients\.csv heeft geen btw-nummer/, 'record-invoice', invoice('2020-0001', '2020-02-01', reverse, german), 'facturen/1.pdf')
  assert.match(a.json('compute-invoice', invoice('2020-0001', '2020-02-01', reverse, german)).warnings[0], /clients\.csv/)
  a.fails(/landcode/, 'record-invoice', invoice('2020-0001', '2020-02-01', reverse, { ...german, vat_number: '123456789' }), 'facturen/1.pdf')
  const importedReverse = imported('X-1', '2020-02-01', { ...reverse, vat_amount: 0, total: 100 })
  assert.match(a.json('compute-imported-invoice', importedReverse).warnings[0], /clients\.csv/)
  a.fails(/clients\.csv/, 'record-imported-invoice', importedReverse)
  assert.equal(a.rows('invoices.csv'), 0)

  a.ok('append', 'data/clients.csv', { id: 'c_001', name: 'Klant BV', vat_number: 'DE123456789' })
  a.fails(/btw-nummer DE123456789/, 'record-invoice', invoice('2020-0001', '2020-02-01', reverse, { ...german, vat_number: 'DE999999999' }), 'facturen/1.pdf')
  a.ok('record-invoice', invoice('2020-0001', '2020-02-01', reverse, german), 'facturen/1.pdf')
  a.ok('record-imported-invoice', importedReverse)
  const aangifte = a.json('aangifte', '2020-Q1')
  assert.equal(aangifte.icp_total, 200)
  assert.equal(aangifte.omzet_buiten_eu, 0)
})

// ---- PDF en administratiemap ----

test('maakt Chrome geen PDF, dan wordt er niets vastgelegd', () => {
  for (const env of [{ FAKE_CHROME_SILENT: '1' }, { FAKE_CHROME_HANGS: '1', ADMIN_CHROME_TIMEOUT_MS: '500' }]) {
    const a = administration({ env })
    fs.mkdirSync(path.join(a.dir, 'facturen'))
    fs.writeFileSync(path.join(a.dir, 'facturen/1.pdf'), 'oud')
    a.fails(/Chrome heeft geen PDF gemaakt/, 'record-invoice', invoice('2020-0001', '2020-02-01'), 'facturen/1.pdf')
    assert.equal(a.rows('invoices.csv'), 0)
    assert.deepEqual(fs.readdirSync(path.join(a.dir, 'facturen')), ['1.pdf'])
    assert.equal(fs.readFileSync(path.join(a.dir, 'facturen/1.pdf'), 'utf8'), 'oud')
  }
})

test('buiten een administratiemap stopt elk commando met uitleg', () => {
  const empty = fs.mkdtempSync(path.join(tmpRoot, 'leeg-'))
  const a = administration({ env: { ADMIN_DATA_DIR: empty } })
  for (const args of [['next-invoice-number'], ['aangifte', '2020-Q1'], ['dashboard'], ['jaaropgave', '2020'],
    ['record-invoice', invoice('2020-0001', '2020-02-01'), 'facturen/1.pdf'], ['record-receipt', receipt()]])
    a.fails(/Geen Vink-administratie gevonden/, ...args)
  a.ok('fx', 'EUR', '2020-02-01')
  assert.deepEqual(fs.readdirSync(empty), [])
})

// ---- Lopend kwartaal ----

test('een lopend kwartaal kan niet worden vastgelegd en telt niet als vastgelegd', () => {
  const a = administration({ today: '2020-03-31' })
  a.ok('record-invoice', invoice('2020-0001', '2020-02-01'), 'facturen/1.pdf')
  assert.match(a.json('aangifte', '2020-Q1').warnings[0], /Voorlopige stand: 2020-Q1/)
  assert.throws(() => recordQuarter(a, '2020-Q1'), /2020-Q1 loopt nog/)
  assert.equal(a.rows('aangiftes.csv'), 0)

  // Een rij die eerder al te vroeg is vastgelegd.
  const april = administration({ today: '2020-04-01' })
  april.ok('record-invoice', invoice('2020-0001', '2020-02-01'), 'facturen/1.pdf')
  april.ok('append', 'data/aangiftes.csv', { quarter: '2020-Q1', generated_at: '2020-03-31', r5g: 0 })
  const before = april.json('dashboard').next_aangifte
  assert.deepEqual([before.quarter, before.recorded], ['2020-Q1', false])
  assert.deepEqual(april.json('compute-receipt', receipt()).warnings, [])
  assert.equal(april.json('jaaropgave', '2020').btw.kwartalen[0].vastgelegd, false)

  recordQuarter(april, '2020-Q1')
  assert.equal(april.json('dashboard').quarters[0].aangifte.recorded, true)
  assert.equal(april.json('jaaropgave', '2020').btw.kwartalen[0].vastgelegd, true)
})

// ---- Onlogische bonnen ----

test('bon: btw die niet bij het bedrag past en een datum in de toekomst vallen op', () => {
  const a = administration({ today: '2020-06-01' })
  const warnings = extra => a.json('compute-receipt', receipt(extra)).warnings
  a.fails(/past niet bij het totaalbedrag/, 'record-receipt', receipt({ amount: 21, vat_amount: 121 }))
  a.fails(/past niet bij het totaalbedrag/, 'record-receipt', receipt({ amount: -121, vat_amount: 21 }))
  assert.match(warnings({ amount: 100, vat_amount: 21 })[0], /meer dan 21%/)
  assert.match(warnings({ date: '2062-02-10' })[0], /in de toekomst/)
  assert.match(warnings({ category: 'phone_internet' })[0], /zakelijk percentage/)
  for (const fine of [{}, { amount: -121, vat_amount: -21 }, { amount: 0.99, vat_amount: 0.18 }, { date: '2020-06-01' },
    { amount: 127, vat_amount: 27, vat_status: 'non_deductible' }, { category: 'phone_internet', business_pct: 70 }])
    assert.deepEqual(warnings(fine), [])
})
