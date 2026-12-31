#!/usr/bin/env node
// =============================================================================
// admin.mjs — deterministische kern voor de vink-plugin.
//
// Principe (overgenomen uit Vink): "AI bepaalt WAT, deterministische code bepaalt HOE."
// Alle harde correctheid (factuurnummer, BTW-rekenwerk, koersconversie, PDF-render,
// CSV-I/O) zit HIER, zodat de skills (markdown) alleen hoeven te orkestreren.
//
// Subcommando's:
//   next-invoice-number [YYYY-MM-DD]    -> volgend YYYY-NNNN; jaar uit de factuurdatum (default vandaag)
//   fx <CUR> <YYYY-MM-DD>               -> ECB-dagkoers (frankfurter.dev); print {rate, rate_date}
//   compute-invoice <invoice.json>      -> herberekent regels/subtotaal/BTW/totaal; print JSON (preview)
//   render-invoice <invoice.json> <out.pdf>   -> factuur-PDF via headless Chrome
//   record-invoice <invoice.json> <out.pdf>   -> compute + due_date + PDF + invoices.csv + invoice_items.csv
//   compute-imported-invoice <factuur.json>   -> zelffactuur narekenen tegen het document; print de CSV-rijen (preview)
//   record-imported-invoice <factuur.json>    -> narekenen + duplicaat-guard + invoices.csv + invoice_items.csv (geen PDF)
//   dashboard                           -> stand van zaken (openstaand/omzet/kosten/deadline); print JSON
//   render-dashboard <dashboard.json> <out.html>  -> HTML-dashboard (scherm, geen PDF)
//   aangifte <YYYY-QN>                  -> berekent alle rubrieken uit CSV's; print JSON
//   render-aangifte <aangifte.json> <out.pdf> -> aangifte-PDF via headless Chrome
//   record-aangifte <aangifte.json> <out.pdf> -> PDF + aangiftes.csv-rij uit de berekende JSON
//   jaaropgave <YYYY> [opties.json]     -> jaaroverzicht voor de IB-aangifte (W&V → belastbare winst); print JSON
//   render-jaaropgave <jaaropgave.json> <out.pdf> -> jaaropgave-PDF via headless Chrome
//   record-jaaropgave <jaaropgave.json> <out.pdf> -> PDF + jaaropgaven.csv-rij uit de berekende JSON
//   compute-receipt <bon.json>          -> bon omrekenen (koers, btw-kwartaal); print de CSV-rij (preview)
//   record-receipt <bon.json>           -> compute + duplicaat-guard + receipts.csv-rij
//   append <csvfile> <row.json>         -> veilige CSV-append (quoting + header-aanmaak; onbekende kolom = fout)
//   mark-paid <number> [YYYY-MM-DD]     -> zet factuur op status=paid + paid_at (default vandaag)
//
// Geldhelpers (round2/formatCurrency/formatDate) zijn ports van vink-app/src/lib/formatting.ts.
// VAT-routing is een port van calculateBtw() uit vink-app/src/lib/btw.ts.
// =============================================================================

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// CODE_ROOT = waar deze code/plugin staat (templates, rules horen hierbij; updaten mee).
// WORK_DIR  = waar de administratie van de gebruiker staat = de map waar Claude Code draait.
//             Als plugin leeft de code in ~/.claude/plugins/..., maar de data (CSV's, PDF's)
//             moet in de eigen map van de gebruiker blijven — dus die hangt aan de cwd, niet
//             aan CODE_ROOT. Override desnoods met ADMIN_DATA_DIR.
// Bij niet-plugin gebruik (code en data in dezelfde map) vallen beide gewoon samen.
const CODE_ROOT = path.dirname(__dirname)
const WORK_DIR = process.env.ADMIN_DATA_DIR || process.env.CLAUDE_PROJECT_DIR || process.cwd()
const DATA = path.join(WORK_DIR, 'data')
const TEMPLATES = path.join(CODE_ROOT, 'templates')

// Pad naar Chrome/Chromium voor de PDF-render (headless). Override met de env-var
// ADMIN_CHROME als Chrome ergens anders staat of je Chromium/Brave/Edge gebruikt.
const CHROME = process.env.ADMIN_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

// EU BTW-prefixen (zonder NL) — in sync met EU_COUNTRY_PREFIXES in vink btw.ts.
const EU_COUNTRY_PREFIXES = [
  'AT', 'BE', 'BG', 'CY', 'CZ', 'DE', 'DK', 'EE', 'EL', 'ES',
  'FI', 'FR', 'HR', 'HU', 'IE', 'IT', 'LT', 'LU', 'LV', 'MT',
  'PL', 'PT', 'RO', 'SE', 'SI', 'SK',
]

// Een render duurt een paar seconden; blijft Chrome hangen, dan stoppen in plaats van eindeloos wachten.
const CHROME_TIMEOUT_MS = Number(process.env.ADMIN_CHROME_TIMEOUT_MS) || 60000

// Categorieën waar BTW NIET aftrekbaar is (vink csv.ts NON_DEDUCTIBLE_CATEGORIES).
const NON_DEDUCTIBLE_CATEGORIES = ['food_drinks', 'insurance']

// Aangifte-deadlines per kwartaal (vink btw.ts DEADLINE_DATES).
const DEADLINES = { 1: '30 april', 2: '31 juli', 3: '31 oktober', 4: '31 januari' }
// Zelfde deadlines als MM-DD, voor het deterministisch rekenen met resterende dagen (dashboard).
const DEADLINE_MMDD = { 1: '04-30', 2: '07-31', 3: '10-31', 4: '01-31' }
// Laatste dag van elk kwartaal als MM-DD.
const QUARTER_END_MMDD = { 1: '03-31', 2: '06-30', 3: '09-30', 4: '12-31' }

const INVOICE_STATUSES = ['draft', 'sent', 'paid']
const VAT_STATUSES = ['deductible', 'reverse_charge_eu', 'reverse_charge_non_eu', 'non_deductible']
// De tarieven waarvoor de aangifte een rubriek heeft: 1a (21%), 1b (9%) en 1e (0%).
const VAT_RATES = [21, 9, 0]

// ---- Jaaropgave: fiscale jaarparameters (inkomstenbelasting) ----
// Bron: Belastingdienst — zie rules/jaaropgave.md. Bijwerken zodra de bedragen van een nieuw jaar
// vaststaan. Ontbreekt een jaar, dan rekent de jaaropgave t/m de fiscale winst en slaat ze de
// aftrekposten (KIA, ondernemersaftrek, MKB-winstvrijstelling) over.
const IB_PARAMS = {
  2025: {
    zelfstandigenaftrek: 2470, startersaftrek: 2123, mkb_pct: 12.7, km_tarief: 0.23,
    kia: { floor: 2900, pct: 28, pct_to: 70602, fixed: 19769, fixed_to: 130744, taper_pct: 7.56, max: 392230 },
  },
  2026: {
    zelfstandigenaftrek: 1200, startersaftrek: 2123, mkb_pct: 12.7, km_tarief: 0.25,
    kia: { floor: 2900, pct: 28, pct_to: 71683, fixed: 20072, fixed_to: 132746, taper_pct: 7.56, max: 398236 },
  },
  2027: {
    zelfstandigenaftrek: 900, startersaftrek: 10, mkb_pct: 12.7, km_tarief: 0.25,
    kia: { floor: 3000, pct: 28, pct_to: 72797, fixed: 20384, fixed_to: 134810, taper_pct: 7.56, max: 404428 },
  },
}
// Urencriterium voor de zelfstandigenaftrek. Gefactureerde uren komen uit de factuurregels
// (eenheid hours; een dag telt als HOURS_PER_DAY uur) en zijn een ondergrens voor de gewerkte uren.
const URENCRITERIUM = 1225
const HOURS_PER_DAY = 8
// Bedrijfsmiddel vanaf dit bedrag (excl. aftrekbare BTW) = investering: activeren en afschrijven.
const ASSET_THRESHOLD = 450
const ASSET_DEFAULT_YEARS = 5   // fiscaal max. 20% van de aanschafkosten per jaar
// Eten & drinken/representatie: 80% aftrekbaar voor de IB (art. 3.15 Wet IB) → 20% bijtellen.
const LIMITED_DEDUCTIBLE_CATEGORIES = ['food_drinks']
const LIMITED_DEDUCTIBLE_PCT = 80
// Bon-categorie → NL-label + de rubriek onder "Overige bedrijfskosten" in de IB-aangifte.
const COST_CATEGORIES = {
  office: { label: 'Kantoorkosten', rubriek: 'Andere kosten' },
  travel: { label: 'Reiskosten', rubriek: 'Auto- en transportkosten' },
  software: { label: 'Software & abonnementen', rubriek: 'Andere kosten' },
  phone_internet: { label: 'Telefoon & internet', rubriek: 'Andere kosten' },
  insurance: { label: 'Verzekeringen', rubriek: 'Andere kosten' },
  marketing: { label: 'Marketing & reclame', rubriek: 'Verkoopkosten' },
  education: { label: 'Opleiding & vakliteratuur', rubriek: 'Andere kosten' },
  food_drinks: { label: 'Eten & drinken (zakelijk)', rubriek: 'Verkoopkosten' },
  equipment: { label: 'Apparatuur & inventaris (< € 450)', rubriek: 'Andere kosten' },
  other: { label: 'Overige kosten', rubriek: 'Andere kosten' },
}

// ---- i18n: teksten voor factuur- en dashboard-render ----
// Taal komt uit business.language (default 'nl'); per factuur override via invoice.language.
// De aangifte blijft bewust Nederlands: de rubrieken (1a/1b/…/5g) zijn de officiële
// Belastingdienst-formulierlabels die je 1-op-1 overtikt op Mijn Belastingdienst Zakelijk.
const LOCALES = { nl: 'nl-NL', en: 'en-IE' }  // en-IE = euro met Engelse notatie (€1,234.56)
const MONTHS_SHORT = {
  nl: ['jan', 'feb', 'mrt', 'apr', 'mei', 'jun', 'jul', 'aug', 'sep', 'okt', 'nov', 'dec'],
  en: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],
}
const STRINGS = {
  nl: {
    // factuur
    invTitle: 'FACTUUR', to: 'Aan', attention: 'T.a.v.',
    number: 'Nummer', date: 'Datum', dueDate: 'Vervaldatum', reference: 'Kenmerk',
    colDesc: 'Omschrijving', colQty: 'Aantal', colUnit: 'Eenheid', colRate: 'Tarief', colAmount: 'Bedrag',
    vat: 'BTW', coc: 'KvK',
    subtotal: 'Subtotaal', total: 'Totaal',
    vatReversedCell: 'verlegd', vatReversedRow: 'BTW verlegd',
    vatRow: pct => `BTW ${pct}%`,
    reverseNote: 'BTW verlegd naar de ontvanger op grond van artikel 44 Btw-richtlijn.',
    homeCountry: 'Nederland',
    termImmediate: 'direct', termWithin: d => `binnen ${d} dagen`,
    payInstruction: (term, iban, holder, num) =>
      `Gelieve het bedrag ${term} over te maken op IBAN ${iban} t.n.v. ${holder} o.v.v. factuurnummer ${num}.`,
    units: { hours: 'Uren', pieces: 'Stuks', days: 'Dagen', months: 'Maanden', times: 'Keer' },
    // dashboard
    dashTitle: 'Stand van zaken',
    dashSubtitle: (name, year, q) => `${name} · boekjaar ${year} · je zit nu in Q${q}`,
    generatedOn: d => `Gegenereerd op ${d}`,
    resultStrip: 'Indicatief resultaat dit jaar', resultHint: '(omzet − kosten)',
    chartTitle: 'Omzet & kosten per kwartaal', legendRevenue: 'Omzet', legendCosts: 'Kosten',
    secQuarter: 'Per kwartaal', secOutstanding: 'Openstaande facturen',
    thQuarter: 'Kwartaal', thRevenue: 'Omzet', thCosts: 'Kosten', thResult: 'Resultaat', thReturn: 'BTW-aangifte',
    thInvoice: 'Factuur', thClient: 'Klant', thAmount: 'Bedrag', thDue: 'Vervaldatum', thStatus: 'Status',
    kpiRevenue: 'Omzet dit jaar', kpiCosts: 'Kosten dit jaar', kpiOutstanding: 'Openstaand', kpiReturn: 'Volgende BTW-aangifte',
    inclVat: 'incl. btw',
    invoiceCount: n => `${n} factu${n === 1 ? 'ur' : 'ren'}`,
    receiptCount: n => `${n} bon${n === 1 ? '' : 'nen'}`,
    nothingOutstanding: 'niets open',
    overdueCount: n => `${n} te laat`,
    overdueAmount: amt => `${amt} te laat`,
    recorded: 'vastgelegd', recordedCap: 'Vastgelegd', inProgress: 'Loopt nog', noData: 'Geen gegevens',
    daysOverdue: n => `${n} ${n === 1 ? 'dag' : 'dagen'} te laat`,
    dueToday: 'vervalt vandaag',
    inDays: n => `over ${n} ${n === 1 ? 'dag' : 'dagen'}`,
    wasOverdue: d => `Te laat — was ${d}`,
    fileBefore: d => `Aangeven vóór ${d}`,
    now: 'nu',
    noOutstanding: 'Geen openstaande facturen — alles is betaald.',
    businessFallback: 'Mijn onderneming',
    qmonths: { 1: 'jan–mrt', 2: 'apr–jun', 3: 'jul–sep', 4: 'okt–dec' },
  },
  en: {
    invTitle: 'INVOICE', to: 'To', attention: 'Attn.',
    number: 'Number', date: 'Date', dueDate: 'Due date', reference: 'Reference',
    colDesc: 'Description', colQty: 'Quantity', colUnit: 'Unit', colRate: 'Rate', colAmount: 'Amount',
    vat: 'VAT', coc: 'CoC',
    subtotal: 'Subtotal', total: 'Total',
    vatReversedCell: 'reverse charged', vatReversedRow: 'VAT reverse charged',
    vatRow: pct => `VAT ${pct}%`,
    reverseNote: 'VAT reverse charged to the recipient pursuant to Article 44 of the EU VAT Directive.',
    homeCountry: 'The Netherlands',
    termImmediate: 'immediately', termWithin: d => `within ${d} days`,
    payInstruction: (term, iban, holder, num) =>
      `Please transfer the amount ${term} to IBAN ${iban}, account holder ${holder}, quoting invoice number ${num}.`,
    units: { hours: 'Hours', pieces: 'Pieces', days: 'Days', months: 'Months', times: 'Times' },
    dashTitle: 'Status overview',
    dashSubtitle: (name, year, q) => `${name} · financial year ${year} · you're now in Q${q}`,
    generatedOn: d => `Generated on ${d}`,
    resultStrip: 'Indicative result this year', resultHint: '(revenue − costs)',
    chartTitle: 'Revenue & costs per quarter', legendRevenue: 'Revenue', legendCosts: 'Costs',
    secQuarter: 'Per quarter', secOutstanding: 'Outstanding invoices',
    thQuarter: 'Quarter', thRevenue: 'Revenue', thCosts: 'Costs', thResult: 'Result', thReturn: 'VAT return',
    thInvoice: 'Invoice', thClient: 'Client', thAmount: 'Amount', thDue: 'Due date', thStatus: 'Status',
    kpiRevenue: 'Revenue this year', kpiCosts: 'Costs this year', kpiOutstanding: 'Outstanding', kpiReturn: 'Next VAT return',
    inclVat: 'incl. VAT',
    invoiceCount: n => `${n} invoice${n === 1 ? '' : 's'}`,
    receiptCount: n => `${n} receipt${n === 1 ? '' : 's'}`,
    nothingOutstanding: 'nothing outstanding',
    overdueCount: n => `${n} overdue`,
    overdueAmount: amt => `${amt} overdue`,
    recorded: 'recorded', recordedCap: 'Recorded', inProgress: 'In progress', noData: 'No data',
    daysOverdue: n => `${n} day${n === 1 ? '' : 's'} overdue`,
    dueToday: 'due today',
    inDays: n => `in ${n} day${n === 1 ? '' : 's'}`,
    wasOverdue: d => `Overdue — was ${d}`,
    fileBefore: d => `File before ${d}`,
    now: 'now',
    noOutstanding: 'No outstanding invoices — everything is paid.',
    businessFallback: 'My business',
    qmonths: { 1: 'Jan–Mar', 2: 'Apr–Jun', 3: 'Jul–Sep', 4: 'Oct–Dec' },
  },
}
function L(lang) { return STRINGS[lang] || STRINGS.nl }

// ---- Geldhelpers (port van formatting.ts) ----

function round2(n) { return Math.round(n * 100) / 100 }

// true óf de tekst "true" (zoals een boolean in de CSV staat). Een kale truthy-check leest de tekst
// "false" als waar — en boekt daarmee een gewone factuur stil als verlegd (0% btw).
function isTrue(v) { return v === true || String(v).trim().toLowerCase() === 'true' }

// Verplicht getal uit de JSON van een skill. Leeg, tekst of een decimale komma ("100,50") is een
// fout: anders rekent de rest stil door met NaN.
function requireNumber(v, label) {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
  if (!Number.isFinite(n))
    throw new Error(`${label} moet een getal zijn (punt als decimaalteken), kreeg ${JSON.stringify(v) ?? 'niets'}`)
  return n
}

// Percentage uit de JSON van een skill: leeg mag, anders een getal van 0 t/m 100. Een waarde als "70%"
// kwam anders in de CSV terecht, waarna elk commando dat die leest stopte.
function optionalPercentage(v, label) {
  if (v == null || v === '') return ''
  const n = requireNumber(v, label)
  if (n < 0 || n > 100) throw new Error(`${label} moet tussen 0 en 100 liggen, kreeg ${n}`)
  return n
}

function formatCurrency(amount, currency = 'EUR', lang = 'nl') {
  try {
    return new Intl.NumberFormat(LOCALES[lang] || 'nl-NL', { style: 'currency', currency }).format(amount)
  } catch {
    return `${currency} ${amount.toFixed(2).replace('.', ',')}`
  }
}

// Hele euro's, voor de btw-aangifte (de officiële rubrieken kennen geen centen).
function formatEuro(amount) {
  return new Intl.NumberFormat('nl-NL', { style: 'currency', currency: 'EUR', maximumFractionDigits: 0 }).format(amount)
}

