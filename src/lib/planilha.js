// Leitura de planilha de contatos (.xlsx ou .csv) no navegador, sem biblioteca:
// o .xlsx é um zip de XMLs — abre com DecompressionStream e lê a 1ª aba.
// Devolve { contatos: [{ nome, numero }], invalidos, total }.

// ── zip ──────────────────────────────────────────────────────────────────────
async function unzipEntries(buf) {
  const dv = new DataView(buf)
  let eocd = -1
  for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 66000); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) throw new Error('Arquivo .xlsx inválido')
  const count = dv.getUint16(eocd + 10, true)
  let p = dv.getUint32(eocd + 16, true)
  const dec = new TextDecoder()
  const entries = {}
  for (let n = 0; n < count; n++) {
    if (dv.getUint32(p, true) !== 0x02014b50) break
    const method = dv.getUint16(p + 10, true)
    const csize = dv.getUint32(p + 20, true)
    const nameLen = dv.getUint16(p + 28, true)
    const extraLen = dv.getUint16(p + 30, true)
    const commentLen = dv.getUint16(p + 32, true)
    const local = dv.getUint32(p + 42, true)
    const name = dec.decode(new Uint8Array(buf, p + 46, nameLen))
    entries[name] = { method, csize, local }
    p += 46 + nameLen + extraLen + commentLen
  }
  return {
    names: Object.keys(entries),
    async read(name) {
      const e = entries[name]
      if (!e) return null
      const lnl = dv.getUint16(e.local + 26, true)
      const lel = dv.getUint16(e.local + 28, true)
      const data = new Uint8Array(buf, e.local + 30 + lnl + lel, e.csize)
      if (e.method === 0) return dec.decode(data)
      const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))
      return await new Response(stream).text()
    },
  }
}

function colIndex(ref) {
  const letters = (ref || '').replace(/[0-9]/g, '')
  let n = 0
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64)
  return Math.max(0, n - 1)
}

async function readXlsx(buf) {
  const zip = await unzipEntries(buf)
  const parser = new DOMParser()
  const shared = []
  const ss = await zip.read('xl/sharedStrings.xml')
  if (ss) {
    const doc = parser.parseFromString(ss, 'application/xml')
    for (const si of Array.from(doc.getElementsByTagName('si'))) {
      shared.push(Array.from(si.getElementsByTagName('t')).map(t => t.textContent).join(''))
    }
  }
  const sheetName = zip.names.includes('xl/worksheets/sheet1.xml')
    ? 'xl/worksheets/sheet1.xml'
    : zip.names.filter(n => /^xl\/worksheets\/[^/]+\.xml$/.test(n)).sort()[0]
  if (!sheetName) throw new Error('Planilha sem abas')
  const doc = parser.parseFromString(await zip.read(sheetName), 'application/xml')
  const rows = []
  for (const row of Array.from(doc.getElementsByTagName('row'))) {
    const out = []
    for (const c of Array.from(row.getElementsByTagName('c'))) {
      const t = c.getAttribute('t')
      const v = c.getElementsByTagName('v')[0]?.textContent ?? ''
      let val
      if (t === 's') val = shared[Number(v)] ?? ''
      else if (t === 'inlineStr') val = Array.from(c.getElementsByTagName('t')).map(x => x.textContent).join('')
      else if (/e/i.test(v) && !isNaN(Number(v))) val = Number(v).toFixed(0)  // 5.5699E+12 → dígitos
      else val = v
      out[colIndex(c.getAttribute('r'))] = String(val ?? '').trim()
    }
    rows.push(out.map(x => x ?? ''))
  }
  return rows
}

