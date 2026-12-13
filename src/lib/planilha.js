// Leitura de planilha de contatos (.xlsx ou .csv) no navegador, sem biblioteca:
// o .xlsx é um zip de XMLs — abre com DecompressionStream e lê a 1ª aba.
// Devolve { contatos: [{ nome, numero }], invalidos, total }.

import { normalizePhoneDigits } from './phoneBR'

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
// Número no PADRÃO DO SISTEMA (o mesmo do WhatsApp e das Conversas, ver
// lib/phoneBR): só dígitos, BR com 55 e SEM o 9 extra — 556984000001.
// Assim o paciente importado casa com a conversa dele e o envio não erra.
// Com "+" (ou 00) na frente já vem com o país; 11 dígitos cujo 3º não é 9 é
// estrangeiro sem "+" — esses ficam como vieram.
export function numeroParaEnvio(raw) {
  const txt = String(raw || '').replace(/@.*/, '').trim()
  const internacional = /^(\+|00)/.test(txt)
  let d = txt.replace(/\D/g, '')
  if (internacional) d = d.replace(/^00/, '')
  else {
    d = d.replace(/^0+/, '')
    if (d.length === 10 || (d.length === 11 && d[2] === '9')) d = '55' + d
  }
  // celular BR com o 9: 55 + DDD + 9 + 8 dígitos → tira o 9
  if (d.length === 13 && d.startsWith('55') && d[4] === '9') d = '55' + d.slice(2, 4) + d.slice(5)
  return d.length >= 11 && d.length <= 15 ? d : ''
}

// Pra MOSTRAR: +55 (69) 98400-0001 (recoloca o 9 do celular); fixo
// +55 (69) 3421-0000; estrangeiro +<dígitos>.
export function fmtTelefone(d) {
  d = String(d || '').replace(/\D/g, '')
  if (!d) return '—'
  const m = d.match(/^55(\d{2})(\d{8,9})$/)
  if (!m) return '+' + d
  let local = m[2]
  if (local.length === 8 && /[6-9]/.test(local[0])) local = '9' + local
  return `+55 (${m[1]}) ${local.slice(0, -4)}-${local.slice(-4)}`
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

async function lerLinhas(file) {
  const isXlsx = /\.xlsx$/i.test(file.name)
  if (/\.xls$/i.test(file.name)) throw new Error('Formato .xls antigo: no Excel, salve como .xlsx ou .csv')
  const rows = isXlsx ? await readXlsx(await file.arrayBuffer()) : readCsv(await file.text())
  return rows.filter(r => r.some(c => String(c || '').trim()))
}

export async function lerPlanilhaContatos(file) {
  const linhas = await lerLinhas(file)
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

// ── pacientes ────────────────────────────────────────────────────────────────
// Importação na tela Pacientes: nome é obrigatório; telefone, e-mail, CPF,
// nascimento e observações entram se a planilha tiver a coluna.

export const semAcento = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim()

const NAO_E_DO_PACIENTE = /social|mae|pai|respons|emerg|convenio|plano|medic|profission|usuario|atendente|vendedor/

function achaColuna(cab, fortes, fracos, usados) {
  for (const rx of [fortes, fracos]) {
    if (!rx) continue
    const i = cab.findIndex((c, j) => !usados.includes(j) && c && rx.test(c) && !NAO_E_DO_PACIENTE.test(c))
    if (i >= 0) return i
  }
  return -1
}

function colunasPaciente(linhas) {
  for (let i = 0; i < Math.min(5, linhas.length); i++) {
    const cab = linhas[i].map(semAcento)
    if (cab.some(c => /\d{6}/.test(c))) continue
    const usados = []
    const nome = achaColuna(cab, /^(nome( completo| do paciente| do cliente)?|paciente|cliente|name|full name)$/, /nome|paciente|cliente|name/, usados)
    if (nome >= 0) usados.push(nome)
    const fone = achaColuna(cab, /whats|celular|^cel\b/, /tel|fone|phone|numero|contato/, usados)
    if (fone >= 0) usados.push(fone)
    if (nome < 0 && fone < 0) continue
    const email = achaColuna(cab, /e-?mail/, null, usados); if (email >= 0) usados.push(email)
    const cpf = achaColuna(cab, /\bcpf\b/, null, usados); if (cpf >= 0) usados.push(cpf)
    const nasc = achaColuna(cab, /nasc|aniversario|birth/, null, usados); if (nasc >= 0) usados.push(nasc)
    const obs = achaColuna(cab, /obs|nota|anotac|comentario/, null, usados)
    return { header: i, nome, fone, email, cpf, nasc, obs, titulos: linhas[i] }
  }
  // Sem cabeçalho: só nome + telefone, adivinhando pelas células.
  const { fone, nome } = pickColumns(linhas)
  return { header: -1, nome, fone, email: -1, cpf: -1, nasc: -1, obs: -1, titulos: null }
}

// 15/03/1990, 15-03-90, 1990-03-15 ou o número de série de data do Excel.
export function parseDataNascimento(v) {
  const s = String(v || '').trim()
  if (!s) return null
  let y, m, d
  let mt
  if ((mt = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})$/))) {
    d = +mt[1]; m = +mt[2]; y = +mt[3]
    if (y < 100) y += y > (new Date().getFullYear() % 100) ? 1900 : 2000
  } else if ((mt = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/))) {
    y = +mt[1]; m = +mt[2]; d = +mt[3]
  } else if (/^\d{4,5}(\.\d+)?$/.test(s)) {
    const dt = new Date(Date.UTC(1899, 11, 30) + Math.floor(Number(s)) * 86400000)
    y = dt.getUTCFullYear(); m = dt.getUTCMonth() + 1; d = dt.getUTCDate()
  } else return null
  const ok = new Date(Date.UTC(y, m - 1, d))
  if (ok.getUTCFullYear() !== y || ok.getUTCMonth() !== m - 1 || ok.getUTCDate() !== d) return null
  if (y < 1900 || ok > new Date()) return null
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