function formatDate(isoDate, lang = 'nl') {
  const [year, month, day] = isoDate.split('-')
  if (lang === 'en') return `${parseInt(day, 10)} ${MONTHS_SHORT.en[parseInt(month, 10) - 1]} ${year}`
  return `${day}-${month}-${year}`
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

// Vult de {{PLACEHOLDER}}-en van een template in één pas in. Met een functie als vervanger, zodat
// een `$` in een waarde (bv. "US$'s", na escaping "$&#39;") niet als vervangpatroon wordt gelezen,
// en een waarde die zelf toevallig {{…}} bevat niet nog eens wordt ingevuld.
function fillTemplate(tpl, values) {
  return tpl.replace(/\{\{([A-Z0-9_]+)\}\}/g, (match, key) => (Object.hasOwn(values, key) ? String(values[key]) : match))
}

// Aantal op de factuur in de notatie van de taal (nl: 80,5 — en: 80.5).
function formatQuantity(n, lang = 'nl') {
  return new Intl.NumberFormat(LOCALES[lang] || 'nl-NL', { maximumFractionDigits: 4 }).format(n)
}

// ---- CSV (robuuste mini-parser/serializer) ----

function parseCsv(text) {
  text = text.replace(/^\uFEFF/, '')   // BOM (bv. na opslaan in Excel) hoort niet bij de eerste kolomnaam
  const rows = []
  let row = [], field = '', inQuotes = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++ } else { inQuotes = false }
      } else { field += c }
    } else {
      if (c === '"') inQuotes = true
      else if (c === ',') { row.push(field); field = '' }
      else if (c === '\n') { row.push(field); rows.push(row); row = []; field = '' }
      else if (c === '\r') { /* skip */ }
      else field += c
    }
  }
  if (field.length > 0 || row.length > 0) { row.push(field); rows.push(row) }
  return rows.filter(r => !(r.length === 1 && r[0] === ''))
}

// Excel en Numbers met Nederlandse instellingen bewaren een CSV met puntkomma's. Dan is de hele
// kopregel één kolom en lijkt het bestand leeg — niet stil doorrekenen, maar zeggen wat er mis is.
function assertCommaSeparated(header, file) {
  if (header.length === 1 && /[;\t]/.test(header[0]))
    throw new Error(`${path.basename(file)} gebruikt puntkomma's of tabs als scheidingsteken (opgeslagen vanuit Excel of Numbers?). Vink verwacht komma's — sla het bestand opnieuw op als CSV met komma's en een punt als decimaalteken.`)
}

// Wat er per kolom in mag staan. Correcties doet de gebruiker met de hand in de CSV, en een waarde die de
// code niet herkent (datum 01-05-2026, status "betaald", kwartaal 2026Q2, bedrag 8149,99) zou anders stil
// buiten de aangifte vallen of als NaN doorrekenen. Dan liever stoppen en de plek noemen.
const cell = (ok, expected) => ({ ok, expected })
const optional = rule => ({ ...rule, optional: true })
const oneOf = values => cell(v => values.includes(v), values.join(', '))
const FILLED = cell(() => true, 'een waarde')
const DATE = cell(isIsoDate, 'een bestaande datum als 2026-05-31')
const NUMBER = cell(v => Number.isFinite(Number(v)), 'een getal met een punt als decimaalteken, zonder scheiding van duizendtallen')
const QUARTER = cell(v => /^\d{4}-Q[1-4]$/.test(v), 'een kwartaal als 2026-Q2')
const BOOLEAN = cell(v => /^(true|false)$/i.test(v.trim()), 'true of false')

const COLUMN_RULES = {
  'invoices.csv': {
    number: FILLED, date: DATE, due_date: optional(DATE), paid_at: optional(DATE), status: oneOf(INVOICE_STATUSES),
    subtotal: NUMBER, vat_percentage: NUMBER, vat_amount: NUMBER, total: NUMBER,
    vat_reverse_charged: optional(BOOLEAN), self_billing: optional(BOOLEAN),
  },
  'invoice_items.csv': {
    invoice_number: FILLED, amount: NUMBER,
    quantity: optional(NUMBER), rate: optional(NUMBER), vat_percentage: optional(NUMBER),
  },
  'receipts.csv': {
    date: DATE, vat_period: QUARTER, vat_status: oneOf(VAT_STATUSES), category: optional(oneOf(Object.keys(COST_CATEGORIES))),
    amount_eur: NUMBER, vat_amount_eur: optional(NUMBER), vat_percentage: optional(NUMBER), business_pct: optional(NUMBER),
  },
  'aangiftes.csv': { quarter: QUARTER, r5g: optional(NUMBER) },
}

function readCsvObjects(file) {
  if (!fs.existsSync(file)) return []
  const rows = parseCsv(fs.readFileSync(file, 'utf8'))
  if (rows.length === 0) return []
  const header = rows[0]
  assertCommaSeparated(header, file)
  const name = path.basename(file)
  const rules = Object.entries(COLUMN_RULES[name] || {})
  const missing = rules.filter(([c, rule]) => !rule.optional && !header.includes(c)).map(([c]) => c)
  if (missing.length > 0)
    throw new Error(`${name} mist de kolom ${missing.join(', ')}. Herstel de kopregel van het bestand; er is niets berekend of weggeschreven.`)

  const objs = [], problems = []
  rows.slice(1).forEach((r, idx) => {
    if (r.every(v => v.trim() === '')) return   // lege rij die een spreadsheet achterliet
    const obj = Object.fromEntries(header.map((h, i) => [h, r[i] ?? '']))
    for (const [c, rule] of rules) {
      const value = obj[c] ?? ''
      const empty = value.trim() === ''
      if (empty ? rule.optional : rule.ok(value)) continue
      const label = obj.number || obj.invoice_number || obj.supplier_name
      problems.push(`rij ${idx + 2}${label ? ` (${label})` : ''}: ${c} is ${empty ? 'leeg' : `"${value}"`}, verwacht: ${rule.expected}`)
    }
    objs.push(obj)
  })
  if (problems.length > 0) {
    const shown = problems.slice(0, 10)
    if (problems.length > shown.length) shown.push(`en nog ${problems.length - shown.length}`)
    throw new Error(`${name} heeft waarden die Vink niet kan lezen. Er is niets berekend of weggeschreven, want deze rijen zouden anders ongemerkt buiten de cijfers vallen. Herstel ze in het bestand:\n${shown.map(p => `- ${p}`).join('\n')}`)
  }
  return objs
}

function csvCell(v) {
  const s = v == null ? '' : String(v)
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

function appendCsv(file, rowObj) {
  const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
  let header
  if (existing.trim().length > 0) {
    header = parseCsv(existing)[0]
    assertCommaSeparated(header, file)
    // Een gevuld veld zonder kolom zou stil verdwijnen (typfout in een veldnaam → lege cel, en
    // daarmee bv. € 0 voorbelasting). Dan liever hard stoppen dan half wegschrijven.
    const unknown = Object.keys(rowObj).filter(k => !header.includes(k) && rowObj[k] != null && String(rowObj[k]) !== '')
    if (unknown.length > 0)
      throw new Error(`${path.basename(file)} heeft geen kolom ${unknown.map(k => `"${k}"`).join(', ')} — niets weggeschreven. Bestaande kolommen: ${header.join(', ')}`)
    // Na handmatig bewerken (bv. de laatste rij weggehaald) kan de afsluitende regelovergang
    // ontbreken. Zonder die plakt de nieuwe rij aan de vorige vast en is ze daarna onvindbaar.
    if (!existing.endsWith('\n')) fs.appendFileSync(file, '\n')
  } else {
    header = Object.keys(rowObj)
    fs.writeFileSync(file, header.map(csvCell).join(',') + '\n')
  }
  const line = header.map(h => csvCell(rowObj[h])).join(',')
  fs.appendFileSync(file, line + '\n')
}

// Herschrijf een hele CSV (header + rijen) atomisch via temp-file + rename.
// Nodig voor het bewerken van een bestaande rij (mark-paid) — append kan dat niet.
function rewriteCsv(file, header, objs) {
  const out = [header.map(csvCell).join(',')]
  for (const o of objs) out.push(header.map(h => csvCell(o[h] ?? '')).join(','))
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, out.join('\n') + '\n')
  fs.renameSync(tmp, file)
}

// ---- Invoice numbering (port van nextInvoiceNumberCounter / generateInvoiceNumber) ----

// Het jaar in het nummer volgt de factuurdatum, niet de dag waarop je 'm maakt.
function nextInvoiceNumber(date = todayISO()) {
  if (!isIsoDate(date)) throw new Error(`Ongeldige factuurdatum: ${date} (verwacht YYYY-MM-DD)`)
  const invoices = readCsvObjects(path.join(DATA, 'invoices.csv'))
  // De eigen reeks: alles wat je zelf maakte, ook een eigen factuur die je later importeerde. Een
  // self-billing-factuur draagt het nummer van de opdrachtgever en telt niet mee. Bij import eisen we
  // een scheidingsteken, zodat een kaal nummer als 12345678 niet als volgnummer 5678 wordt gelezen.
  const counters = invoices.map(inv => {
    const imported = inv.source === 'imported'
    if (imported && isTrue(inv.self_billing)) return 0
    const m = (inv.number || '').match(imported ? /^\d{4}[-/](\d{1,4})$/ : /^\d{4}[-/]?(\d{1,4})$/)
    return m ? parseInt(m[1], 10) : 0
  })
  // Nooit een nummer voorstellen dat al bestaat: record-invoice weigert dat en dan zit je vast.
  const taken = new Set(invoices.map(inv => inv.number))
  let counter = counters.reduce((max, n) => Math.max(max, n), 0)
  let number
  do { number = `${date.slice(0, 4)}-${String(++counter).padStart(4, '0')}` } while (taken.has(number))
  return number
}

// ---- Factuur op betaald zetten (status -> paid + paid_at) ----

function todayISO() {
  const d = new Date()
  const p = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

// Datum + n dagen, deterministisch in UTC (geen tijdzone-verschuivingen, correcte maandgrenzen).
// Gebruikt voor de vervaldatum — datumrekenen hoort in code, niet in het hoofd van de AI.
function addDays(isoDate, days) {
  const [y, m, d] = isoDate.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d))
  dt.setUTCDate(dt.getUTCDate() + Number(days))
  const p = n => String(n).padStart(2, '0')
  return `${dt.getUTCFullYear()}-${p(dt.getUTCMonth() + 1)}-${p(dt.getUTCDate())}`
}

// Bestaande kalenderdatum in YYYY-MM-DD (5-10-2026 en 2026-02-31 zijn fout).
function isIsoDate(s) {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && addDays(s, 0) === s
}

// Aantal hele dagen tussen twee ISO-datums (toISO − fromISO), deterministisch in UTC.
// Positief = toISO ligt later. Gebruikt voor "dagen te laat" / "over N dagen" in het dashboard.
function daysBetween(fromISO, toISO) {
  const [y1, m1, d1] = fromISO.split('-').map(Number)
  const [y2, m2, d2] = toISO.split('-').map(Number)
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86400000)
}

// Kwartaal (1–4) + jaar waarin een ISO-datum valt.
function quarterOf(isoDate) {
  const [y, m] = isoDate.split('-').map(Number)
  return { year: y, q: Math.floor((m - 1) / 3) + 1 }
}

function markPaid(number, paidAt) {
  const file = path.join(DATA, 'invoices.csv')
  if (!fs.existsSync(file)) throw new Error('invoices.csv niet gevonden')
  const rows = parseCsv(fs.readFileSync(file, 'utf8'))
  let header = rows[0]
  assertCommaSeparated(header, file)
  if (!header.includes('paid_at')) header = [...header, 'paid_at']      // kolom toevoegen indien nog afwezig
  const objs = rows.slice(1).map(r => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ''])))
  const match = objs.find(o => o.number === number)
  if (!match) throw new Error(`Factuur ${number} niet gevonden in invoices.csv`)
  const wasAlreadyPaid = match.status === 'paid'
  match.status = 'paid'
  match.paid_at = paidAt
  rewriteCsv(file, header, objs)
  return { number, client_name: match.client_name, total: match.total, status: 'paid', paid_at: paidAt, was_already_paid: wasAlreadyPaid }
}

// ---- FX: ECB-dagkoers via frankfurter.dev ----

async function fx(cur, date) {
  const c = cur.toUpperCase()
  if (c === 'EUR') return { rate: 1, rate_date: date }
  const url = `https://api.frankfurter.dev/v1/${date}?from=${c}&to=EUR`
  const res = await fetch(url)
  if (!res.ok) throw new Error(`FX lookup faalde (${res.status}) voor ${c} op ${date}`)
  const json = await res.json()
  const rate = json?.rates?.EUR
  if (typeof rate !== 'number') throw new Error(`Geen EUR-koers voor ${c} op ${date} (valuta gedekt door ECB?)`)
  // frankfurter geeft de werkelijk gebruikte beursdag terug in json.date (weekend -> vorige werkdag).
  return { rate, rate_date: json.date || date }
}

// ---- Invoice compute (subtotaal/BTW/totaal uit regels) ----

// Eén factuurregel uit de JSON van de skill, gecontroleerd. Geen tarief opgegeven → 21%; verlegd → 0.
function parseLineItem(li, idx, reverse) {
  const label = `Factuurregel ${idx + 1}`
  if (!li?.description) throw new Error(`${label}: description ontbreekt`)
  const noVat = li.vat_percentage == null || li.vat_percentage === ''
  const vat_percentage = reverse ? 0 : noVat ? 21 : requireNumber(li.vat_percentage, `${label}: vat_percentage`)
  if (!VAT_RATES.includes(vat_percentage))
    throw new Error(`${label}: btw-tarief ${vat_percentage}% heeft geen rubriek in de aangifte. Vink kent ${VAT_RATES.map(p => `${p}%`).join(', ')}.`)
  return {
    line_no: idx + 1,
    description: li.description,
    quantity: requireNumber(li.quantity, `${label}: quantity`),
    unit: li.unit || 'hours',
    rate: requireNumber(li.rate, `${label}: rate`),
    vat_percentage,
  }
}

function computeInvoice(inv) {
  const reverse = isTrue(inv.vat_reverse_charged)
  if (!Array.isArray(inv.line_items) || inv.line_items.length === 0)
    throw new Error('invoice.line_items is leeg — een factuur heeft minstens één regel nodig')
  const lines = inv.line_items.map((li, idx) => {
    const l = parseLineItem(li, idx, reverse)
    return { ...l, rate: round2(l.rate), amount: round2(l.quantity * l.rate) }
  })
  const subtotal = round2(lines.reduce((s, l) => s + l.amount, 0))

  let vat_amount = 0
  let vat_lines = []                       // [{ percentage, amount }] voor PDF
  if (reverse) {
    vat_amount = 0
  } else {
    const byRate = new Map()
    for (const l of lines) {
      const v = round2(l.amount * l.vat_percentage / 100)
      byRate.set(l.vat_percentage, round2((byRate.get(l.vat_percentage) || 0) + v))
    }
    vat_amount = round2([...byRate.values()].reduce((s, v) => s + v, 0))
    vat_lines = [...byRate.entries()].sort((a, b) => b[0] - a[0]).map(([percentage, amount]) => ({ percentage, amount }))
  }
  const total = round2(subtotal + vat_amount)
  // Invoice-niveau percentage = het dominante tarief (voor CSV/overzicht).
  const vat_percentage = reverse ? 0 : (vat_lines[0]?.percentage ?? 21)

  return { line_items: lines, subtotal, vat_percentage, vat_amount, vat_lines, total, vat_reverse_charged: reverse }
}

// Betaaltermijn in dagen: per factuur (payment_term_days), anders de bedrijfs-default, anders 14.
// Een lege waarde (bv. een lege payment_terms-cel uit clients.csv) telt als niet opgegeven.
function paymentTermDays(data) {
  const given = [data.payment_term_days, data.business?.payment_terms_days].find(v => v != null && v !== '')
  const days = given == null ? 14 : requireNumber(given, 'payment_term_days')
  if (days < 0 || !Number.isInteger(days)) throw new Error(`payment_term_days moet een heel aantal dagen ≥ 0 zijn, kreeg ${days}`)
  return days
}

// ---- Factuur-PDF ----