// ── csv ──────────────────────────────────────────────────────────────────────
function readCsv(text) {
  const first = text.split(/\r?\n/)[0] || ''
  const sep = [';', ',', '\t'].sort((a, b) => first.split(b).length - first.split(a).length)[0]
  const rows = []
  let row = [], cell = '', q = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++ }
      else if (ch === '"') q = false
      else cell += ch
    } else if (ch === '"') q = true
    else if (ch === sep) { row.push(cell.trim()); cell = '' }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++
      row.push(cell.trim()); rows.push(row); row = []; cell = ''
    } else cell += ch
  }
  if (cell || row.length) { row.push(cell.trim()); rows.push(row) }
  return rows
}

// ── telefone ─────────────────────────────────────────────────────────────────
// Número pra ENVIO: só dígitos, com 55 no Brasil (mantém o 9 como veio).
// Com "+" (ou 00) na frente já vem com o país; 11 dígitos cujo 3º não é 9 é
// estrangeiro sem "+" (mesma regra do lib/phoneBR) — esses ficam como vieram.
export function numeroParaEnvio(raw) {
  const txt = String(raw || '').replace(/@.*/, '').trim()
  const internacional = /^(\+|00)/.test(txt)
  let d = txt.replace(/\D/g, '')
  if (internacional) d = d.replace(/^00/, '')
  else {
    d = d.replace(/^0+/, '')
    if (d.length === 10 || (d.length === 11 && d[2] === '9')) d = '55' + d
  }
  return d.length >= 11 && d.length <= 15 ? d : ''
}

// ── contatos ─────────────────────────────────────────────────────────────────
const RX_NOME = /nome|name|paciente|cliente|contato/i
const RX_FONE = /tel|cel|fone|phone|whats|n[uú]mero|numero/i

function pickColumns(rows) {
  for (let i = 0; i < Math.min(5, rows.length); i++) {
    const r = rows[i].map(c => String(c || ''))
    const fone = r.findIndex(c => RX_FONE.test(c) && !/\d{6}/.test(c))
    if (fone >= 0) {
      const nome = r.findIndex((c, j) => j !== fone && RX_NOME.test(c) && !/\d{6}/.test(c))
      return { header: i, fone, nome }
    }
  }
  // Sem cabeçalho: telefone = coluna com mais células de 10+ dígitos; nome = coluna com mais letras.
  const cols = Math.max(0, ...rows.map(r => r.length))
  let fone = -1, best = 0
  for (let j = 0; j < cols; j++) {
    const n = rows.filter(r => String(r[j] || '').replace(/\D/g, '').length >= 10).length
    if (n > best) { best = n; fone = j }
  }
  let nome = -1, bestN = 0
  for (let j = 0; j < cols; j++) {
    if (j === fone) continue
    const n = rows.filter(r => /[A-Za-zÀ-ú]{2,}/.test(String(r[j] || ''))).length
    if (n > bestN) { bestN = n; nome = j }
  }
  return { header: -1, fone, nome }
}

export async function lerPlanilhaContatos(file) {
  const isXlsx = /\.xlsx$/i.test(file.name)
  if (/\.xls$/i.test(file.name)) throw new Error('Formato .xls antigo: no Excel, salve como .xlsx ou .csv')
  const rows = isXlsx ? await readXlsx(await file.arrayBuffer()) : readCsv(await file.text())
  const linhas = rows.filter(r => r.some(c => String(c || '').trim()))
  if (!linhas.length) return { contatos: [], invalidos: 0, total: 0 }
  const { header, fone, nome } = pickColumns(linhas)
  if (fone < 0) throw new Error('Não achei uma coluna de telefone na planilha')
  const dados = linhas.slice(header + 1)
  const vistos = new Set()
  const contatos = []
  let invalidos = 0
  for (const r of dados) {
    const numero = numeroParaEnvio(r[fone])
    if (!numero) { invalidos++; continue }
    if (vistos.has(numero)) continue
    vistos.add(numero)
    contatos.push({ numero, nome: nome >= 0 ? (String(r[nome] || '').trim() || null) : null })
  }
  return { contatos, invalidos, total: dados.length }
}