function limpaCpf(v) {
  const d = String(v || '').replace(/\D/g, '')
  if (d.length < 9 || d.length > 11) return null
  return d.padStart(11, '0') // Excel come o zero da frente
}

// Devolve { pacientes, semNome, telInvalido, repetidos, total, colunas }.
// pacientes: [{ nome, numero|null, email, cpf, birth_date, notes }]
export async function lerPlanilhaPacientes(file) {
  const linhas = await lerLinhas(file)
  const vazio = { pacientes: [], semNome: 0, telInvalido: 0, repetidos: 0, total: 0, colunas: {} }
  if (!linhas.length) return vazio
  const col = colunasPaciente(linhas)
  if (col.nome < 0) throw new Error('Não achei a coluna de nome. Coloque na 1ª linha os títulos, ex.: Nome, Telefone')
  const cel = (r, j) => (j >= 0 ? String(r[j] ?? '').trim() : '')
  const dados = linhas.slice(col.header + 1)
  const vistos = new Set()
  const pacientes = []
  let semNome = 0, telInvalido = 0, repetidos = 0
  for (const r of dados) {
    const nome = cel(r, col.nome).replace(/\s+/g, ' ')
    if (!nome || !/[A-Za-zÀ-ú]/.test(nome)) { semNome++; continue }
    const foneBruto = cel(r, col.fone)
    let numero = foneBruto ? numeroParaEnvio(foneBruto) : ''
    if (foneBruto && !numero) telInvalido++
    const cpf = limpaCpf(cel(r, col.cpf))
    const chave = numero ? 'f' + normalizePhoneDigits(numero) : (cpf ? 'c' + cpf : 'n' + semAcento(nome))
    if (vistos.has(chave)) { repetidos++; continue }
    vistos.add(chave)
    const email = cel(r, col.email).toLowerCase()
    pacientes.push({
      nome,
      numero: numero || null,
      email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null,
      cpf,
      birth_date: parseDataNascimento(cel(r, col.nasc)),
      notes: cel(r, col.obs) || null,
    })
  }
  const t = j => (j >= 0 ? (col.titulos ? String(col.titulos[j] || '').trim() : `coluna ${j + 1}`) : null)
  return {
    pacientes, semNome, telInvalido, repetidos, total: dados.length,
    colunas: { nome: t(col.nome), telefone: t(col.fone), email: t(col.email), cpf: t(col.cpf), nascimento: t(col.nasc), observacoes: t(col.obs) },
  }
}