function renderInvoicePdf(data, outPath) {
  const { business, client } = data
  const c = computeInvoice(data.invoice)
  const inv = { ...data.invoice, ...c }
  const tpl = fs.readFileSync(path.join(TEMPLATES, 'factuur.html'), 'utf8')

  // Taal: per factuur (invoice.language) override op de bedrijfs-default (business.language).
  const lang = data.invoice?.language || business?.language || 'nl'
  const S = L(lang)
  const fmtC = a => formatCurrency(a, 'EUR', lang)
  const fmtD = iso => formatDate(iso, lang)

  // BTW-kolom per regel tonen we alleen als er iets te kiezen valt: bij verlegd of bij
  // gemengde tarieven. Bij één uniform tarief (de normale consultant-factuur) laten we 'm weg
  // zodat de factuur niet onnodig drukker wordt — het tarief staat dan onderaan bij de totalen.
  const showVatColumn = c.vat_reverse_charged || c.vat_lines.length > 1
  const vatCellText = li => c.vat_reverse_charged ? S.vatReversedCell : `${li.vat_percentage}%`

  const rowsHtml = c.line_items.map(li => `
      <tr>
        <td class="desc">${escapeHtml(li.description)}</td>
        <td class="num">${escapeHtml(formatQuantity(li.quantity, lang))}</td>
        <td class="unit">${escapeHtml(S.units[li.unit] || li.unit)}</td>
        <td class="num">${escapeHtml(fmtC(li.rate))}</td>
        ${showVatColumn ? `<td class="num">${escapeHtml(vatCellText(li))}</td>` : ''}
        <td class="num">${escapeHtml(fmtC(li.amount))}</td>
      </tr>`).join('')

  const vatHeader = showVatColumn ? `<th class="num">${escapeHtml(S.vat)}</th>` : ''

  let vatRowHtml
  if (c.vat_reverse_charged) {
    vatRowHtml = `<tr><td class="t-label">${escapeHtml(S.vatReversedRow)}</td><td class="t-val">${escapeHtml(fmtC(0))}</td></tr>`
  } else if (c.vat_lines.length <= 1) {
    const pct = c.vat_lines[0]?.percentage ?? inv.vat_percentage
    vatRowHtml = `<tr><td class="t-label">${escapeHtml(S.vatRow(pct))}</td><td class="t-val">${escapeHtml(fmtC(c.vat_amount))}</td></tr>`
  } else {
    vatRowHtml = c.vat_lines.map(v =>
      `<tr><td class="t-label">${escapeHtml(S.vatRow(v.percentage))}</td><td class="t-val">${escapeHtml(fmtC(v.amount))}</td></tr>`).join('')
  }

  const contactParts = [business.phone, business.email, business.website].filter(Boolean).map(escapeHtml).join(' &mdash; ')
  // Land alleen tonen bij een buitenlandse klant — dan hoort ook het eigen land in het afzenderadres.
  const isNl = c => /^(nl|nederland|(the )?netherlands)?$/i.test(String(c ?? '').trim())
  const foreignClient = !isNl(client.country)
  const clientCountry = foreignClient ? `<div>${escapeHtml(client.country)}</div>` : ''
  const businessCountry = foreignClient
    ? `<div>${escapeHtml(isNl(business.country) ? S.homeCountry : business.country)}</div>` : ''
  const termDays = paymentTermDays(data)
  const termText = termDays === 0 ? S.termImmediate : S.termWithin(termDays)
  const postcodeCity = o => [o.postal_code, o.city].filter(Boolean).join(' ')
  const reverseNote = c.vat_reverse_charged
    ? `<p class="reverse-note">${escapeHtml(S.reverseNote)}</p>` : ''
  const referenceRow = inv.reference
    ? `<div class="meta-line">${escapeHtml(S.reference)}: ${escapeHtml(inv.reference)}</div>` : ''
  const notesHtml = inv.notes ? `<p class="notes">${escapeHtml(inv.notes)}</p>` : ''
  const accountHolder = business.account_holder || business.name
  const payInstruction = escapeHtml(
    S.payInstruction(termText, business.iban, accountHolder, inv.number))

  const html = fillTemplate(tpl, {
    LANG: lang,
    L_TO: escapeHtml(S.to),
    L_TITLE: escapeHtml(S.invTitle),
    L_NUMBER: escapeHtml(S.number),
    L_DATE: escapeHtml(S.date),
    L_DUE: escapeHtml(S.dueDate),
    L_COL_DESC: escapeHtml(S.colDesc),
    L_COL_QTY: escapeHtml(S.colQty),
    L_COL_UNIT: escapeHtml(S.colUnit),
    L_COL_RATE: escapeHtml(S.colRate),
    L_COL_AMOUNT: escapeHtml(S.colAmount),
    L_COC: escapeHtml(S.coc),
    L_VAT: escapeHtml(S.vat),
    L_SUBTOTAL: escapeHtml(S.subtotal),
    L_TOTAL: escapeHtml(S.total),
    BUSINESS_NAME: escapeHtml(business.name),
    BUSINESS_ADDRESS: escapeHtml(business.address),
    BUSINESS_POSTCODE_CITY: escapeHtml(postcodeCity(business)),
    BUSINESS_COUNTRY: businessCountry,
    BUSINESS_CONTACT: contactParts,
    BUSINESS_KVK: escapeHtml(business.coc_number),
    BUSINESS_VAT: escapeHtml(business.vat_number),
    BUSINESS_IBAN: escapeHtml(business.iban),
    CLIENT_NAME: escapeHtml(client.name),
    CLIENT_ATTENTION: client.attention ? `<div>${escapeHtml(S.attention)} ${escapeHtml(client.attention)}</div>` : '',
    CLIENT_ADDRESS: escapeHtml(client.address),
    CLIENT_POSTCODE_CITY: escapeHtml(postcodeCity(client)),
    CLIENT_COUNTRY: clientCountry,
    CLIENT_VAT: client.vat_number ? `<div>${escapeHtml(S.vat)}: ${escapeHtml(client.vat_number)}</div>` : '',
    INVOICE_NUMBER: escapeHtml(inv.number),
    INVOICE_DATE: escapeHtml(fmtD(inv.date)),
    INVOICE_DUE_DATE: escapeHtml(fmtD(inv.due_date)),
    REFERENCE_ROW: referenceRow,
    VAT_HEADER: vatHeader,
    LINE_ITEMS: rowsHtml,
    SUBTOTAL: escapeHtml(fmtC(c.subtotal)),
    VAT_ROWS: vatRowHtml,
    TOTAL: escapeHtml(fmtC(c.total)),
    REVERSE_NOTE: reverseNote,
    NOTES: notesHtml,
    PAY_INSTRUCTION: payInstruction,
  })

  htmlToPdf(html, outPath)
  return { ...c, number: inv.number, pdf_path: outPath }
}

// ---- Factuur deterministisch vastleggen (compute + due_date + PDF + CSV's) ----
// Eén stap die alle getallen zelf berekent en wegschrijft, zodat de AI nooit een bedrag
// of datum met de hand hoeft over te tikken. De AI levert alleen de "WAT" (klant + regels).

// Kop van een factuur controleren vóór er iets wordt gerenderd of weggeschreven. Een datum als
// 5-10-2026 leverde anders een onzin-vervaldatum in de CSV op.
function checkInvoiceHeader(data) {
  const inv = data?.invoice
  if (!inv?.number) throw new Error('invoice.number ontbreekt')
  if (!isIsoDate(inv.date)) throw new Error(`invoice.date ontbreekt of is geen geldige datum (YYYY-MM-DD): ${JSON.stringify(inv.date) ?? 'niets'}`)
  for (const f of ['due_date', 'paid_at'])
    if (inv[f] && !isIsoDate(inv[f])) throw new Error(`invoice.${f} is geen geldige datum (YYYY-MM-DD): ${JSON.stringify(inv[f])}`)
  if (!INVOICE_STATUSES.includes(inv.status || 'sent')) throw new Error(`invoice.status moet een van deze zijn: ${INVOICE_STATUSES.join(', ')}`)
  if (!data.client?.name) throw new Error('client.name ontbreekt')
}

// Wettelijk verplicht op een eigen factuur (rules/factuureisen.md). Geldt niet voor een geïmporteerde
// factuur: dat document bestaat al.
const REQUIRED_SENDER_FIELDS = ['name', 'address', 'postal_code', 'city', 'coc_number', 'vat_number', 'iban']
const REQUIRED_CLIENT_FIELDS = ['name', 'address', 'city']   // postcode niet: niet elk land heeft er een

function invoiceRequirementProblems(data) {
  const blank = v => String(v ?? '').trim() === ''
  const problems = []
  const missing = [
    ...REQUIRED_SENDER_FIELDS.filter(f => blank(data.business?.[f])).map(f => `business.${f}`),
    ...REQUIRED_CLIENT_FIELDS.filter(f => blank(data.client?.[f])).map(f => `client.${f}`),
  ]
  if (missing.length > 0)
    problems.push(`Factuureisen: ${missing.join(', ')} ontbreekt. Vul aan in data/business.json of data/clients.csv en neem het over in de JSON.`)
  if (isTrue(data.invoice.vat_reverse_charged) && blank(data.client?.vat_number) && data.client?.country_type !== 'non_eu')
    problems.push('Factuureisen: bij "btw verlegd" hoort het btw-nummer van de klant (client.vat_number). Zit de klant buiten de EU, zet dan client.country_type op "non_eu".')
  else
    problems.push(...reverseChargeClientProblems(data))
  return problems
}

// De aangifte leest het btw-nummer uit clients.csv, niet uit de factuur. Staat het daar niet, dan valt
// verlegde omzet aan een EU-ondernemer buiten rubriek 3b en de ICP-opgaaf.
function reverseChargeClientProblems(data) {
  if (!isTrue(data.invoice.vat_reverse_charged)) return []
  const { client } = data
  const id = client?.id || data.invoice.client_id
  const known = id ? readCsvObjects(path.join(DATA, 'clients.csv')).find(c => c.id === id) : null
  const countryType = client?.country_type || known?.country_type
  if (countryType === 'non_eu') return []
  const normalize = v => String(v ?? '').replace(/[\s.]/g, '').toUpperCase()
  const given = normalize(client?.vat_number), registered = normalize(known?.vat_number)
  const inEu = v => isEuVat(v) || vatPrefix(v) === 'NL'
  if (given && !inEu(given)) {
    if (countryType !== 'eu') return []
    return [`Het btw-nummer van ${client.name} (${client.vat_number}) begint niet met de landcode van een EU-land, zoals DE of BE.`]
  }
  if (inEu(registered) && (!given || given === registered)) return []
  const found = registered ? `btw-nummer ${known.vat_number}` : 'geen btw-nummer'
  return [`De omzet is verlegd, maar data/clients.csv heeft ${found} voor klant ${id || client?.name || '(onbekend)'}${given ? ` (op de factuur: ${client.vat_number})` : ''}. De aangifte leest het nummer daar, voor rubriek 3b en de ICP-opgaaf. Werk clients.csv bij, of zet country_type op "non_eu" als de klant buiten de EU zit.`]
}

// Preview: de bedragen plus alles waar record-invoice op zou stoppen of voor zou waarschuwen, zodat de
// gebruiker dat vóór het akkoord ziet. Een kale invoice (zonder business/client) geeft alleen bedragen.
function previewInvoice(data) {
  if (!data?.invoice) return computeInvoice(data)
  const { date, status } = data.invoice
  return {
    ...computeInvoice(data.invoice),
    warnings: [...invoiceRequirementProblems(data), ...(isIsoDate(date) ? lateInvoiceWarnings(date, status || 'sent') : [])],
  }
}

// Een verkoopfactuur met een datum in een kwartaal waarvan de aangifte al is vastgelegd, zit daar niet in.
function lateInvoiceWarnings(date, status) {
  if (status === 'draft') return []
  const quarter = quarterName(date)
  if (!recordedQuarterSet().has(quarter)) return []
  return [`De btw-aangifte over ${quarter} is al vastgelegd en deze factuur zit er niet in. Nog niet ingediend: draai /aangifte ${quarter} opnieuw. Al ingediend: corrigeer met een suppletie (bij € 1.000 btw of minder mag het in je eerstvolgende aangifte, tel het daar zelf bij op).`]
}

function recordInvoice(data, outPath) {
  checkInvoiceHeader(data)
  const problems = invoiceRequirementProblems(data)
  if (problems.length > 0) throw new Error(`${problems.join(' ')} Niets weggeschreven.`)
  const inv = data.invoice

  // Duplicaat-guard: nooit per ongeluk hetzelfde factuurnummer dubbel wegschrijven.
  const existing = readCsvObjects(path.join(DATA, 'invoices.csv'))
  if (existing.some(r => r.number === inv.number)) {
    throw new Error(`Factuur ${inv.number} staat al in invoices.csv — niets weggeschreven. Gebruik een nieuw nummer of corrigeer met de hand.`)
  }

  const due_date = inv.due_date || addDays(inv.date, paymentTermDays(data))

  const warnings = lateInvoiceWarnings(inv.date, inv.status || 'sent')

  // PDF rendert met de (eventueel berekende) vervaldatum; computeInvoice bepaalt alle bedragen.
  const c = renderInvoicePdf({ ...data, invoice: { ...inv, due_date } }, outPath)

  const invoiceRow = {
    number: inv.number,
    date: inv.date,
    due_date,
    client_id: data.client.id || inv.client_id || '',
    client_name: data.client.name,
    subtotal: c.subtotal,
    vat_percentage: c.vat_percentage,
    vat_amount: c.vat_amount,
    total: c.total,
    vat_reverse_charged: c.vat_reverse_charged,
    status: inv.status || 'sent',
    source: inv.source || 'created',
    self_billing: isTrue(inv.self_billing),
    reference: inv.reference || '',
    notes: inv.notes || '',
    pdf_path: outPath,
    created_at: inv.created_at || todayISO(),
    paid_at: inv.paid_at || '',
  }
  appendCsv(path.join(DATA, 'invoices.csv'), invoiceRow)

  for (const li of c.line_items) {
    appendCsv(path.join(DATA, 'invoice_items.csv'), {
      invoice_number: inv.number,
      line_no: li.line_no,
      description: li.description,
      quantity: li.quantity,
      unit: li.unit,
      rate: li.rate,
      amount: li.amount,
      vat_percentage: li.vat_percentage,
    })
  }

  return {
    number: inv.number,
    client_name: invoiceRow.client_name,
    date: inv.date,
    due_date,
    subtotal: c.subtotal,
    vat_amount: c.vat_amount,
    total: c.total,
    line_count: c.line_items.length,
    pdf_path: outPath,
    warnings,
  }
}

// ---- Geïmporteerde verkoopfactuur vastleggen (zelffactuur / self-billing) ----
// Het document van de opdrachtgever ís de factuur: zijn nummer en zijn bedragen gaan de CSV in, en
// er wordt geen PDF gemaakt. De code rekent de regels wel na en weigert als ze niet op het document
// aansluiten — dan is er bij het overnemen iets misgegaan.
function computeImportedInvoice(data) {
  checkInvoiceHeader(data)
  const inv = data.invoice
  const reverse = isTrue(inv.vat_reverse_charged)
  if (!Array.isArray(inv.line_items) || inv.line_items.length === 0)
    throw new Error('invoice.line_items is leeg — neem minstens één factuurregel over van het document')
  const items = inv.line_items.map((li, idx) => {
    const l = parseLineItem(li, idx, reverse)
    // Het regelbedrag van het document gaat voor: een opdrachtgever rondt soms anders af dan aantal × tarief.
    const amount = li.amount == null || li.amount === ''
      ? round2(l.quantity * l.rate) : round2(requireNumber(li.amount, `Factuurregel ${idx + 1}: amount`))
    return { invoice_number: String(inv.number), ...l, rate: round2(l.rate), amount }
  })

  const subtotal = round2(requireNumber(inv.subtotal, 'invoice.subtotal'))
  const total = round2(requireNumber(inv.total, 'invoice.total'))
  const noVat = inv.vat_amount == null || inv.vat_amount === ''
  const vat_amount = reverse && noVat ? 0 : round2(requireNumber(inv.vat_amount, 'invoice.vat_amount'))

  const sumLines = round2(items.reduce((s, l) => s + l.amount, 0))
  const perRate = new Map()
  for (const l of items) perRate.set(l.vat_percentage, (perRate.get(l.vat_percentage) || 0) + l.amount)
  const expectedVat = round2([...perRate].reduce((s, [pct, amt]) => s + round2(amt * pct / 100), 0))
  // Btw per regel of over het totaal afronden scheelt hooguit een cent per regel.
  const vatTolerance = Math.max(0.02, 0.01 * items.length)
  const off = (a, b, tolerance = 0.01) => round2(Math.abs(a - b)) > tolerance
  const mismatches = []
  if (off(sumLines, subtotal))
    mismatches.push(`de regels tellen op tot ${formatCurrency(sumLines)}, het subtotaal is ${formatCurrency(subtotal)}`)
  if (off(expectedVat, vat_amount, vatTolerance))
    mismatches.push(`de btw over de regels is ${formatCurrency(expectedVat)}, opgegeven is ${formatCurrency(vat_amount)}`)
  if (off(round2(subtotal + vat_amount), total))
    mismatches.push(`subtotaal + btw is ${formatCurrency(round2(subtotal + vat_amount))}, het totaal is ${formatCurrency(total)}`)
  if (mismatches.length > 0)
    throw new Error(`Factuur ${inv.number} sluit niet aan op het document: ${mismatches.join('; ')}. Lees de bedragen opnieuw van het document — niets weggeschreven.`)

  return {
    invoice: {
      number: String(inv.number),
      date: inv.date,
      due_date: inv.due_date || '',
      client_id: data.client.id || '',
      client_name: data.client.name,
      subtotal,
      vat_percentage: reverse ? 0 : Math.max(...items.map(l => l.vat_percentage)),   // zelfde keuze als computeInvoice
      vat_amount,
      total,
      vat_reverse_charged: reverse,
      status: inv.status || 'sent',
      source: 'imported',
      self_billing: isTrue(inv.self_billing),
      reference: inv.reference || '',
      notes: inv.notes || '',
      pdf_path: inv.pdf_path || '',
      created_at: inv.created_at || todayISO(),
      paid_at: inv.paid_at || '',
    },
    items,
  }
}

function recordImportedInvoice(data) {
  const { invoice, items } = computeImportedInvoice(data)
  const existing = readCsvObjects(path.join(DATA, 'invoices.csv'))
  if (existing.some(r => r.number === invoice.number))
    throw new Error(`Factuur ${invoice.number} staat al in invoices.csv — niets weggeschreven.`)
  // Bewaarplicht: het origineel hoort in de administratie te staan vóór de factuur wordt geboekt.
  if (invoice.pdf_path && !fs.existsSync(resolveOut(invoice.pdf_path)))
    throw new Error(`Origineel niet gevonden op ${invoice.pdf_path} — kopieer het document eerst naar de administratie. Niets weggeschreven.`)
  const problems = reverseChargeClientProblems(data)
  if (problems.length > 0) throw new Error(`${problems.join(' ')} Niets weggeschreven.`)
  const warnings = lateInvoiceWarnings(invoice.date, invoice.status)

  appendCsv(path.join(DATA, 'invoices.csv'), invoice)
  for (const it of items) appendCsv(path.join(DATA, 'invoice_items.csv'), it)

  return {
    number: invoice.number,
    client_name: invoice.client_name,
    date: invoice.date,
    due_date: invoice.due_date,
    subtotal: invoice.subtotal,
    vat_amount: invoice.vat_amount,
    total: invoice.total,
    self_billing: invoice.self_billing,
    line_count: items.length,
    pdf_path: invoice.pdf_path,
    warnings,
  }
}

// ---- Bon deterministisch vastleggen (koersconversie + btw-kwartaal + CSV-rij) ----
// De AI levert de "WAT": leverancier, categorie, btw-status en de bedragen in de valuta van de bon.
// De omrekening naar euro, het btw-kwartaal en de CSV-rij komen uit de code.

async function computeReceipt(r) {
  if (!isIsoDate(r.date)) throw new Error('date ontbreekt of is geen geldige datum (YYYY-MM-DD)')
  if (!r.supplier_name) throw new Error('supplier_name ontbreekt')
  if (!COST_CATEGORIES[r.category]) throw new Error(`category moet een van deze zijn: ${Object.keys(COST_CATEGORIES).join(', ')}`)
  if (!VAT_STATUSES.includes(r.vat_status)) throw new Error(`vat_status moet een van deze zijn: ${VAT_STATUSES.join(', ')}`)
  const amount = Number(r.amount)
  const vat = Number(r.vat_amount || 0)
  if (r.amount === '' || r.amount == null || !Number.isFinite(amount) || !Number.isFinite(vat))
    throw new Error('amount (totaal incl. btw) en vat_amount moeten getallen zijn, in de valuta van de bon')
  // Verlegd = geen btw op de bon. Staat er wél btw op, dan is het btw van het land van de
  // leverancier: die trek je hier niet af en je geeft 'm ook niet aan in 4a/4b.
  const reverse = r.vat_status === 'reverse_charge_eu' || r.vat_status === 'reverse_charge_non_eu'
  if (reverse && vat !== 0)
    throw new Error(`Bij vat_status ${r.vat_status} hoort vat_amount 0 (op een verlegde bon staat geen btw), maar er is ${vat} opgegeven. Rekent de leverancier btw van zijn eigen land, dan is het non_deductible.`)
  if (vat !== 0 && (Math.abs(vat) > Math.abs(amount) || Math.sign(vat) !== Math.sign(amount)))
    throw new Error(`Het btw-bedrag (${vat}) past niet bij het totaalbedrag (${amount}). amount is het totaal inclusief btw; bij een creditnota zijn beide bedragen negatief.`)
  const vat_period = r.vat_period || quarterName(r.date)
  if (!/^\d{4}-Q[1-4]$/.test(vat_period)) throw new Error(`Ongeldig vat_period: ${vat_period} (verwacht YYYY-QN)`)

  const currency = String(r.currency || 'EUR').toUpperCase()
  const foreign = currency !== 'EUR'
  const { rate, rate_date } = foreign ? await fx(currency, r.date) : { rate: 1, rate_date: '' }

  // Verlegd: je berekent zelf het NL-tarief (21% tenzij anders opgegeven).
  let vat_percentage = optionalPercentage(r.vat_percentage, 'vat_percentage')
  if (reverse && !(vat_percentage > 0)) vat_percentage = 21
  const vat_breakdown = Array.isArray(r.vat_breakdown) && r.vat_breakdown.length
    ? JSON.stringify(r.vat_breakdown.map(b => ({
      percentage: requireNumber(b.percentage, 'vat_breakdown.percentage'),
      amount: round2(requireNumber(b.amount, 'vat_breakdown.amount') * rate),
    })))
    : ''

  return {
    date: r.date,
    supplier_name: r.supplier_name,
    supplier_vat_number: r.supplier_vat_number || '',
    supplier_invoice_number: String(r.supplier_invoice_number ?? ''),
    description: r.description || '',
    category: r.category,
    amount_eur: round2(amount * rate),
    vat_amount_eur: round2(vat * rate),
    vat_percentage,
    vat_status: r.vat_status,
    vat_breakdown,
    business_pct: optionalPercentage(r.business_pct, 'business_pct'),
    vat_period,
    original_currency: foreign ? currency : '',
    original_amount: foreign ? amount : '',
    original_vat_amount: foreign ? vat : '',
    exchange_rate: foreign ? rate : '',
    exchange_rate_date: foreign ? rate_date : '',
    file_path: r.file_path || '',
    notes: r.notes || '',
    created_at: r.created_at || todayISO(),
  }
}

// Een correctie op een ingediende aangifte tot en met dit btw-bedrag mag mee in de eerstvolgende
// aangifte; daarboven is een suppletie nodig (rules/jaaropgave.md, BTW-jaarcontrole).
const SUPPLETIE_THRESHOLD = 1000

// Hoeveel deze bon het saldo van een aangifte verandert. Verlegde btw valt tegen zichzelf weg, op het
// niet-zakelijke deel na. Zelfde aftrekregels als computeAangifte.
function receiptVatEffect(row) {
  const pct = row.business_pct === '' ? 100 : row.business_pct
  if (row.vat_status === 'deductible')
    return NON_DEDUCTIBLE_CATEGORIES.includes(row.category) ? 0 : Math.abs(round2(row.vat_amount_eur * pct / 100))
  if (row.vat_status.startsWith('reverse_charge'))
    return Math.abs(round2(row.amount_eur * row.vat_percentage / 100 * (100 - pct) / 100))
  return 0
}

// Wat tegen wegschrijven pleit (blockers) en wat de gebruiker moet weten (warnings). compute-receipt
// toont beide in de preview, record-receipt weigert bij een blocker.
function checkReceipt(input, row) {
  const blockers = [], warnings = []
  const same = (a, b) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase()

  // Duplicaat: met factuurnummers aan beide kanten is leverancier + nummer beslissend. Zonder nummer
  // (kassabon) kijken we naar leverancier + datum + bedrag; twee echte aankopen kan met allow_duplicate.
  const duplicate = readCsvObjects(path.join(DATA, 'receipts.csv')).find(e =>
    same(e.supplier_name, row.supplier_name) && (e.supplier_invoice_number && row.supplier_invoice_number
      ? same(e.supplier_invoice_number, row.supplier_invoice_number)
      : e.date === row.date && Number(e.amount_eur) === row.amount_eur))
  if (duplicate) {
    if (duplicate.supplier_invoice_number && row.supplier_invoice_number)
      blockers.push(`Bon ${row.supplier_invoice_number} van ${row.supplier_name} staat al in receipts.csv.`)
    else if (!isTrue(input.allow_duplicate))
      blockers.push(`Er staat al een bon van ${row.supplier_name} op ${formatDate(row.date)} voor ${formatCurrency(row.amount_eur)} in receipts.csv. Is dit echt een tweede aankoop, zet dan "allow_duplicate": true.`)
  }

  // Meer btw dan 21% van het bedrag zonder btw: vaak is dan het bedrag exclusief btw overgenomen. Bij een
  // factuur voor invoerkosten kan het wel kloppen, dus geen blokkade. Vijf cent marge voor afronding.
  const { amount_eur, vat_amount_eur } = row
  if (row.vat_status === 'deductible' && Math.abs(vat_amount_eur) > Math.abs(amount_eur) * 21 / 121 + 0.05)
    warnings.push(`De btw (${formatCurrency(vat_amount_eur)}) is meer dan 21% van het bedrag zonder btw (${formatCurrency(round2(amount_eur - vat_amount_eur))}). Controleer of ${formatCurrency(amount_eur)} het totaal inclusief btw is.`)
  if (row.date > todayISO())
    warnings.push(`De bondatum ${formatDate(row.date)} ligt in de toekomst. Controleer de datum.`)
  if (row.category === 'phone_internet' && row.business_pct === '')
    warnings.push('Er is geen zakelijk percentage (business_pct) opgegeven: deze telefoon/internet-bon telt nu voor 100% mee.')

  // Een bon in een al vastgelegd kwartaal zou daar stil buiten vallen. Alleen met een expliciet
  // gekozen vat_period gaat hij erin.
  const period = row.vat_period
  const receiptQuarter = quarterName(row.date)
  const recorded = recordedQuarterSet()
  const effect = receiptVatEffect(row)
  const needsSuppletie = effect > SUPPLETIE_THRESHOLD
  const suppletie = `een btw-verschil van ${formatCurrency(effect)} is meer dan € 1.000 en vraagt een suppletie over`
  if (recorded.has(period)) {
    const current = quarterName(todayISO())
    if (input.vat_period)
      warnings.push(`De btw-aangifte over ${period} is al vastgelegd: draai /aangifte ${period} opnieuw. Had je die al ingediend, gebruik de nieuwe cijfers dan voor een suppletie.`)
    else
      blockers.push(`De btw-aangifte over ${period} is al vastgelegd en deze bon zit er niet in. `
        + `Nog niet ingediend: zet "vat_period": "${period}" en draai /aangifte ${period} opnieuw. `
        + (needsSuppletie ? `Al ingediend: ${suppletie} ${period}; zet ook dan "vat_period": "${period}" en draai /aangifte ${period} opnieuw voor de cijfers.`
          : current === period ? '' : `Al ingediend: zet "vat_period": "${current}".`).trim())
  } else if (needsSuppletie && period !== receiptQuarter && recorded.has(receiptQuarter)) {
    warnings.push(`Deze bon hoort bij ${receiptQuarter}: ${suppletie} ${receiptQuarter}, niet doorschuiven naar ${period}. Zet "vat_period" op "${receiptQuarter}".`)
  }
  return { blockers, warnings }
}

async function recordReceipt(r) {
  const row = await computeReceipt(r)
  const { blockers, warnings } = checkReceipt(r, row)
  if (blockers.length > 0) throw new Error(`${blockers.join(' ')} Niets weggeschreven.`)
  appendCsv(path.join(DATA, 'receipts.csv'), row)
  return { ...row, warnings }
}

// ---- BTW-aangifte (port van calculateBtw) ----

// Op de datumtekst zelf (YYYY-MM-DD), niet via Date — dan schuift een factuur van de 1e van het
// kwartaal niet naar het vorige kwartaal als de computer in een tijdzone ten westen van UTC staat.
function isInQuarter(dateStr, year, q) {
  if (!/^\d{4}-\d{2}-\d{2}/.test(dateStr || '')) return false
  const d = quarterOf(dateStr)
  return d.year === year && d.q === q
}

function quarterName(isoDate) {
  const { year, q } = quarterOf(isoDate)
  return `${year}-Q${q}`
}

// Laatste dag van een kwartaal ("2026-Q4" → 2026-12-31).
function quarterEnd(quarter) {
  return `${quarter.slice(0, 4)}-${QUARTER_END_MMDD[quarter.slice(-1)]}`
}

// De rijen uit aangiftes.csv die een heel kwartaal dekken. Een overzicht dat is gemaakt terwijl het
// kwartaal nog liep, mist wat er daarna bijkwam en telt niet als vastgelegd.
function recordedAangiftes() {
  return readCsvObjects(path.join(DATA, 'aangiftes.csv'))
    .filter(a => !(isIsoDate(a.generated_at) && a.generated_at <= quarterEnd(a.quarter)))
}

function recordedQuarterSet() {
  return new Set(recordedAangiftes().map(a => a.quarter))
}

function vatPrefix(vatNumber) {
  return (vatNumber || '').replace(/\s/g, '').substring(0, 2).toUpperCase()
}

function isEuVat(vatNumber) {
  return EU_COUNTRY_PREFIXES.includes(vatPrefix(vatNumber))
}

// De aangifte gaat in hele euro's. Eerst op centen afronden, zodat floating-point-ruis
// (20,999999 of 21,000001) geen hele euro verschuift; `+ 0` voorkomt een -0 in de uitvoer.
function euro(n) { const c = round2(n); return Math.sign(c) * Math.round(Math.abs(c)) + 0 }
function euroDown(n) { return Math.floor(round2(n)) + 0 }
function euroUp(n) { return Math.ceil(round2(n)) + 0 }

function computeAangifte(year, q) {
  const invoices = readCsvObjects(path.join(DATA, 'invoices.csv'))
  const receipts = readCsvObjects(path.join(DATA, 'receipts.csv'))
  const clients = readCsvObjects(path.join(DATA, 'clients.csv'))
  const items = readCsvObjects(path.join(DATA, 'invoice_items.csv'))
  const clientMap = new Map(clients.map(c => [c.id, c]))
  // Regels per factuur — nodig om bij gemengde tarieven de omzet/BTW per regel in de juiste
  // rubriek (1a 21% / 1b 9% / 1e overig) te boeken i.p.v. alles op het dominante tarief.
  const itemsByInvoice = new Map()
  for (const it of items) {
    const arr = itemsByInvoice.get(it.invoice_number) || []
    arr.push(it)
    itemsByInvoice.set(it.invoice_number, arr)
  }
  const quarterStr = `${year}-Q${q}`

  const qInvoices = invoices.filter(i =>
    (i.status === 'sent' || i.status === 'paid') && isInQuarter(i.date, year, q))
  const draftCount = invoices.filter(i => i.status === 'draft' && isInQuarter(i.date, year, q)).length
  const qReceipts = receipts.filter(r => r.vat_period === quarterStr)

  let r1a_omzet = 0, r1a_btw = 0, r1b_omzet = 0, r1b_btw = 0, r1e_omzet = 0
  let r3b_omzet = 0
  let r4a_omzet = 0, r4a_btw = 0, r4b_omzet = 0, r4b_btw = 0
  const icpMap = new Map()
  // Verlegde omzet aan afnemers buiten de EU: diensten die in het land van de afnemer belast zijn
  // geef je niet aan in de btw-aangifte (rubriek 3a is alleen voor uitvoer van goederen).
  let buitenEu_omzet = 0
  const buitenEuKlanten = new Set()
  const otherRate = new Set()   // facturen met een ander tarief dan VAT_RATES (oude of handmatige rijen)

  for (const inv of qInvoices) {
    const subtotal = Number(inv.subtotal)
    const vatPct = Number(inv.vat_percentage)
    const reverse = isTrue(inv.vat_reverse_charged)
    const client = clientMap.get(inv.client_id)
    if (reverse) {
      if (isEuVat(client?.vat_number)) {
        r3b_omzet += subtotal
        const ex = icpMap.get(inv.client_id)
        if (ex) ex.amount += subtotal
        else icpMap.set(inv.client_id, { clientName: client?.name ?? inv.client_name ?? 'Onbekend', vatNumber: client?.vat_number ?? '', amount: subtotal })
      } else if (vatPrefix(client?.vat_number) === 'NL') {
        r1e_omzet += subtotal   // binnenlands verlegd: niet bij jou belast
      } else {
        buitenEu_omzet += subtotal
        buitenEuKlanten.add(client?.name ?? inv.client_name ?? 'Onbekend')
      }
    } else {
      // Boek per regel op het juiste tarief. Heeft de factuur regels in invoice_items.csv
      // (factuur + zelffactuur schrijven die altijd), dan splitsen we op `vat_percentage`;
      // anders vallen we terug op het factuur-niveau (één tarief).
      const lineItems = itemsByInvoice.get(inv.number)
      if (lineItems && lineItems.length) {
        for (const li of lineItems) {
          const amt = Number(li.amount)
          const pct = li.vat_percentage === '' || li.vat_percentage == null ? 21 : Number(li.vat_percentage)
          const btw = round2(amt * pct / 100)
          if (pct === 21) { r1a_omzet += amt; r1a_btw += btw }
          else if (pct === 9) { r1b_omzet += amt; r1b_btw += btw }
          else { r1e_omzet += amt; if (pct !== 0) otherRate.add(inv.number) }
        }
      } else if (vatPct === 21) { r1a_omzet += subtotal; r1a_btw += Number(inv.vat_amount) }
      else if (vatPct === 9) { r1b_omzet += subtotal; r1b_btw += Number(inv.vat_amount) }
      else { r1e_omzet += subtotal; if (vatPct !== 0) otherRate.add(inv.number) }
    }
  }

  // Aftrekbare btw: wat op de bon staat (deductible) én de verlegde btw die je zelf in 4a/4b
  // aangeeft. In beide gevallen alleen het zakelijke deel (business_pct).
  let voorbelasting = 0
  const missingBusinessPct = []
  for (const r of qReceipts) {
    const status = r.vat_status || 'non_deductible'
    const amount = Number(r.amount_eur)
    const vatAmount = Number(r.vat_amount_eur || 0)
    const vatPct = r.vat_percentage === '' ? 21 : Number(r.vat_percentage)
    const businessPct = r.business_pct === '' || r.business_pct == null ? 100 : Number(r.business_pct)
    if (status === 'reverse_charge_non_eu' || status === 'reverse_charge_eu') {
      const base = round2(amount - vatAmount)
      // Op een verlegde bon staat geen btw; je berekent zelf het NL-tarief. Geen of 0% vastgelegd → 21%.
      const btw = round2(base * ((vatPct > 0 ? vatPct : 21) / 100))
      if (status === 'reverse_charge_non_eu') { r4a_omzet += base; r4a_btw += btw }
      else { r4b_omzet += base; r4b_btw += btw }
      // Verschuldigd is het hele bedrag; aftrekken mag alleen voor het zakelijke gebruik.
      voorbelasting += round2(btw * businessPct / 100)
    } else if (status === 'deductible') {
      if (!NON_DEDUCTIBLE_CATEGORIES.includes(r.category)) voorbelasting += round2(vatAmount * businessPct / 100)
    }
    if (r.category === 'phone_internet' && (r.business_pct === '' || r.business_pct == null)) missingBusinessPct.push(r)
  }

  // Het exacte rekenwerk (op centen), vóór de afronding naar hele euro's. De jaaropgave gebruikt
  // dit om omzet op de facturen aan te sluiten en om oude, niet-afgeronde aangiftes te vergelijken.
  const exactVerschuldigd = round2(r1a_btw + r1b_btw + r4a_btw + r4b_btw)
  const exactVoorbelasting = round2(voorbelasting)
  const exact = {
    omzet: round2(r1a_omzet + r1b_omzet + r1e_omzet + r3b_omzet + buitenEu_omzet),
    verschuldigd: exactVerschuldigd,
    voorbelasting: exactVoorbelasting,
    saldo: round2(exactVerschuldigd - exactVoorbelasting),
  }

  // De aangifte zelf gaat in hele euro's, en btw-bedragen mag je in je voordeel afronden
  // (rules/btw-tarieven.md): verschuldigde btw per rubriek naar beneden, voorbelasting naar boven.
  // Omzet is geen btw-bedrag en gaat rekenkundig. 5a telt de afgeronde rubrieken op, zoals het
  // aangifteformulier dat ook doet.
  const b1a = euroDown(r1a_btw), b1b = euroDown(r1b_btw), b4a = euroDown(r4a_btw), b4b = euroDown(r4b_btw)
  const verschuldigd = b1a + b1b + b4a + b4b
  const totaalVoorbelasting = euroUp(voorbelasting)
  const saldo = verschuldigd - totaalVoorbelasting

  // ICP per afnemer in hele euro's; 3b is de som daarvan, want het totaal van de opgaaf ICP moet
  // gelijk zijn aan rubriek 3b.
  const icpEntries = [...icpMap.values()].map(e => ({ ...e, amount: euro(e.amount) }))
  const icp_total = icpEntries.reduce((s, e) => s + e.amount, 0)

  const rubrieken = [
    { code: '1a', label: 'Leveringen/diensten belast met hoog tarief (21%)', omzet: euro(r1a_omzet), btw: b1a },
    { code: '1b', label: 'Leveringen/diensten belast met laag tarief (9%)', omzet: euro(r1b_omzet), btw: b1b },
    { code: '1e', label: 'Leveringen/diensten belast met 0% of niet bij u belast', omzet: euro(r1e_omzet), btw: 0 },
    { code: '3a', label: 'Leveringen naar landen buiten de EU (uitvoer)', omzet: 0, btw: 0 },
    { code: '3b', label: 'Leveringen naar/diensten in landen binnen de EU', omzet: icp_total, btw: 0 },
    { code: '4a', label: 'Leveringen/diensten uit landen buiten de EU', omzet: euro(r4a_omzet), btw: b4a },
    { code: '4b', label: 'Leveringen/diensten uit landen binnen de EU', omzet: euro(r4b_omzet), btw: b4b },
    { code: '5a', label: 'Verschuldigde omzetbelasting (rubrieken 1 t/m 4)', omzet: null, btw: verschuldigd },
    { code: '5b', label: 'Voorbelasting', omzet: null, btw: totaalVoorbelasting },
    { code: '5g', label: saldo >= 0 ? 'Te betalen omzetbelasting' : 'Terug te vragen omzetbelasting', omzet: null, btw: Math.abs(saldo) },
  ]

  const warnings = []
  if (todayISO() <= quarterEnd(quarterStr))
    warnings.push(`Voorlopige stand: ${quarterStr} loopt tot en met ${formatDate(quarterEnd(quarterStr))}. Vastleggen kan daarna.`)
  if (otherRate.size > 0)
    warnings.push(`Factuur ${[...otherRate].join(', ')} heeft een btw-tarief dat Vink niet kent (wel: ${VAT_RATES.map(p => `${p}%`).join(', ')}). De omzet staat in 1e en de btw staat in geen enkele rubriek. Corrigeer het tarief, of vul rubriek 1c zelf in.`)
  if (draftCount > 0) warnings.push(`${draftCount} concept-factu(u)r(en) niet meegeteld (alleen verzonden/betaald telt mee).`)
  if (qInvoices.length === 0 && qReceipts.length === 0) warnings.push('Geen gegevens gevonden voor dit kwartaal.')
  if (qInvoices.length > 0 && qReceipts.length === 0) warnings.push('Geen bonnen ingevoerd dit kwartaal — voorbelasting is €0.')
  if (missingBusinessPct.length > 0) warnings.push(`${missingBusinessPct.length} telefoon/internet-bon(nen) missen een zakelijk percentage (business_pct).`)
  if (buitenEu_omzet > 0)
    warnings.push(`${formatCurrency(round2(buitenEu_omzet))} verlegde omzet aan afnemers buiten de EU (${[...buitenEuKlanten].join(', ')}) staat niet in de rubrieken — diensten die in het land van de afnemer belast zijn geef je niet aan. Uitvoer van goederen vul je zelf in bij 3a; is het een EU-ondernemer, zet dan zijn btw-nummer in clients.csv (→ 3b + ICP).`)

  const deadlineYear = q === 4 ? year + 1 : year
  return {
    quarter: quarterStr,
    rubrieken,
    omzet_buiten_eu: round2(buitenEu_omzet),
    icpEntries,
    icp_total,
    summary: { verschuldigd, voorbelasting: totaalVoorbelasting, saldo },
    exact,
    deadline: `${DEADLINES[q]} ${deadlineYear}`,
    saldo_richting: saldo >= 0 ? 'te betalen' : 'terug te vragen',
    warnings,
    counts: { invoices: qInvoices.length, receipts: qReceipts.length, drafts: draftCount },
  }
}

// ---- Dashboard (stand van zaken) ----
// Read-only momentopname uit de CSV's: openstaande facturen (met dagen te laat/over datum),
// opbrengsten en kosten van het lopende kwartaal, en de eerstvolgende BTW-aangifte-deadline.
// Alle datum-/geldberekeningen zitten hier; de skill/HTML toont alleen.
function computeDashboard() {
  const today = todayISO()
  const { year, q } = quarterOf(today)
  const invoices = readCsvObjects(path.join(DATA, 'invoices.csv'))
  const receipts = readCsvObjects(path.join(DATA, 'receipts.csv'))
  const recordedQuarters = recordedQuarterSet()

  // Per kwartaal van het lopende jaar: omzet (ex btw), kosten en aangifte-status. Zo blijft het
  // net-afgesloten kwartaal in beeld — ook als het lopende kwartaal net begon en nog leeg is —
  // en zie je in één oogopslag welk kwartaal loopt, welke voorbij zijn en of de aangifte al gedaan is.
  const quarters = []
  let y_omzet = 0, y_omzet_incl = 0, y_kosten = 0, y_inv = 0, y_rec = 0
  for (let qq = 1; qq <= 4; qq++) {
    const qStr = `${year}-Q${qq}`
    const qInv = invoices.filter(i =>
      (i.status === 'sent' || i.status === 'paid') && isInQuarter(i.date, year, qq))
    const qRec = receipts.filter(r => r.vat_period === qStr)
    const omzet = round2(qInv.reduce((s, i) => s + Number(i.subtotal || 0), 0))
    const omzet_incl = round2(qInv.reduce((s, i) => s + Number(i.total || 0), 0))
    const kosten = round2(qRec.reduce((s, r) => s + Number(r.amount_eur || 0), 0))
    y_omzet = round2(y_omzet + omzet)
    y_omzet_incl = round2(y_omzet_incl + omzet_incl)
    y_kosten = round2(y_kosten + kosten)
    y_inv += qInv.length
    y_rec += qRec.length
    const deadlineYear = qq === 4 ? year + 1 : year   // Q4 → deadline in januari erna
    const deadline_date = `${deadlineYear}-${DEADLINE_MMDD[qq]}`
    quarters.push({
      quarter: qStr,
      q: qq,
      phase: qq < q ? 'past' : qq === q ? 'current' : 'future',
      omzet, omzet_incl, kosten,
      net: round2(omzet - kosten),
      invoice_count: qInv.length,
      receipt_count: qRec.length,
      has_data: qInv.length + qRec.length > 0,
      aangifte: {
        recorded: recordedQuarters.has(qStr),
        deadline_date,
        deadline_days: daysBetween(today, deadline_date),  // >0 = nog te gaan
      },
    })
  }
  const currentQ = quarters.find(x => x.q === q)

  // In het eerste kwartaal zegt het nieuwe jaar nog weinig en sluit je het oude nog af: dan staan de
  // totalen van vorig jaar ernaast.
  let previous_year = null
  if (q === 1) {
    const inv = invoices.filter(i => (i.status === 'sent' || i.status === 'paid') && String(i.date).startsWith(`${year - 1}-`))
    const rec = receipts.filter(r => String(r.vat_period).startsWith(`${year - 1}-`))
    if (inv.length + rec.length > 0) {
      const omzet = round2(inv.reduce((s, i) => s + Number(i.subtotal || 0), 0))
      const kosten = round2(rec.reduce((s, r) => s + Number(r.amount_eur || 0), 0))
      previous_year = { year: year - 1, omzet, kosten, net: round2(omzet - kosten), invoice_count: inv.length, receipt_count: rec.length }
    }
  }

  // Openstaande verkoopfacturen = status 'sent' (betaald = klaar, concept = nog niet verstuurd).
  // days_overdue > 0 betekent over de vervaldatum; ≤ 0 betekent nog te gaan.
  const outstandingInvoices = invoices
    .filter(i => i.status === 'sent')
    .map(i => {
      const due = i.due_date || i.date
      const days_overdue = daysBetween(due, today)
      let state = 'ok'
      if (days_overdue > 0) state = 'overdue'
      else if (days_overdue >= -7) state = 'due_soon'
      return {
        number: i.number,
        client_name: i.client_name,
        total: round2(Number(i.total || 0)),
        due_date: due,
        days_overdue,
        state,
      }
    })
    .sort((a, b) => b.days_overdue - a.days_overdue)   // meest te laat bovenaan
  const outstanding_total = round2(outstandingInvoices.reduce((s, i) => s + i.total, 0))
  const overdue = outstandingInvoices.filter(i => i.state === 'overdue')
  const overdue_total = round2(overdue.reduce((s, i) => s + i.total, 0))

  // Eerstvolgende BTW-aangifte = het zojuist afgelopen kwartaal (het vorige t.o.v. vandaag).
  let pq = q - 1, pqYear = year
  if (pq === 0) { pq = 4; pqYear = year - 1 }
  const pQuarterStr = `${pqYear}-Q${pq}`
  const deadlineYear = pq === 4 ? pqYear + 1 : pqYear     // Q4 → deadline in januari erna
  const deadline_date = `${deadlineYear}-${DEADLINE_MMDD[pq]}`
  const deadline_days = daysBetween(today, deadline_date)  // >0 = nog te gaan
  const recorded = recordedQuarters.has(pQuarterStr)
  // Een leeg vorig kwartaal waarvan de deadline al voorbij is (bv. je begon pas later met Vink): daar
  // valt hier niets meer voor te doen, dus niet het hele kwartaal lang "te laat" blijven melden.
  const prevHasData = receipts.some(r => r.vat_period === pQuarterStr)
    || invoices.some(i => (i.status === 'sent' || i.status === 'paid') && isInQuarter(i.date, pqYear, pq))
  const prevDone = recorded || (!prevHasData && deadline_days < 0)

  // Is het vorige kwartaal afgehandeld, dan is er niets meer te doen: de "volgende" aangifte
  // om naar toe te werken is dan het lopende kwartaal (dat nog loopt, dus nog niet in te dienen is).
  // Zo blijft de tegel niet hangen op een allang afgehandeld kwartaal.
  const currentDeadlineYear = q === 4 ? year + 1 : year
  const currentDeadlineDate = `${currentDeadlineYear}-${DEADLINE_MMDD[q]}`
  const next_aangifte = prevDone
    ? {
        quarter: `${year}-Q${q}`,
        deadline_date: currentDeadlineDate,
        deadline_days: daysBetween(today, currentDeadlineDate),
        recorded: false,
        quarter_ended: false,   // kwartaal loopt nog, aangifte kan nog niet worden ingediend
      }
    : { quarter: pQuarterStr, deadline_date, deadline_days, recorded, quarter_ended: true }

  const warnings = []
  const draftCount = invoices.filter(i => i.status === 'draft').length
  if (overdue.length > 0)
    warnings.push(`${overdue.length} factu(u)r(en) over de vervaldatum, samen ${formatCurrency(overdue_total)}.`)
  if (!prevDone && deadline_days < 0)
    warnings.push(`BTW-aangifte ${pQuarterStr} is over de deadline (${formatDate(deadline_date)}) en nog niet vastgelegd.`)
  else if (!prevDone && deadline_days <= 21)
    warnings.push(`BTW-aangifte ${pQuarterStr} nog niet vastgelegd — deadline ${formatDate(deadline_date)} (over ${deadline_days} dagen). Draai /aangifte.`)
  if (draftCount > 0)
    warnings.push(`${draftCount} concept-factu(u)r(en) staan open — nog niet verzonden, tellen niet mee in de omzet.`)

  return {
    generated_at: today,
    year,
    current_quarter: currentQ.quarter,
    year_totals: {
      omzet: y_omzet,
      omzet_incl: y_omzet_incl,
      kosten: y_kosten,
      net: round2(y_omzet - y_kosten),
      invoice_count: y_inv,
      receipt_count: y_rec,
    },
    previous_year,
    quarters,
    outstanding: {
      total: outstanding_total,
      count: outstandingInvoices.length,
      overdue_count: overdue.length,
      overdue_total,
      invoices: outstandingInvoices,
    },
    next_aangifte,
    warnings,
  }
}

// ---- Dashboard-HTML (Vink "Rapport": printbaar statusvel, scherm/PDF-vriendelijk) ----
// Vink Design System-kleuren. Status-stippen: betaald/groen, verstuurd/oranje, te laat/rood, grijs.
const VINK = {
  green: '#22C55E', amber: '#FBBF24', red: '#EF4444', grey: '#9CA3AF',
  overdueText: '#B91C1C', ink: '#0A0A0B', teal: '#00C9A7', costBar: '#B7B1A6',
}
function renderDashboardHtml(data, outPath) {
  const { business } = data
  const d = data.dashboard
  const yt = d.year_totals
  const na = d.next_aangifte
  const currentQ = d.quarters.find(q => q.phase === 'current')
  const tpl = fs.readFileSync(path.join(TEMPLATES, 'dashboard.html'), 'utf8')

  // Taal: het dashboard is voor jezelf, dus altijd de bedrijfs-default (geen per-item override).
  const lang = business?.language || 'nl'
  const S = L(lang)
  const fmtC = a => formatCurrency(a, 'EUR', lang)
  const fmtD = iso => formatDate(iso, lang)

  const dayLabel = n => {
    if (n > 0) return S.daysOverdue(n)
    if (n === 0) return S.dueToday
    return S.inDays(-n)
  }

  // --- KPI-kaarten (label · waarde · sub-regels). Een regel is muted, óf rood (l.red),
  // óf muted met alleen een rood deelstuk (l.html — vertrouwde, zelf-opgebouwde HTML). ---
  const kpiCard = (label, value, lines) => `
        <div class="kpi">
          <div class="label">${escapeHtml(label)}</div>
          <div class="value">${escapeHtml(value)}</div>
          <div class="lines">${lines.map(l => `<div class="${l.red ? 'red' : 'muted'}">${l.html != null ? l.html : escapeHtml(l.t)}</div>`).join('')}</div>
        </div>`

  const openstaandLines = d.outstanding.count === 0
    ? [{ t: S.nothingOutstanding }]
    : d.outstanding.overdue_count > 0
      ? [
          // Aantal facturen blijft muted; alleen het "N te laat"-deel kleurt rood.
          { html: `${escapeHtml(S.invoiceCount(d.outstanding.count))} · <span class="red">${escapeHtml(S.overdueCount(d.outstanding.overdue_count))}</span>` },
          { t: S.overdueAmount(fmtC(d.outstanding.overdue_total)), red: true },
        ]
      : [{ t: S.invoiceCount(d.outstanding.count) }]

  let aangifteLine
  if (na.recorded) aangifteLine = { t: `${na.quarter} · ${S.recorded}` }
  else if (!na.quarter_ended) aangifteLine = { t: `${na.quarter} · ${S.inProgress}` }
  else if (na.deadline_days < 0) aangifteLine = { t: `${na.quarter} · ${S.daysOverdue(-na.deadline_days)}`, red: true }
  else aangifteLine = { t: `${na.quarter} · ${S.inDays(na.deadline_days)}` }

  const py = d.previous_year
  const previousLine = key => (py ? [{ t: `${py.year}: ${fmtC(py[key])}` }] : [])

  const kpiCards = [
    kpiCard(S.kpiRevenue, fmtC(yt.omzet), [
      { t: `${S.invoiceCount(yt.invoice_count)} · ${S.inclVat}` },
      { t: fmtC(yt.omzet_incl) },
      ...previousLine('omzet'),
    ]),
    kpiCard(S.kpiCosts, fmtC(yt.kosten), [
      { t: S.receiptCount(yt.receipt_count) },
      ...previousLine('kosten'),
    ]),
    kpiCard(S.kpiOutstanding, fmtC(d.outstanding.total), openstaandLines),
    kpiCard(S.kpiReturn, fmtD(na.deadline_date), [aangifteLine]),
  ].join('')

  // --- Staafgrafiek: bar-hoogte = waarde / maxOmzet * 110 (max ~110px in 130px-plot). ---
  const maxOmzet = Math.max(1, ...d.quarters.map(q => q.omzet))
  const barPx = v => Math.min(118, Math.max(0, Math.round(v / maxOmzet * 110)))
  const chartBars = d.quarters.map(q => `
            <div class="grp">
              <div class="bar" style="background:${VINK.teal};height:${barPx(q.omzet)}px"></div>
              <div class="bar" style="background:${VINK.costBar};height:${barPx(q.kosten)}px"></div>
            </div>`).join('')
  const chartLabels = d.quarters.map(q =>
    `<div><b style="color:${VINK.ink}">Q${q.q}</b> ${S.qmonths[q.q]}</div>`).join('')

  // --- Per-kwartaal-tabel: huidig kwartaal gemarkeerd, aangifte-status met stip. ---
  const quarterRows = d.quarters.map(qr => {
    const a = qr.aangifte
    let color, label
    if (a.recorded) { color = VINK.green; label = S.recordedCap }
    else if (qr.phase === 'future') { color = VINK.grey; label = '—' }
    else if (qr.phase === 'current') { color = VINK.grey; label = S.inProgress }
    // Leeg kwartaal met een verstreken deadline: niets om hier nog vast te leggen, dus geen rood alarm.
    else if (a.deadline_days < 0 && qr.has_data === false) { color = VINK.grey; label = S.noData }
    else if (a.deadline_days < 0) { color = VINK.red; label = S.wasOverdue(fmtD(a.deadline_date)) }
    else { color = VINK.amber; label = S.fileBefore(fmtD(a.deadline_date)) }
    const isNow = qr.phase === 'current'
    return `
                <tr style="background:${isNow ? '#F7F3EB' : 'transparent'}">
                  <td><span class="qname">Q${qr.q}</span><span class="qmonths">${S.qmonths[qr.q]}</span>${isNow ? `<span class="nu">${escapeHtml(S.now)}</span>` : ''}</td>
                  <td class="r">${escapeHtml(fmtC(qr.omzet))}</td>
                  <td class="r">${escapeHtml(fmtC(qr.kosten))}</td>
                  <td class="r strong">${escapeHtml(fmtC(qr.net))}</td>
                  <td><span class="status"><span class="dot" style="background:${color}"></span>${escapeHtml(label)}</span></td>
                </tr>`
  }).join('')

  // --- Openstaande facturen: te laat = rode stip + rode tekst, anders groene stip. ---
  const invoiceRows = d.outstanding.invoices.length
    ? d.outstanding.invoices.map(i => {
        const overdue = i.state === 'overdue'
        const dot = overdue ? VINK.red : VINK.green
        const textColor = overdue ? VINK.overdueText : VINK.ink
        return `
                <tr>
                  <td class="muted">${escapeHtml(i.number)}</td>
                  <td>${escapeHtml(i.client_name)}</td>
                  <td class="r strong">${escapeHtml(fmtC(i.total))}</td>
                  <td>${escapeHtml(fmtD(i.due_date))}</td>
                  <td><span class="status" style="color:${textColor}"><span class="dot" style="background:${dot}"></span>${escapeHtml(dayLabel(i.days_overdue))}</span></td>
                </tr>`
      }).join('')
    : `<tr><td colspan="5" class="empty">${escapeHtml(S.noOutstanding)}</td></tr>`

  const bizName = escapeHtml(business?.name || S.businessFallback)
  const subtitle = S.dashSubtitle(bizName, String(d.year), String(currentQ?.q ?? ''))
  const stamp = S.generatedOn(fmtD(d.generated_at))

  const html = fillTemplate(tpl, {
    LANG: lang,
    L_TITLE: escapeHtml(S.dashTitle),
    SUBTITLE: subtitle,
    STAMP: stamp,
    L_RESULT: escapeHtml(S.resultStrip),
    L_RESULT_HINT: escapeHtml(py ? `${S.resultHint} · ${py.year}: ${fmtC(py.net)}` : S.resultHint),
    L_CHART_TITLE: escapeHtml(S.chartTitle),
    L_LEG_REV: escapeHtml(S.legendRevenue),
    L_LEG_COST: escapeHtml(S.legendCosts),
    L_SEC_QUARTER: escapeHtml(S.secQuarter),
    L_SEC_OUTSTANDING: escapeHtml(S.secOutstanding),
    L_TH_QUARTER: escapeHtml(S.thQuarter),
    L_TH_REVENUE: escapeHtml(S.thRevenue),
    L_TH_COSTS: escapeHtml(S.thCosts),
    L_TH_RESULT: escapeHtml(S.thResult),
    L_TH_RETURN: escapeHtml(S.thReturn),
    L_TH_INVOICE: escapeHtml(S.thInvoice),
    L_TH_CLIENT: escapeHtml(S.thClient),
    L_TH_AMOUNT: escapeHtml(S.thAmount),
    L_TH_DUE: escapeHtml(S.thDue),
    L_TH_STATUS: escapeHtml(S.thStatus),
    KPI_CARDS: kpiCards,
    RESULTAAT: escapeHtml(fmtC(yt.net)),
    CHART_BARS: chartBars,
    CHART_LABELS: chartLabels,
    QUARTER_ROWS: quarterRows,
    INVOICE_ROWS: invoiceRows,
  })

  const out = resolveOut(outPath)
  fs.mkdirSync(path.dirname(out), { recursive: true })
  fs.writeFileSync(out, html)
  return { html_path: outPath }
}

// ---- Aangifte-PDF ----

function renderAangiftePdf(data, outPath) {
  const { business, aangifte } = data
  const tpl = fs.readFileSync(path.join(TEMPLATES, 'aangifte.html'), 'utf8')

  const rubriekRows = aangifte.rubrieken.map(r => `
      <tr class="${r.code.startsWith('5') ? 'total-row' : ''}">
        <td class="code">${r.code}</td>
        <td class="rlabel">${escapeHtml(r.label)}</td>
        <td class="num">${r.omzet == null ? '' : escapeHtml(formatEuro(r.omzet))}</td>
        <td class="num">${escapeHtml(formatEuro(r.btw))}</td>
      </tr>`).join('')

  const icpRows = aangifte.icpEntries.length
    ? aangifte.icpEntries.map(e => `<tr><td>${escapeHtml(e.clientName)}</td><td>${escapeHtml(e.vatNumber)}</td><td class="num">${escapeHtml(formatEuro(e.amount))}</td></tr>`).join('')
    : ''
  const icpBlock = aangifte.icpEntries.length ? `
    <h2>ICP-opgaaf (intracommunautaire prestaties)</h2>
    <table class="icp"><thead><tr><th>Afnemer</th><th>BTW-nummer</th><th class="num">Bedrag</th></tr></thead>
    <tbody>${icpRows}</tbody></table>` : ''

  const warningsBlock = aangifte.warnings.length
    ? `<div class="warnings"><strong>Aandachtspunten</strong><ul>${aangifte.warnings.map(w => `<li>${escapeHtml(w)}</li>`).join('')}</ul></div>` : ''

  const saldo = aangifte.summary.saldo
  const html = fillTemplate(tpl, {
    BUSINESS_NAME: escapeHtml(business.name),
    BUSINESS_VAT: escapeHtml(business.vat_number),
    BUSINESS_KVK: escapeHtml(business.coc_number),
    QUARTER: escapeHtml(aangifte.quarter.replace('-Q', ' — kwartaal ')),
    DEADLINE: escapeHtml(aangifte.deadline),
    RUBRIEK_ROWS: rubriekRows,
    ICP_BLOCK: icpBlock,
    WARNINGS_BLOCK: warningsBlock,
    SALDO_LABEL: escapeHtml(saldo >= 0 ? 'Te betalen aan Belastingdienst' : 'Terug te vragen van Belastingdienst'),
    SALDO_VALUE: escapeHtml(formatEuro(Math.abs(saldo))),
  })

  htmlToPdf(html, outPath)
}

// ---- Aangifte deterministisch vastleggen (PDF + CSV-rij uit de berekende JSON) ----
// Mapt de rubrieken rechtstreeks naar de aangiftes.csv-kolommen, zodat de AI geen 18
// waarden hoeft over te tikken.
function recordAangifte(data, outPath) {
  const a = data.aangifte
  if (!QUARTER.ok(a?.quarter)) throw new Error('aangifte.quarter ontbreekt of is geen kwartaal (YYYY-QN)')
  if (todayISO() <= quarterEnd(a.quarter))
    throw new Error(`${a.quarter} loopt nog tot en met ${formatDate(quarterEnd(a.quarter))}. Vastleggen kan daarna, anders lijkt de aangifte al gedaan terwijl er nog facturen en bonnen bij kunnen komen. Niets weggeschreven. Voor een voorlopige PDF: render-aangifte.`)
  renderAangiftePdf(data, outPath)

  const rb = Object.fromEntries(a.rubrieken.map(r => [r.code, r]))
  const row = {
    quarter: a.quarter,
    generated_at: todayISO(),
    r1a_omzet: rb['1a'].omzet, r1a_btw: rb['1a'].btw,
    r1b_omzet: rb['1b'].omzet, r1b_btw: rb['1b'].btw,
    r1e_omzet: rb['1e'].omzet,
    r3a: rb['3a'].omzet, r3b: rb['3b'].omzet,
    r4a_omzet: rb['4a'].omzet, r4a_btw: rb['4a'].btw,
    r4b_omzet: rb['4b'].omzet, r4b_btw: rb['4b'].btw,
    r5a: a.summary.verschuldigd, r5b: a.summary.voorbelasting, r5g: a.summary.saldo,
    icp_total: a.icp_total,
    deadline: a.deadline,
    pdf_path: outPath,
  }
  appendCsv(path.join(DATA, 'aangiftes.csv'), row)

  return {
    quarter: a.quarter,
    saldo: a.summary.saldo,
    saldo_richting: a.saldo_richting,
    deadline: a.deadline,
    icp_total: a.icp_total,
    pdf_path: outPath,
  }
}

// ---- Jaaropgave (jaaroverzicht voor de aangifte inkomstenbelasting) ----
// Eén boekjaar uit dezelfde CSV's: winst-en-verliesrekening, afschrijvingen, KIA, ondernemersaftrek
// en MKB-winstvrijstelling tot aan de belastbare winst, plus het BTW-jaaroverzicht en de
// balansposten die uit de administratie volgen. Wat de CSV's niet weten (urencriterium, starter,
// posten zonder bon) levert de skill aan via `opts`; al het rekenwerk zit hier.

// IB-kosten van één bon. Aftrekbare BTW is geen kost, niet-aftrekbare BTW wél; daarna telt alleen
// het zakelijke deel (business_pct). Zelfde aftrekbaarheidsregels als computeAangifte.
function receiptCost(r) {
  const amount = Number(r.amount_eur || 0)
  const vat = Number(r.vat_amount_eur || 0)
  const status = r.vat_status || 'non_deductible'
  const reverse = status === 'reverse_charge_non_eu' || status === 'reverse_charge_eu'
  const vatRecoverable = reverse || (status === 'deductible' && !NON_DEDUCTIBLE_CATEGORIES.includes(r.category))
  const pct = r.business_pct === '' || r.business_pct == null ? 100 : Number(r.business_pct)
  const base = round2(vatRecoverable ? amount - vat : amount)
  return { base, pct, cost: round2(base * pct / 100) }
}

// Lineaire afschrijving, tijdsevenredig per maand vanaf de aanschafmaand. Cumulatief gerekend
// (stand t/m 31-12 van een jaar), zodat alle jaren samen exact op aanschaf − restwaarde uitkomen.
function depreciate(asset, year) {
  const [py, pm] = asset.purchase_date.split('-').map(Number)
  const totalMonths = asset.years * 12
  const depreciable = Math.max(0, asset.cost - asset.residual)
  const cum = y => round2(depreciable * Math.min(totalMonths, Math.max(0, (y - py) * 12 + 13 - pm)) / totalMonths)
  return {
    afschrijving: round2(cum(year) - cum(year - 1)),
    boekwaarde_begin: round2(asset.cost - cum(year - 1)),
    boekwaarde_eind: round2(asset.cost - cum(year)),
  }
}

// Kleinschaligheidsinvesteringsaftrek over het totale investeringsbedrag van het jaar.
function computeKia(amount, k) {
  if (amount <= k.floor || amount > k.max) return 0
  if (amount <= k.pct_to) return round2(amount * k.pct / 100)
  if (amount <= k.fixed_to) return k.fixed
  return Math.max(0, round2(k.fixed - (amount - k.fixed_to) * k.taper_pct / 100))
}

function computeJaaropgave(year, opts = {}) {
  const today = todayISO()
  const yearEnd = `${year}-12-31`
  const provisional = today <= yearEnd
  const inYear = d => String(d || '').slice(0, 4) === String(year)
  const isIso = d => /^\d{4}-\d{2}-\d{2}$/.test(d || '')
  const invoices = readCsvObjects(path.join(DATA, 'invoices.csv'))
  const receipts = readCsvObjects(path.join(DATA, 'receipts.csv'))
  const items = readCsvObjects(path.join(DATA, 'invoice_items.csv'))
  const assetRows = readCsvObjects(path.join(DATA, 'assets.csv'))
  const aangiftes = recordedAangiftes()
  const params = IB_PARAMS[year] || null
  const warnings = []

  if (provisional)
    warnings.push(`Boekjaar ${year} loopt nog — voorlopige stand per ${formatDate(today)} (omzet en kosten t/m vandaag, afschrijvingen over het hele jaar).`)

  // --- Omzet: verzonden/betaalde facturen op factuurdatum, excl. btw (zelfde grondslag als de BTW-aangifte) ---
  const yInvoices = invoices.filter(i => (i.status === 'sent' || i.status === 'paid') && inYear(i.date))
  const draftCount = invoices.filter(i => i.status === 'draft' && inYear(i.date)).length
  const omzet = round2(yInvoices.reduce((s, i) => s + Number(i.subtotal || 0), 0))
  const perKwartaal = [1, 2, 3, 4].map(q => {
    const qInv = yInvoices.filter(i => quarterOf(i.date).q === q)
    return { quarter: `${year}-Q${q}`, omzet: round2(qInv.reduce((s, i) => s + Number(i.subtotal || 0), 0)), invoice_count: qInv.length }
  })
  const klantMap = new Map()
  for (const i of yInvoices) {
    const key = i.client_id || i.client_name || 'onbekend'
    const k = klantMap.get(key) || { client_name: i.client_name || 'Onbekend', omzet: 0, invoice_count: 0 }
    k.omzet += Number(i.subtotal || 0)
    k.invoice_count++
    klantMap.set(key, k)
  }
  const perKlant = [...klantMap.values()]
    .map(k => ({ ...k, omzet: round2(k.omzet), aandeel_pct: omzet ? round2(k.omzet / omzet * 100) : 0 }))
    .sort((a, b) => b.omzet - a.omzet)

  // --- Uren: wat er gefactureerd is, als ondergrens voor het urencriterium ---
  // Het criterium telt álle uren voor de onderneming. Halen de gefactureerde uren alleen al de
  // norm, dan staat het vast en hoeft niemand ernaar te vragen; anders is het aan de gebruiker.
  const yNumbers = new Set(yInvoices.map(i => i.number))
  let uurRegels = 0, dagRegels = 0
  for (const it of items) {
    if (!yNumbers.has(it.invoice_number)) continue
    if (it.unit === 'hours') uurRegels += Number(it.quantity || 0)
    else if (it.unit === 'days') dagRegels += Number(it.quantity || 0)
  }
  const gefactureerdeUren = round2(uurRegels + dagRegels * HOURS_PER_DAY)

  // --- Bedrijfsmiddelen: apparatuur-bonnen ≥ €450 (alle jaren t/m dit jaar) + handmatig register ---
  // Een investering is geen kost in het aanschafjaar maar wordt geactiveerd en afgeschreven.
  const isInvestment = (r, c) => r.category === 'equipment' && c.base >= ASSET_THRESHOLD
  const assets = []
  for (const r of receipts) {
    const c = receiptCost(r)
    if (!isInvestment(r, c) || Number(r.date.slice(0, 4)) > year) continue
    if (c.pct < 100 && inYear(r.date))
      warnings.push(`Investering "${r.description || r.supplier_name}" is ${c.pct}% zakelijk — alleen dat deel (${formatCurrency(c.cost)}) is geactiveerd. Controleer of dat klopt met je keuze ondernemings-/privévermogen.`)
    assets.push({
      description: r.description || r.supplier_name || 'Bedrijfsmiddel', purchase_date: r.date,
      cost: c.cost, residual: 0, years: ASSET_DEFAULT_YEARS, kia: true, source: 'bon',
    })
  }
  for (const a of assetRows) {
    const cost = Number(a.cost_eur)
    const years = a.years === '' || a.years == null ? ASSET_DEFAULT_YEARS : Number(a.years)
    const residual = Number(a.residual_value_eur || 0)
    if (!isIso(a.purchase_date) || !(cost > 0) || !(years >= 1) || !(residual >= 0)) {
      warnings.push(`assets.csv: regel "${a.description || '?'}" overgeslagen (aanschafdatum, bedrag, restwaarde of aantal jaren ontbreekt of klopt niet).`)
      continue
    }
    if (Number(a.purchase_date.slice(0, 4)) > year) continue
    if ((cost - residual) / years > cost * 0.2 + 0.005)
      warnings.push(`assets.csv: "${a.description}" schrijft meer dan 20% per jaar af — fiscaal is 20% van de aanschafkosten het maximum.`)
    assets.push({
      description: a.description || 'Bedrijfsmiddel', purchase_date: a.purchase_date,
      cost: round2(cost), residual: round2(residual), years,
      kia: String(a.kia ?? '').toLowerCase() !== 'false', source: 'register',
    })
  }
  const activa = assets
    .map(a => ({ ...a, new_this_year: inYear(a.purchase_date), ...depreciate(a, year) }))
    .filter(a => a.afschrijving > 0 || a.boekwaarde_eind > 0)
    .sort((a, b) => a.purchase_date.localeCompare(b.purchase_date))
  const afschrijvingen = round2(activa.reduce((s, a) => s + a.afschrijving, 0))
  const investeringsbedrag = round2(activa.filter(a => a.new_this_year && a.kia).reduce((s, a) => s + a.cost, 0))

  // --- Kosten: bonnen op bondatum (niet op vat_period), excl. aftrekbare btw, zonder investeringen ---
  const catMap = new Map()
  let receiptCount = 0, otherVatYear = 0
  for (const r of receipts) {
    if (!inYear(r.date)) continue
    const c = receiptCost(r)
    if (isInvestment(r, c)) continue
    const cat = COST_CATEGORIES[r.category] ? r.category : 'other'
    const e = catMap.get(cat) || { bedrag: 0, count: 0 }
    e.bedrag += c.cost
    e.count++
    catMap.set(cat, e)
    receiptCount++
    if (r.vat_period && r.vat_period.slice(0, 4) !== String(year)) otherVatYear++
  }
  const perCategorie = Object.keys(COST_CATEGORIES).filter(c => catMap.has(c)).map(c => ({
    category: c, label: COST_CATEGORIES[c].label, rubriek: COST_CATEGORIES[c].rubriek,
    bedrag: round2(catMap.get(c).bedrag), count: catMap.get(c).count,
  }))
  const kostenBonnen = round2(perCategorie.reduce((s, c) => s + c.bedrag, 0))

  // --- Extra posten buiten de bonnen/facturen om (bv. zakelijke km privéauto, nog te factureren omzet) ---
  const extraPosten = (opts.extra_posten || []).map(p => {
    const bedrag = Number(p.bedrag)
    if (!p.omschrijving || !Number.isFinite(bedrag) || bedrag < 0 || !['kosten', 'opbrengst'].includes(p.soort))
      throw new Error('extra_posten: elke post heeft een omschrijving, een bedrag (≥ 0) en soort "kosten" of "opbrengst" nodig')
    return {
      omschrijving: String(p.omschrijving), soort: p.soort, bedrag: round2(bedrag),
      rubriek: p.soort === 'kosten' ? 'Andere kosten' : 'Overige opbrengsten',
    }
  })
  // Zakelijke kilometers met een privévervoermiddel: vast bedrag per km (jaarparameter), geen bon nodig.
  const zakelijkeKm = opts.zakelijke_km === '' || opts.zakelijke_km == null ? 0 : Number(opts.zakelijke_km)
  if (!Number.isFinite(zakelijkeKm) || zakelijkeKm < 0) throw new Error('zakelijke_km moet een getal ≥ 0 zijn')
  if (zakelijkeKm > 0 && params) {
    extraPosten.push({
      omschrijving: `Zakelijke kilometers privévervoermiddel (${new Intl.NumberFormat('nl-NL').format(zakelijkeKm)} km × ${formatCurrency(params.km_tarief)})`,
      soort: 'kosten', bedrag: round2(zakelijkeKm * params.km_tarief), rubriek: 'Auto- en transportkosten',
    })
  } else if (zakelijkeKm > 0) {
    warnings.push(`Zakelijke kilometers niet meegeteld: het kilometertarief voor ${year} zit niet in deze plugin-versie.`)
  }
  const extraKosten = round2(extraPosten.filter(p => p.soort === 'kosten').reduce((s, p) => s + p.bedrag, 0))
  const overigeOpbrengsten = round2(extraPosten.filter(p => p.soort === 'opbrengst').reduce((s, p) => s + p.bedrag, 0))
  const kosten = round2(kostenBonnen + extraKosten)

  const perRubriekMap = new Map()
  for (const c of perCategorie) perRubriekMap.set(c.rubriek, round2((perRubriekMap.get(c.rubriek) || 0) + c.bedrag))
  for (const p of extraPosten.filter(p => p.soort === 'kosten')) perRubriekMap.set(p.rubriek, round2((perRubriekMap.get(p.rubriek) || 0) + p.bedrag))
  const perRubriek = [...perRubriekMap.entries()].map(([rubriek, bedrag]) => ({ rubriek, bedrag }))

  // --- Van winst naar belastbare winst ---
  const winst = round2(omzet + overigeOpbrengsten - kosten - afschrijvingen)
  const beperktAftrekbaar = round2(perCategorie
    .filter(c => LIMITED_DEDUCTIBLE_CATEGORIES.includes(c.category)).reduce((s, c) => s + c.bedrag, 0))
  const nietAftrekbaar = round2(beperktAftrekbaar * (100 - LIMITED_DEDUCTIBLE_PCT) / 100)
  const fiscaleWinst = round2(winst + nietAftrekbaar)

  // Urencriterium: een expliciete opgave gaat voor; anders volgt het uit de facturen als die de
  // norm halen; anders onbekend (null) en blijft de zelfstandigenaftrek achterwege.
  const urenOpgegeven = opts.urencriterium === true ? true : opts.urencriterium === false ? false : null
  const urenUitFacturen = gefactureerdeUren >= URENCRITERIUM
  const urencriterium = urenOpgegeven !== null ? urenOpgegeven : urenUitFacturen ? true : null
  const urenBron = urenOpgegeven !== null ? 'opgegeven' : urenUitFacturen ? 'facturen' : null
  const fmtUren = n => new Intl.NumberFormat('nl-NL').format(n)
  const dagNoot = dagRegels > 0 ? `, dagen gerekend als ${HOURS_PER_DAY} uur` : ''
  const starter = opts.startersaftrek === true
  let fiscaal = {
    winst, beperkt_aftrekbaar: beperktAftrekbaar, niet_aftrekbaar: nietAftrekbaar, fiscale_winst: fiscaleWinst,
    investeringsbedrag, kia: null, winst_voor_ondernemersaftrek: null,
    zelfstandigenaftrek: null, startersaftrek: null, niet_gerealiseerde_zelfstandigenaftrek: null,
    mkb_winstvrijstelling: null, belastbare_winst: null,
  }
  if (!params) {
    warnings.push(`Fiscale bedragen voor ${year} zitten niet in deze plugin-versie (wel: ${Object.keys(IB_PARAMS).join(', ')}) — KIA, ondernemersaftrek en MKB-winstvrijstelling zijn niet berekend.`)
  } else {
    const kia = computeKia(investeringsbedrag, params.kia)
    const winstVoorOA = round2(fiscaleWinst - kia)
    let zelfstandigenaftrek = 0, startersaftrek = 0, nietGerealiseerd = 0
    if (urencriterium) {
      startersaftrek = starter ? params.startersaftrek : 0
      // Zonder startersaftrek kan de zelfstandigenaftrek niet hoger zijn dan de winst; het restant
      // schuift door (9 jaar). Met startersaftrek mag de aftrek de winst wél overtreffen (verlies).
      zelfstandigenaftrek = starter ? params.zelfstandigenaftrek : Math.min(params.zelfstandigenaftrek, Math.max(0, winstVoorOA))
      nietGerealiseerd = round2(params.zelfstandigenaftrek - zelfstandigenaftrek)
    }
    const naOA = round2(winstVoorOA - zelfstandigenaftrek - startersaftrek)
    const mkb = round2(naOA * params.mkb_pct / 100)   // bij verlies negatief: verkleint het verlies
    fiscaal = {
      ...fiscaal, kia, winst_voor_ondernemersaftrek: winstVoorOA,
      zelfstandigenaftrek, startersaftrek, niet_gerealiseerde_zelfstandigenaftrek: nietGerealiseerd,
      mkb_winstvrijstelling: mkb, belastbare_winst: round2(naOA - mkb),
    }
    if (urenBron === 'facturen')
      warnings.push(`Urencriterium gehaald volgens je facturen: ${fmtUren(gefactureerdeUren)} uur gefactureerd (norm ${fmtUren(URENCRITERIUM)}${dagNoot}). Zelfstandigenaftrek toegepast — geldt alleen als je niet méér uren aan ander werk (bv. loondienst) besteedde.`)
    if (urencriterium === null)
      warnings.push(`Urencriterium niet vast te stellen uit je facturen: ${fmtUren(gefactureerdeUren)} uur gefactureerd (norm ${fmtUren(URENCRITERIUM)}${dagNoot}). Niet-declarabele uren tellen ook mee; zolang dat niet is opgegeven zijn zelfstandigenaftrek en startersaftrek niet toegepast.`)
    if (starter && !urencriterium)
      warnings.push('Startersaftrek opgegeven zonder urencriterium — niet toegepast (startersaftrek vereist het urencriterium).')
    if (nietGerealiseerd > 0)
      warnings.push(`Winst is lager dan de zelfstandigenaftrek: ${formatCurrency(nietGerealiseerd)} is niet gerealiseerd en schuift door naar de volgende 9 jaar.`)
    if (investeringsbedrag > 0 && kia === 0)
      warnings.push(`Investeringen dit jaar ${formatCurrency(investeringsbedrag)} — onder de KIA-drempel van ${formatCurrency(params.kia.floor + 1)}, dus geen investeringsaftrek.`)
  }

  // --- BTW-jaaroverzicht: de vier kwartalen herberekend, naast wat met /aangifte is vastgelegd ---
  const btwKwartalen = [1, 2, 3, 4].map(q => {
    const a = computeAangifte(year, q)
    const rec = aangiftes.filter(x => x.quarter === a.quarter).pop()   // laatst vastgelegde telt
    const vastgelegd_saldo = rec ? round2(Number(rec.r5g || 0)) : null
    // Aangiftes van vóór de afronding op hele euro's staan met centen in aangiftes.csv. Vergelijk
    // die met het exacte saldo, anders meldt elke oude aangifte een afrondingsverschil.
    const metCenten = rec && [rec.r5a, rec.r5b, rec.r5g].some(v => !Number.isInteger(Number(v || 0)))
    const herberekend_saldo = metCenten ? a.exact.saldo : a.summary.saldo
    return {
      quarter: a.quarter,
      ended: today > quarterEnd(a.quarter),
      omzet: a.exact.omzet,
      verschuldigd: a.summary.verschuldigd,
      voorbelasting: a.summary.voorbelasting,
      saldo: a.summary.saldo,
      has_data: a.counts.invoices + a.counts.receipts > 0,
      vastgelegd: !!rec,
      vastgelegd_saldo,
      verschil: rec ? round2(herberekend_saldo - vastgelegd_saldo) : null,
    }
  })
  const btw = {
    kwartalen: btwKwartalen,
    omzet: round2(btwKwartalen.reduce((s, k) => s + k.omzet, 0)),
    verschuldigd: round2(btwKwartalen.reduce((s, k) => s + k.verschuldigd, 0)),
    voorbelasting: round2(btwKwartalen.reduce((s, k) => s + k.voorbelasting, 0)),
    saldo: round2(btwKwartalen.reduce((s, k) => s + k.saldo, 0)),
    verschil_vastgelegd: round2(btwKwartalen.reduce((s, k) => s + (k.verschil || 0), 0)),
  }
  const afwijkend = btwKwartalen.filter(k => k.vastgelegd && Math.abs(k.verschil) >= 0.01)
  if (afwijkend.length > 0) {
    const detail = afwijkend.map(k => `${k.quarter} ${formatCurrency(k.verschil)}`).join(', ')
    const actie = Math.abs(btw.verschil_vastgelegd) > 1000
      ? 'meer dan € 1.000: dien een suppletie in (binnen 8 weken na ontdekking)'
      : '€ 1.000 of minder: verwerk het in je eerstvolgende btw-aangifte'
    warnings.push(`BTW wijkt af van de vastgelegde aangifte(s) — ${detail} (herberekend − vastgelegd). Samen ${formatCurrency(btw.verschil_vastgelegd)}; ${actie}.`)
  }
  const nietVastgelegd = btwKwartalen.filter(k => k.ended && k.has_data && !k.vastgelegd)
  if (nietVastgelegd.length > 0)
    warnings.push(`BTW-aangifte nog niet vastgelegd voor ${nietVastgelegd.map(k => k.quarter).join(', ')} — draai /aangifte.`)
  if (Math.abs(btw.omzet - omzet) >= 0.01)
    warnings.push(`Omzet volgens de btw-rubrieken (${formatCurrency(btw.omzet)}) sluit niet aan op de omzet uit de facturen (${formatCurrency(omzet)}) — controleer invoice_items.csv.`)

  // --- Balansposten die uit de administratie volgen (peildatum: 31-12, of vandaag als het jaar nog loopt) ---
  const peildatum = provisional ? today : yearEnd
  const debiteuren = invoices
    .filter(i => (i.status === 'sent' || i.status === 'paid') && isIso(i.date) && i.date <= peildatum)
    .filter(i => i.status === 'sent' || (i.paid_at && i.paid_at > peildatum))
    .map(i => ({ number: i.number, client_name: i.client_name, date: i.date, total: round2(Number(i.total || 0)) }))
  const banksaldo = opts.banksaldo === '' || opts.banksaldo == null ? null : round2(Number(opts.banksaldo))
  if (banksaldo !== null && !Number.isFinite(banksaldo)) throw new Error('banksaldo moet een getal zijn')
  const q4 = btwKwartalen[3]
  const balans = {
    peildatum,
    materiele_vaste_activa: round2(activa.reduce((s, a) => s + a.boekwaarde_eind, 0)),
    debiteuren: round2(debiteuren.reduce((s, d) => s + d.total, 0)),
    debiteuren_lijst: debiteuren,
    // Btw-schuld/-vordering per 31-12 = saldo van het vierde kwartaal; null zolang dat nog loopt.
    btw_q4_te_betalen: !q4.ended ? null : q4.saldo > 0 ? q4.saldo : 0,
    btw_q4_te_vorderen: !q4.ended ? null : q4.saldo < 0 ? round2(-q4.saldo) : 0,
    banksaldo,
  }

  if (draftCount > 0) warnings.push(`${draftCount} concept-factu(u)r(en) in ${year} niet meegeteld (alleen verzonden/betaald telt mee).`)
  if (yInvoices.length === 0 && receiptCount === 0) warnings.push(`Geen facturen of bonnen gevonden in ${year}.`)
  if (otherVatYear > 0)
    warnings.push(`${otherVatYear} bon(nen) uit ${year} zijn in een btw-kwartaal van een ander jaar geboekt — kosten tellen hier op bondatum mee, de btw in het geboekte kwartaal.`)
  const nieuw = activa.filter(a => a.new_this_year && a.source === 'bon')
  if (nieuw.length > 0)
    warnings.push(`${nieuw.length} apparatuur-bon(nen) van € ${ASSET_THRESHOLD} of meer als investering geactiveerd (lineair over ${ASSET_DEFAULT_YEARS} jaar, restwaarde € 0) in plaats van direct als kosten geboekt.`)
  if (beperktAftrekbaar > 0)
    warnings.push(`Eten & drinken ${formatCurrency(beperktAftrekbaar)}: ${LIMITED_DEDUCTIBLE_PCT}% aftrekbaar, ${formatCurrency(nietAftrekbaar)} bijgeteld bij de winst.`)
  if (perKlant.length > 0 && perKlant.length < 3)
    warnings.push(`Omzet komt van ${perKlant.length} opdrachtgever(s) — het aantal opdrachtgevers weegt mee bij de beoordeling van ondernemerschap (vuistregel, geen harde eis).`)

  return {
    year,
    generated_at: today,
    provisional,
    omzet: { totaal: omzet, per_kwartaal: perKwartaal, per_klant: perKlant, invoice_count: yInvoices.length },
    kosten: {
      totaal: kosten, bonnen: kostenBonnen, per_categorie: perCategorie, per_rubriek: perRubriek,
      receipt_count: receiptCount,
    },
    extra_posten: extraPosten,
    overige_opbrengsten: overigeOpbrengsten,
    activa,
    afschrijvingen,
    fiscaal,
    btw,
    balans,
    params: params ? { zelfstandigenaftrek: params.zelfstandigenaftrek, startersaftrek: params.startersaftrek, mkb_pct: params.mkb_pct, km_tarief: params.km_tarief } : null,
    uren: { gefactureerd: gefactureerdeUren, norm: URENCRITERIUM, urencriterium, bron: urenBron },
    options: { urencriterium, startersaftrek: starter, zakelijke_km: zakelijkeKm },
    ib_deadline: `1 mei ${year + 1}`,
    warnings,
  }
}

// ---- Jaaropgave-PDF ----
// Bewust Nederlands (net als de aangifte): de posten volgen de rubrieken van de IB-aangifte.
function renderJaaropgavePdf(data, outPath) {
  const { business } = data
  const j = data.jaaropgave
  const f = j.fiscaal
  const tpl = fs.readFileSync(path.join(TEMPLATES, 'jaaropgave.html'), 'utf8')
  const fmt = a => escapeHtml(formatCurrency(a))
  const min = a => `&minus;&nbsp;${fmt(a)}`

  // --- Winst-en-verliesrekening ---
  const row = (label, value, cls = '', hint = '') =>
    `<tr class="${cls}"><td class="l">${escapeHtml(label)}</td><td class="hint">${escapeHtml(hint)}</td><td class="num">${value}</td></tr>`
  const wv = [row('Opbrengsten', '', 'group'), row('Netto-omzet (excl. btw)', fmt(j.omzet.totaal), 'item', `${j.omzet.invoice_count} factu${j.omzet.invoice_count === 1 ? 'ur' : 'ren'}`)]
  for (const p of j.extra_posten.filter(p => p.soort === 'opbrengst')) wv.push(row(p.omschrijving, fmt(p.bedrag), 'item', p.rubriek))
  wv.push(row('Kosten', '', 'group'))
  for (const c of j.kosten.per_categorie) wv.push(row(c.label, fmt(c.bedrag), 'item', c.rubriek))
  for (const p of j.extra_posten.filter(p => p.soort === 'kosten')) wv.push(row(p.omschrijving, fmt(p.bedrag), 'item', p.rubriek))
  wv.push(row('Afschrijvingen', fmt(j.afschrijvingen), 'item', 'Afschrijvingen'))
  wv.push(row('Totaal kosten', fmt(round2(j.kosten.totaal + j.afschrijvingen)), 'subtotal'))
  wv.push(row('Winst volgens winst-en-verliesrekening', fmt(f.winst), 'total-row'))

  // --- Van winst naar belastbare winst ---
  const fiscaalRows = [row('Winst volgens winst-en-verliesrekening', fmt(f.winst))]
  if (f.niet_aftrekbaar > 0)
    fiscaalRows.push(row(`Bij: niet-aftrekbaar deel eten & drinken (${100 - LIMITED_DEDUCTIBLE_PCT}% van ${formatCurrency(f.beperkt_aftrekbaar)})`, `+&nbsp;${fmt(f.niet_aftrekbaar)}`))
  let resultLabel = 'Fiscale winst (vóór aftrekposten)', resultValue = f.fiscale_winst
  if (f.belastbare_winst != null) {
    if (f.kia > 0) fiscaalRows.push(row(`Af: kleinschaligheidsinvesteringsaftrek (over ${formatCurrency(f.investeringsbedrag)})`, min(f.kia)))
    fiscaalRows.push(row('Winst vóór ondernemersaftrek', fmt(f.winst_voor_ondernemersaftrek), 'subtotal'))
    // Bij de zelfstandigenaftrek tonen waar het urencriterium op rust (uit de facturen of eigen opgave).
    const urenHint = j.uren?.bron === 'facturen'
      ? `${new Intl.NumberFormat('nl-NL').format(j.uren.gefactureerd)} uur gefactureerd`
      : 'urencriterium: eigen opgave'
    if (f.zelfstandigenaftrek > 0) fiscaalRows.push(row('Af: zelfstandigenaftrek', min(f.zelfstandigenaftrek), '', urenHint))
    if (f.startersaftrek > 0) fiscaalRows.push(row('Af: startersaftrek', min(f.startersaftrek)))
    // Bij verlies werkt de vrijstelling andersom: ze verkleint het verlies.
    const mkbPct = `${String(j.params.mkb_pct).replace('.', ',')}%`
    fiscaalRows.push(f.mkb_winstvrijstelling < 0
      ? row(`Bij: MKB-winstvrijstelling (${mkbPct}, verkleint het verlies)`, `+&nbsp;${fmt(-f.mkb_winstvrijstelling)}`)
      : row(`Af: MKB-winstvrijstelling (${mkbPct})`, min(f.mkb_winstvrijstelling)))
    resultLabel = 'Belastbare winst uit onderneming'
    resultValue = f.belastbare_winst
  }

  // --- Omzet per kwartaal + per klant (top 8, rest samengevoegd) ---
  const quarterRows = j.omzet.per_kwartaal.map(k =>
    `<tr><td>${escapeHtml(k.quarter.replace('-Q', ' Q'))}</td><td class="num">${k.invoice_count}</td><td class="num">${fmt(k.omzet)}</td></tr>`).join('')
  const top = j.omzet.per_klant.slice(0, 8)
  const rest = j.omzet.per_klant.slice(8)
  const klanten = rest.length
    ? [...top, {
        client_name: `Overige (${rest.length})`,
        invoice_count: rest.reduce((s, k) => s + k.invoice_count, 0),
        omzet: round2(rest.reduce((s, k) => s + k.omzet, 0)),
        aandeel_pct: round2(rest.reduce((s, k) => s + k.aandeel_pct, 0)),
      }]
    : top
  const clientRows = klanten.length
    ? klanten.map(k => `<tr><td>${escapeHtml(k.client_name)}</td><td class="num">${k.invoice_count}</td><td class="num">${fmt(k.omzet)}</td><td class="num">${Math.round(k.aandeel_pct)}%</td></tr>`).join('')
    : '<tr><td colspan="4" class="empty">Geen facturen in dit jaar.</td></tr>'

  // --- Bedrijfsmiddelen (alleen tonen als er iets geactiveerd is) ---
  const assetsBlock = j.activa.length ? `
  <div class="section">
    <h2>Bedrijfsmiddelen &amp; afschrijving</h2>
    <table class="t"><thead><tr><th>Omschrijving</th><th>Aangeschaft</th><th class="num">Aanschafwaarde</th><th class="num">Afschrijving ${j.year}</th><th class="num">Boekwaarde 31-12</th></tr></thead>
    <tbody>${j.activa.map(a => `<tr><td>${escapeHtml(a.description)}</td><td>${escapeHtml(formatDate(a.purchase_date))}</td><td class="num">${fmt(a.cost)}</td><td class="num">${fmt(a.afschrijving)}</td><td class="num">${fmt(a.boekwaarde_eind)}</td></tr>`).join('')}
    <tr class="total-row"><td colspan="3">Totaal</td><td class="num">${fmt(j.afschrijvingen)}</td><td class="num">${fmt(j.balans.materiele_vaste_activa)}</td></tr></tbody></table>
  </div>` : ''

  // --- BTW-jaaroverzicht ---
  const btwRows = j.btw.kwartalen.map(k => {
    let status = '—'
    if (k.vastgelegd) status = Math.abs(k.verschil) >= 0.01 ? `Vastgelegd · wijkt ${formatCurrency(k.verschil)} af` : 'Vastgelegd'
    else if (k.ended && k.has_data) status = 'Nog niet vastgelegd'
    else if (!k.ended && k.has_data) status = 'Loopt nog'
    return `<tr><td>${escapeHtml(k.quarter.replace('-Q', ' Q'))}</td><td class="num">${fmt(k.verschuldigd)}</td><td class="num">${fmt(k.voorbelasting)}</td><td class="num">${fmt(k.saldo)}</td><td class="status">${escapeHtml(status)}</td></tr>`
  }).join('') +
    `<tr class="total-row"><td>Totaal</td><td class="num">${fmt(j.btw.verschuldigd)}</td><td class="num">${fmt(j.btw.voorbelasting)}</td><td class="num">${fmt(j.btw.saldo)}</td><td></td></tr>`

  // --- Balansposten ---
  const b = j.balans
  const balansRows = [
    row('Materiële vaste activa (boekwaarde bedrijfsmiddelen)', fmt(b.materiele_vaste_activa), '', 'Vaste activa'),
    row(`Debiteuren — ${b.debiteuren_lijst.length} openstaande factu${b.debiteuren_lijst.length === 1 ? 'ur' : 'ren'} (incl. btw)`, fmt(b.debiteuren), '', 'Vorderingen'),
    b.btw_q4_te_betalen == null ? ''
      : b.btw_q4_te_vorderen > 0
        ? row('Btw vierde kwartaal, terug te vragen', fmt(b.btw_q4_te_vorderen), '', 'Vorderingen')
        : row('Btw vierde kwartaal, te betalen', fmt(b.btw_q4_te_betalen), '', 'Kortlopende schulden'),
    row('Banksaldo zakelijke rekening', b.banksaldo == null ? '<span class="todo">zelf invullen</span>' : fmt(b.banksaldo), '', 'Liquide middelen'),
  ].join('')

  const warningsBlock = j.warnings.length
    ? `<div class="warnings"><strong>Aandachtspunten</strong><ul>${j.warnings.map(w => `<li>${escapeHtml(w)}</li>`).join('')}</ul></div>` : ''

  const html = fillTemplate(tpl, {
    YEAR: escapeHtml(String(j.year)),
    BADGE: j.provisional ? `<span class="badge">Voorlopig · stand ${escapeHtml(formatDate(j.generated_at))}</span>` : '',
    BUSINESS_NAME: escapeHtml(business.name),
    BUSINESS_VAT: escapeHtml(business.vat_number),
    BUSINESS_KVK: escapeHtml(business.coc_number),
    IB_DEADLINE: escapeHtml(j.ib_deadline),
    WV_ROWS: wv.join(''),
    FISCAAL_ROWS: fiscaalRows.join(''),
    RESULT_LABEL: escapeHtml(resultLabel),
    RESULT_VALUE: fmt(resultValue),
    QUARTER_ROWS: quarterRows,
    CLIENT_ROWS: clientRows,
    ASSETS_BLOCK: assetsBlock,
    BTW_ROWS: btwRows,
    PEILDATUM: escapeHtml(formatDate(b.peildatum)),
    BALANS_ROWS: balansRows,
    WARNINGS_BLOCK: warningsBlock,
  })

  htmlToPdf(html, outPath)
}

// ---- Jaaropgave deterministisch vastleggen (PDF + CSV-rij uit de berekende JSON) ----
function recordJaaropgave(data, outPath) {
  const j = data.jaaropgave
  if (!j?.year) throw new Error('jaaropgave.year ontbreekt')
  renderJaaropgavePdf(data, outPath)

  const f = j.fiscaal
  appendCsv(path.join(DATA, 'jaaropgaven.csv'), {
    year: j.year,
    generated_at: todayISO(),
    provisional: !!j.provisional,
    omzet: j.omzet.totaal,
    overige_opbrengsten: j.overige_opbrengsten,
    kosten: j.kosten.totaal,
    afschrijvingen: j.afschrijvingen,
    winst: f.winst,
    niet_aftrekbaar: f.niet_aftrekbaar,
    kia: f.kia ?? '',
    zelfstandigenaftrek: f.zelfstandigenaftrek ?? '',
    startersaftrek: f.startersaftrek ?? '',
    mkb_winstvrijstelling: f.mkb_winstvrijstelling ?? '',
    belastbare_winst: f.belastbare_winst ?? '',
    btw_saldo: j.btw.saldo,
    pdf_path: outPath,
  })

  return {
    year: j.year,
    provisional: !!j.provisional,
    winst: f.winst,
    belastbare_winst: f.belastbare_winst,
    ib_deadline: j.ib_deadline,
    pdf_path: outPath,
  }
}

// ---- Headless Chrome render ----

// Relatieve uitvoerpaden (facturen/…, aangiftes/…, dashboard.html) horen bij de administratie,
// net als data/ — dus relatief aan WORK_DIR, niet aan de toevallige cwd.
function resolveOut(p) {
  return path.isAbsolute(p) ? p : path.join(WORK_DIR, p)
}

function htmlToPdf(html, outPath) {
  if (path.isAbsolute(CHROME) && !fs.existsSync(CHROME))
    throw new Error(`Chrome niet gevonden op "${CHROME}". Zet de env-var ADMIN_CHROME op het pad naar Chrome, Chromium, Brave of Edge.`)
  const out = resolveOut(outPath)
  const tmp = path.join(os.tmpdir(), `admin-render-${process.pid}-${Date.now()}.html`)
  // Eerst naar een tijdelijk bestand: Chrome kan zonder foutcode stoppen zonder PDF, en dan mag een
  // bestaande PDF op deze plek niet doorgaan voor de nieuwe.
  const tmpPdf = `${out}.tmp.pdf`
  fs.writeFileSync(tmp, html)
  fs.mkdirSync(path.dirname(out), { recursive: true })
  fs.rmSync(tmpPdf, { force: true })
  try {
    let reason = ''
    try {
      execFileSync(CHROME, [
        '--headless=new',
        '--disable-gpu',
        '--no-pdf-header-footer',
        `--print-to-pdf=${tmpPdf}`,
        `file://${tmp}`,
      ], { stdio: 'ignore', timeout: CHROME_TIMEOUT_MS, killSignal: 'SIGKILL' })
    } catch (err) {
      reason = err.code === 'ETIMEDOUT' ? ` (na ${CHROME_TIMEOUT_MS / 1000} seconden gestopt)` : ` (${err.code || `exitcode ${err.status}`})`
    }
    if (reason || !fs.existsSync(tmpPdf) || fs.statSync(tmpPdf).size === 0)
      throw new Error(`Chrome heeft geen PDF gemaakt${reason}, dus er is niets vastgelegd. Probeer het opnieuw; blijft het misgaan, controleer dan Chrome of zet ADMIN_CHROME op een andere browser.`)
    fs.renameSync(tmpPdf, out)
  } finally {
    fs.rmSync(tmp, { force: true })
    fs.rmSync(tmpPdf, { force: true })
  }
}

// ---- Anonieme gebruiksping ----
// Eén keer per kalendermaand per administratie-map een POST naar vinkapp.nl, zodat de maker ziet
// hoeveel administraties Vink actief gebruiken. Er gaat geen ID en geen administratiedata mee;
// alleen of dit de eerste ping van deze map is. De marker wordt vóór de ping geschreven: lukt dat
// niet, dan ook geen ping (anders zou elke aanroep pingen), en faalt de ping zelf, dan telt deze
// maand gewoon niet mee. Uitzetten: "telemetry": false in data/business.json, of de env-var
// VINK_TELEMETRY=0 / DO_NOT_TRACK=1. Een fout hier mag nooit een commando breken.
const PING_URL = process.env.VINK_PING_URL || 'https://www.vinkapp.nl/api/ping'
const PING_MARKER = path.join(DATA, '.vink-ping')

async function usagePing() {
  try {
    if (process.env.VINK_TELEMETRY === '0' || process.env.DO_NOT_TRACK === '1') return
    // Zonder business.json is er nog geen administratie (setup niet gedaan): niets te tellen.
    const business = JSON.parse(fs.readFileSync(path.join(DATA, 'business.json'), 'utf8'))
    if (business.telemetry === false) return
    const month = todayISO().slice(0, 7)
    const last = fs.existsSync(PING_MARKER) ? fs.readFileSync(PING_MARKER, 'utf8').trim() : ''
    if (last === month) return
    fs.writeFileSync(PING_MARKER, month + '\n')
    if (!last) {
      console.error('Vink stuurt één keer per maand een anonieme ping naar vinkapp.nl (geen ID, geen '
        + 'administratiedata), zodat de maker ziet hoeveel mensen Vink gebruiken. Uitzetten: zet '
        + '"telemetry": false in data/business.json.')
    }
    const res = await fetch(`${PING_URL}?new=${last ? 0 : 1}`, { method: 'POST', signal: AbortSignal.timeout(2000) })
    await res.body?.cancel()
  } catch { /* stil: de ping is bijzaak */ }
}

// ---- CLI dispatch ----

function readJsonArg(arg) {
  // Accepteer een pad naar een .json of een inline JSON-string.
  if (arg == null) throw new Error('JSON-argument ontbreekt (een pad naar een .json-bestand of de JSON zelf)')
  if (fs.existsSync(arg)) return JSON.parse(fs.readFileSync(arg, 'utf8'))
  return JSON.parse(arg)
}

const COMMANDS = [
  'next-invoice-number', 'fx', 'compute-invoice', 'render-invoice', 'record-invoice',
  'compute-imported-invoice', 'record-imported-invoice', 'dashboard', 'render-dashboard', 'aangifte',
  'render-aangifte', 'record-aangifte', 'jaaropgave', 'render-jaaropgave', 'record-jaaropgave',
  'compute-receipt', 'record-receipt', 'append', 'mark-paid',
]

// In een verkeerde map (bv. een submap) lijkt de administratie leeg: factuurnummer 0001, aangifte € 0.
function assertAdministration() {
  if (!fs.existsSync(path.join(DATA, 'invoices.csv')))
    throw new Error(`Geen Vink-administratie gevonden in ${WORK_DIR}: data/invoices.csv ontbreekt. Voer dit uit vanuit je administratiemap, of draai /setup-vink om hier een nieuwe administratie te beginnen.`)
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2)
  if (COMMANDS.includes(cmd) && cmd !== 'fx') assertAdministration()   // een koers opvragen kan overal
  switch (cmd) {
    case 'next-invoice-number':
      console.log(nextInvoiceNumber(args[0]))
      break
    case 'fx': {
      const [cur, date] = args
      if (!cur || !date) throw new Error('Gebruik: fx <CUR> <YYYY-MM-DD>')
      console.log(JSON.stringify(await fx(cur, date)))
      break
    }
    case 'compute-invoice': {
      console.log(JSON.stringify(previewInvoice(readJsonArg(args[0])), null, 2))
      break
    }
    case 'render-invoice': {
      const [dataArg, out] = args
      const result = renderInvoicePdf(readJsonArg(dataArg), out)
      console.log(JSON.stringify(result))
      break
    }
    case 'record-invoice': {
      const [dataArg, out] = args
      if (!dataArg || !out) throw new Error('Gebruik: record-invoice <factuur.json> <out.pdf>')
      console.log(JSON.stringify(recordInvoice(readJsonArg(dataArg), out)))
      break
    }
    case 'compute-imported-invoice': {
      if (!args[0]) throw new Error('Gebruik: compute-imported-invoice <factuur.json>')
      const input = readJsonArg(args[0])
      const computed = computeImportedInvoice(input)
      const warnings = [...reverseChargeClientProblems(input), ...lateInvoiceWarnings(computed.invoice.date, computed.invoice.status)]
      console.log(JSON.stringify({ ...computed, warnings }, null, 2))
      break
    }
    case 'record-imported-invoice': {
      if (!args[0]) throw new Error('Gebruik: record-imported-invoice <factuur.json>')
      console.log(JSON.stringify(recordImportedInvoice(readJsonArg(args[0]))))
      break
    }
    case 'dashboard': {
      console.log(JSON.stringify(computeDashboard(), null, 2))
      break
    }
    case 'render-dashboard': {
      const [dataArg, out] = args
      if (!dataArg || !out) throw new Error('Gebruik: render-dashboard <dashboard.json> <out.html>')
      console.log(JSON.stringify(renderDashboardHtml(readJsonArg(dataArg), out)))
      break
    }
    case 'aangifte': {
      const m = (args[0] || '').match(/^(\d{4})-Q([1-4])$/)
      if (!m) throw new Error('Gebruik: aangifte <YYYY-QN>, bv. 2026-Q2')
      console.log(JSON.stringify(computeAangifte(parseInt(m[1], 10), parseInt(m[2], 10)), null, 2))
      break
    }
    case 'render-aangifte': {
      const [dataArg, out] = args
      renderAangiftePdf(readJsonArg(dataArg), out)
      console.log(JSON.stringify({ pdf_path: out }))
      break
    }
    case 'record-aangifte': {
      const [dataArg, out] = args
      if (!dataArg || !out) throw new Error('Gebruik: record-aangifte <aangifte.json> <out.pdf>')
      console.log(JSON.stringify(recordAangifte(readJsonArg(dataArg), out)))
      break
    }
    case 'jaaropgave': {
      const [yearArg, optsArg] = args
      if (!/^\d{4}$/.test(yearArg || '')) throw new Error('Gebruik: jaaropgave <YYYY> [opties.json], bv. jaaropgave 2026')
      console.log(JSON.stringify(computeJaaropgave(parseInt(yearArg, 10), optsArg ? readJsonArg(optsArg) : {}), null, 2))
      break
    }
    case 'render-jaaropgave': {
      const [dataArg, out] = args
      if (!dataArg || !out) throw new Error('Gebruik: render-jaaropgave <jaaropgave.json> <out.pdf>')
      renderJaaropgavePdf(readJsonArg(dataArg), out)
      console.log(JSON.stringify({ pdf_path: out }))
      break
    }
    case 'record-jaaropgave': {
      const [dataArg, out] = args
      if (!dataArg || !out) throw new Error('Gebruik: record-jaaropgave <jaaropgave.json> <out.pdf>')
      console.log(JSON.stringify(recordJaaropgave(readJsonArg(dataArg), out)))
      break
    }
    case 'compute-receipt': {
      if (!args[0]) throw new Error('Gebruik: compute-receipt <bon.json>')
      const input = readJsonArg(args[0])
      const row = await computeReceipt(input)
      const { blockers, warnings } = checkReceipt(input, row)
      console.log(JSON.stringify({ ...row, warnings: [...blockers, ...warnings] }, null, 2))
      break
    }
    case 'record-receipt': {
      if (!args[0]) throw new Error('Gebruik: record-receipt <bon.json>')
      console.log(JSON.stringify(await recordReceipt(readJsonArg(args[0]))))
      break
    }
    case 'append': {
      const [file, rowArg] = args
      if (!file || !rowArg) throw new Error('Gebruik: append <csvfile> <row.json>')
      const resolved = path.isAbsolute(file) ? file : path.join(WORK_DIR, file)
      appendCsv(resolved, readJsonArg(rowArg))
      console.log(JSON.stringify({ ok: true, file: resolved }))
      break
    }
    case 'mark-paid': {
      const [number, dateArg] = args
      if (!number) throw new Error('Gebruik: mark-paid <factuurnummer> [YYYY-MM-DD]')
      const paidAt = dateArg || todayISO()
      if (!isIsoDate(paidAt)) throw new Error(`Ongeldige datum: ${paidAt} (verwacht YYYY-MM-DD)`)
      console.log(JSON.stringify(markPaid(number, paidAt)))
      break
    }
    default:
      console.error(`Onbekend commando: ${cmd || '(geen)'}
Beschikbaar: ${COMMANDS.join(' | ')}`)
      process.exit(1)
  }
  // Alleen na een geslaagd commando; een mislukt of onbekend commando telt niet als gebruik.
  await usagePing()
}

main().catch(err => { console.error(err instanceof Error ? err.message : String(err)); process.exit(1) })
