import { useState, useEffect, useRef, useCallback, lazy, Suspense } from 'react'
import { createPortal } from 'react-dom'
// Carregado sob demanda: o bundle do emoji-picker (~300KB) só baixa ao abrir o picker.
const EmojiPicker = lazy(() => import('emoji-picker-react'))
import { useNavigate, useSearchParams } from 'react-router-dom'
import { useAuth } from '../../context/AuthContext'
import { supabase } from '../../lib/supabase'
import { isModuleOn } from '../../lib/planLimits'
import { numeroParaEnvio } from '../../lib/planilha'
import { fetchConversaContatos } from '../../lib/queries'
import { detectSendError, isN8nInfraNoise } from '../../lib/sendStatus'
import { normalizePhoneDigits, isForeign11 } from '../../lib/phoneBR'
import { MessageSquare, Bot, User, PhoneCall, CheckCircle2, X, Send, Headset, Sparkles, Inbox, UserCheck, Archive, Mic, Square, Trash2, Paperclip, FileText, Image as ImageIcon, Calendar, UserPlus, BookUser, Lock, ArrowRightLeft, ChevronLeft, Pencil, Film, Mail, MailOpen, AlertCircle, Plus, Reply, Search, MapPin, ExternalLink, LocateFixed, Kanban, Check, CheckCheck, MoreHorizontal, ChevronRight, BarChart3, Copy, RotateCw, Star } from 'lucide-react'
import { useContactTags, TagPicker, TagList, TagFilter, stripPhoneSuffix, buildTagFilter } from '../../components/Tags'
import QuickMessages from '../../components/QuickMessages'
import ConfirmModal from '../../components/ConfirmModal'
import ImageLightbox from '../../components/ImageLightbox'
import LazyMedia, { announcesMediaKind } from '../../components/LazyMedia'
import './Company.css'

const CONV_TABLE = 'mensagens_geral'

// Busca TODAS as linhas de uma tabela por instância, paginando. O Supabase corta
// em 1000 linhas por padrão — clínicas grandes passam disso (ex.: conversas
// finalizadas). Sem paginar, a finalizada recente ficava fora da janela e a
// conversa "voltava pra recepção" (parecia não-finalizada).
async function fetchAllByInstance(table, columns, orderCol, inst) {
  const all = []
  const PAGE = 1000
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase.from(table).select(columns)
      .eq('instancia', inst).order(orderCol, { ascending: true })
      .range(from, from + PAGE - 1)
    if (error || !data || data.length === 0) break
    all.push(...data)
    if (data.length < PAGE) break
  }
  return all
}

// Colunas do thread SEM o base64 (mídia baixada sob demanda, on-view) — corta egress.
const MSG_COLS = 'id, nome, instancia, numero, mensagem, "horaLastMessage", type, created_at, id_mensagem, aplicativo, recipient_id, idgrupo, nomegrupo, apagada, quoted_id_mensagem, quoted_text, contact_card, location, reaction, poll_name, poll_options, poll_votes, poll_kind, poll_selectable_count, poll_appointment_id, delivered_at, read_at, send_error_at, tem_midia'

function formatPhone(val) {
  return (val || '').replace(/@.*$/, '')
}

function getMessageContent(row) {
  return (row.mensagem || '').replace(/^\*[^*]+\*:\n/, '').trim()
}

function getMessageType(row) { return (row.type || 'human').toLowerCase() }

function parseTimestamp(val) {
  if (!val) return null
  if (/^\d{2}\/\d{2}\/\d{4}/.test(val)) {
    const [date, time] = val.split(' ')
    const [d, m, y] = date.split('/')
    return new Date(`${y}-${m}-${d}T${time || '00:00:00'}`).toISOString()
  }
  return val
}

// Prioriza created_at (UTC confiável do banco). O horaLastMessage às vezes vem
// gravado em -03:00 (São Paulo) pelo n8n, o que fica 1h errado pra clínicas em
// outro fuso (ex: -04:00 RO/AM). Formatamos sempre a partir do UTC + offset da clínica.
function getTimestamp(row) { return row.created_at || parseTimestamp(row.horaLastMessage) || null }

// ── Contato compartilhado (vCard do WhatsApp) ───────────────────────────────
// Extrai nome + telefone de um vCard. O TEL vem tipo:
//   TEL;type=CELL;waid=556981161007:+55 69 8116-1007
function parseVCard(vcard) {
  const lines = String(vcard || '').split(/\r?\n/)
  let name = '', phone = '', digits = ''
  for (const l of lines) {
    // Aceita FN/TEL com prefixo "itemN." (ex.: iPhone manda "item1.TEL;waid=...:+55...").
    // O regex antigo /^TEL/ não casava nesses → o número não vinha ("sem número").
    if (/(?:^|\.)FN:/i.test(l)) name = l.replace(/^.*?FN:/i, '').trim()
    else if (/(?:^|\.)TEL/i.test(l)) {
      const w = l.match(/waid=(\d+)/i)
      if (w && !digits) digits = w[1]
      const val = l.split(':').slice(1).join(':').trim().replace(/^tel:/i, '')  // valor depois do 1º ":"
      if (val && !phone) phone = val
    }
  }
  if (!digits) digits = (phone || '').replace(/\D/g, '')
  return { name, phone: phone || (digits ? '+' + digits : ''), digits }
}
// Normaliza o contact_card (1 contato ou vários) numa lista { name, phone, digits }
function contactCardsOf(card) {
  if (!card) return []
  const arr = Array.isArray(card) ? card : (Array.isArray(card.contacts) ? card.contacts : [card])
  return arr.map(c => {
    const p = parseVCard(c?.vcard)
    return { name: c?.displayName || p.name || p.phone || 'Contato', phone: p.phone, digits: p.digits }
  }).filter(c => c.digits || c.phone || c.name)
}

// Extrai latitude/longitude de um texto: coordenadas soltas ("-8.76, -63.90")
// ou um link do Google Maps (com @lat,long / q=lat,long / !3d!4d).
function parseLatLng(raw) {
  const s = (raw || '').trim()
  if (!s) return null
  const isValid = (lat, lng) => Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && (lat !== 0 || lng !== 0)
  const tries = [
    /^\s*(-?\d{1,3}(?:\.\d+)?)\s*[, ]\s*(-?\d{1,3}(?:\.\d+)?)\s*$/,  // "lat, long"
    /@(-?\d{1,3}\.\d+),(-?\d{1,3}\.\d+)/,                            // .../@lat,long,17z
    /[?&#](?:q|query|ll|sll|destination|center|daddr)=(-?\d{1,3}\.\d+),\s*(-?\d{1,3}\.\d+)/i,
  ]
  for (const re of tries) {
    const m = s.match(re)
    if (m) { const lat = +m[1], lng = +m[2]; if (isValid(lat, lng)) return { lat, lng } }
  }
  // Formato interno do Google: !3dLAT!4dLONG
  const d3 = s.match(/!3d(-?\d{1,3}\.\d+)/), d4 = s.match(/!4d(-?\d{1,3}\.\d+)/)
  if (d3 && d4) { const lat = +d3[1], lng = +d4[1]; if (isValid(lat, lng)) return { lat, lng } }
  return null
}

// Normaliza o campo location da mensagem → { lat, lng, name, address, url }
function locationOf(loc) {
  if (!loc) return null
  const lat = Number(loc.latitude ?? loc.lat)
  const lng = Number(loc.longitude ?? loc.lng)
  if (!isFinite(lat) || !isFinite(lng) || (lat === 0 && lng === 0)) return null
  return {
    lat, lng,
    name: (loc.name || '').trim(),
    address: (loc.address || '').trim(),
    url: `https://www.google.com/maps?q=${lat},${lng}`,
  }
}

// Extrai o texto de uma opção de enquete — aceita string solta ("Sim") ou o
// formato cru do Evolution/Baileys ({"optionName":"Sim"}).
function pollOptionText(o) {
  if (typeof o === 'string') return o
  return o?.optionName || o?.text || o?.name || ''
}

// Lê {option/optionName/name, votes/voters} de um item de poll_votes (ou de
// um item de poll_options que já venha com o voto embutido, tipo pollUpdates
// cru do Evolution: {name, voters:[...]}) → [texto, contagem] ou null.
function pollVoteEntry(v) {
  const key = pollOptionText(v?.option) || v?.optionName || v?.name
  if (!key) return null
  if (Array.isArray(v?.voters)) return [key, v.voters.length]
  if (v?.votes != null) return [key, Number(v.votes) || 0]
  return null
}

// Normaliza os campos de enquete (poll_name/poll_options/poll_votes) numa
// estrutura pronta pra render: { name, selectableCount, options: [{text, votes}], total }
function pollOf(row) {
  const rawOptions = row?.poll_options
  if (!Array.isArray(rawOptions) || rawOptions.length === 0) return null
  const options = rawOptions.map(pollOptionText).filter(Boolean)
  if (options.length === 0) return null
  // O voto pode vir separado em poll_votes OU embutido direto em cada item
  // de poll_options (quando o n8n grava o pollUpdates ali) — junta as duas.
  const votesByOption = {}
  for (const arr of [row.poll_votes, rawOptions]) {
    if (!Array.isArray(arr)) continue
    for (const v of arr) {
      const entry = pollVoteEntry(v)
      if (entry) votesByOption[entry[0]] = entry[1]
    }
  }
  const opts = options.map(text => ({ text, votes: votesByOption[text] || 0 }))
  const total = opts.reduce((s, o) => s + o.votes, 0)
  return { name: row.poll_name || '', selectableCount: row.poll_selectable_count || 1, options: opts, total }
}

// Offset "-04:00" / "-03:00" → minutos (-240 / -180)
function tzOffsetMinutes(tz) {
  const m = /^([+-])(\d{2}):?(\d{2})$/.exec((tz || '-03:00').trim())
  if (!m) return -180
  return (m[1] === '-' ? -1 : 1) * (parseInt(m[2], 10) * 60 + parseInt(m[3], 10))
}

// ── Canonicalização de número BR (o "9" extra do celular) ───────────────────
// O WhatsApp entrega as mensagens do CLIENTE com o número SEM o 9 extra
// (ex.: 556981117022). Mas quando o atendente abre a conversa pela ficha/agenda,
// o número às vezes vem COM o 9 (5569981117022). Isso "rachava" a conversa em
// duas: as respostas do cliente numa thread e o que o atendente enviava na
// outra — cada usuário via só metade. Canonicalizamos tudo pro MESMO formato
// (sem o 9) pra juntar as duas e casar com o que o WhatsApp entrega.
// Número ESTRANGEIRO (EUA 1+10, Bolívia 591+8, Bélgica 32+9...) também tem 11
// dígitos — antes ganhava "55" na frente e a conversa abria vazia (as mensagens
// estão no número real). Celular BR de 11 díg é DDD + 9 + 8, então só tratamos
// como BR se o 3º dígito for 9 (regra em lib/phoneBR).
function normalizeBRDigits(raw) {
  return normalizePhoneDigits(raw)
}
function canonSession(numero) {
  if (!numero) return numero
  if (String(numero).includes('@g.us')) return numero
  const d = normalizeBRDigits(numero)
  return d ? `${d}@s.whatsapp.net` : numero
}
// Todas as formas do MESMO número que podem existir no banco (com e sem o 9).
function numeroVariants(numero) {
  const out = new Set()
  const bare = String(numero || '').replace(/@.*/, '')
  if (bare) { out.add(bare); out.add(`${bare}@s.whatsapp.net`) }
  const d = normalizeBRDigits(numero)
  if (d) {
    out.add(d); out.add(`${d}@s.whatsapp.net`)
    if (d.length === 12 && d.startsWith('55')) {
      const with9 = '55' + d.slice(2, 4) + '9' + d.slice(4)  // reinsere o 9 extra
      out.add(with9); out.add(`${with9}@s.whatsapp.net`)
    }
    // estrangeiro: inclui a forma antiga com "55" na frente (mensagens já gravadas assim)
    if (isForeign11(d)) { out.add('55' + d); out.add(`55${d}@s.whatsapp.net`) }
  }
  return [...out]
}
// Alterna o 9º dígito do celular BR — usado só como FALLBACK de envio quando
// o Evolution diz "número não existe" (bagunça do nono dígito: DDD que exige o
// 9 recebe normal, mas recusa o envio sem ele). 12 díg (55+DDD+8) ganha o 9;
// 13 díg (55+DDD+9+8) perde o 9. Fora desse padrão BR, devolve null (sem retry).
function brToggle9(numero) {
  const d = String(numero || '').replace(/@.*/, '').replace(/\D/g, '')
  if (!d.startsWith('55')) return null
  if (d.length === 12) return `55${d.slice(2, 4)}9${d.slice(4)}@s.whatsapp.net`
  if (d.length === 13 && d[4] === '9') return `55${d.slice(2, 4)}${d.slice(5)}@s.whatsapp.net`
  return null
}
function sameConversation(a, b) { return canonSession(a) === canonSession(b) }

const INJECTED_PROMPT_RE = /responda em portugu[eê]s|de forma objetiva|solicite\s|n[aã]o informar|indicar que|apresentaremos|breve explica[çc][aã]o|orienta[çc][õo]es gerais|avalia[çc][aã]o pr[eé]-operat/i

const URL_REGEX = /(https?:\/\/[^\s<>"]+|www\.[^\s<>"]+\.[^\s<>"]{2,})/gi

function renderTextWithLinks(text, linkStyle) {
  const parts = text.split(URL_REGEX)
  return parts.map((part, i) => {
    if (URL_REGEX.test(part)) {
      URL_REGEX.lastIndex = 0
      const href = part.startsWith('http') ? part : `https://${part}`
      return <a key={i} href={href} target="_blank" rel="noreferrer noopener" style={linkStyle}>{part}</a>
    }
    return part
  })
}

// Documentos Office modernos (docx/xlsx/pptx) são ZIP (header "PK") — só pelo
// header não dá pra saber qual é, então olhamos os nomes de arquivo dentro do
// ZIP (word/ , xl/ , ppt/) nos primeiros KB decodificados.
function sniffDoc(b64) {
  try {
    const bin = atob(b64.slice(0, 6000))
    if (bin.includes('word/')) return { type: 'doc', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', ext: 'docx', label: 'DOC', color: '#2563EB' }
    if (bin.includes('ppt/'))  return { type: 'doc', mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', ext: 'pptx', label: 'PPT', color: '#EA580C' }
    if (bin.includes('xl/'))   return { type: 'doc', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', ext: 'xlsx', label: 'XLS', color: '#16A34A' }
  } catch {}
  return { type: 'doc', mime: 'application/zip', ext: 'zip', label: 'ARQ', color: '#6B7280' }
}

function detectMedia(b64) {
  if (!b64 || b64.length < 10) return null
  if (b64.startsWith('T2dn')) return { type: 'audio', mime: 'audio/ogg' }
  if (b64.startsWith('//uQ') || b64.startsWith('SUQz')) return { type: 'audio', mime: 'audio/mpeg' }
  if (b64.startsWith('GkXf')) return { type: 'audio', mime: 'audio/webm' }
  if (b64.startsWith('/9j/')) return { type: 'image', mime: 'image/jpeg' }
  if (b64.startsWith('iVBOR')) return { type: 'image', mime: 'image/png' }
  if (b64.startsWith('UklGR')) return { type: 'image', mime: 'image/webp' }
  if (b64.startsWith('R0lGOD')) return { type: 'image', mime: 'image/gif' }
  if (b64.startsWith('JVBERi')) return { type: 'pdf', mime: 'application/pdf' }
  // Office moderno (docx/xlsx/pptx) e ZIP: "PK" => base64 "UEsDB"
  if (b64.startsWith('UEsDB')) return sniffDoc(b64)
  // Office legado (.doc/.xls/.ppt) OLE2 "D0CF11E0" => base64 "0M8R4KG"
  if (b64.startsWith('0M8R4KG')) return { type: 'doc', mime: 'application/msword', ext: 'doc', label: 'DOC', color: '#2563EB' }
  // MP4/MOV/3GP: verifica marcador 'ftyp' no offset 4
  try {
    if (b64.length > 100 && atob(b64.slice(0, 16)).slice(4, 8) === 'ftyp') {
      return { type: 'video', mime: 'video/mp4' }
    }
  } catch {}
  return null
}

function toImgSrc(val) {
  if (!val) return null
  if (val.startsWith('data:') || val.startsWith('http')) return val
  const media = detectMedia(val)
  const mime = media?.mime || 'image/jpeg'
  return `data:${mime};base64,${val}`
}

function isToolMessage(row) {
  const type = getMessageType(row)
  const content = row.mensagem || ''
  if (type === 'tool') return true
  if (type === 'ia' && /^Calling \w+ with input:/i.test(content.trim())) return true
  if (type === 'ia' && content.length > 800) return true
  if (type === 'cliente' && content.length > 200 && INJECTED_PROMPT_RE.test(content)) return true
  return false
}

// Formata um instante UTC no fuso da clínica (tz = offset tipo "-04:00").
function formatMsgTime(ts, tz) {
  if (!ts) return ''
  const t = new Date(ts)
  if (isNaN(t)) return ''
  const off = tzOffsetMinutes(tz) * 60000
  const loc = new Date(t.getTime() + off)          // desloca pro fuso da clínica
  const nowLoc = new Date(Date.now() + off)
  const hhmm = `${String(loc.getUTCHours()).padStart(2, '0')}:${String(loc.getUTCMinutes()).padStart(2, '0')}`
  const sameDay = d => d.getUTCFullYear() === loc.getUTCFullYear() && d.getUTCMonth() === loc.getUTCMonth() && d.getUTCDate() === loc.getUTCDate()
  if (sameDay(nowLoc)) return hhmm
  if (sameDay(new Date(nowLoc.getTime() - 86400000))) return `Ontem ${hhmm}`
  return `${String(loc.getUTCDate()).padStart(2, '0')}/${String(loc.getUTCMonth() + 1).padStart(2, '0')} ${hhmm}`
}

function formatApptShort(ts) {
  if (!ts) return ''
  const d = new Date(ts)
  const now = new Date()
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const tomorrow = new Date(today); tomorrow.setDate(today.getDate() + 1)
  const hh = d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
  if (d >= today && d < new Date(today.getTime() + 86400000)) return `hoje ${hh}`
  if (d >= tomorrow && d < new Date(tomorrow.getTime() + 86400000)) return `amanhã ${hh}`
  return `${d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })} ${hh}`
}

// "Hoje" / "Ontem" / "DD/MM/AAAA" pro divisor de data entre mensagens —
// no fuso da clínica, igual formatMsgTime.
function formatDateDivider(ts, tz) {
  if (!ts) return ''
  const t = new Date(ts)
  if (isNaN(t)) return ''
  const off = tzOffsetMinutes(tz) * 60000
  const loc = new Date(t.getTime() + off)
  const nowLoc = new Date(Date.now() + off)
  const sameDay = (a, b) => a.getUTCFullYear() === b.getUTCFullYear() && a.getUTCMonth() === b.getUTCMonth() && a.getUTCDate() === b.getUTCDate()
  if (sameDay(loc, nowLoc)) return 'Hoje'
  if (sameDay(loc, new Date(nowLoc.getTime() - 86400000))) return 'Ontem'
  return `${String(loc.getUTCDate()).padStart(2, '0')}/${String(loc.getUTCMonth() + 1).padStart(2, '0')}/${loc.getUTCFullYear()}`
}

// Chave de dia (no fuso da clínica) pra comparar se duas mensagens são do
// mesmo dia — usado só pra decidir onde inserir o divisor de data.
function dayKeyTz(ts, tz) {
  if (!ts) return ''
  const t = new Date(ts)
  if (isNaN(t)) return ''
  const off = tzOffsetMinutes(tz) * 60000
  const loc = new Date(t.getTime() + off)
  return `${loc.getUTCFullYear()}-${loc.getUTCMonth()}-${loc.getUTCDate()}`
}

function formatContactTime(ts) {
  if (!ts) return ''
  const date = new Date(ts)
  const now = new Date()
  const diffMin = Math.floor((now - date) / 60000)
  const diffH = Math.floor(diffMin / 60)
  if (diffMin < 1) return 'agora'
  if (diffMin < 60) return `${diffMin}min`
  if (diffH < 24) return `${diffH}h`
  const yesterday = new Date(now); yesterday.setDate(now.getDate() - 1)
  if (date.toDateString() === yesterday.toDateString()) return 'Ontem'
  return date.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })
}

const REASONS = [
  { value: 'agendado',       label: 'Agendado',    color: '#16A34A', bg: '#F0FDF4', border: '#BBF7D0' },
  { value: 'resolvido',      label: 'Resolvido',   color: '#2563EB', bg: '#EFF6FF', border: '#BFDBFE' },
  { value: 'encaminhado',    label: 'Encaminhado', color: '#7C3AED', bg: '#F5F3FF', border: '#DDD6FE' },
  { value: 'sem_resposta',   label: 'Paciente não respondeu', color: '#D97706', bg: '#FFFBEB', border: '#FDE68A' },
  { value: 'desistiu',       label: 'Desistiu',    color: '#DC2626', bg: '#FEF2F2', border: '#FECACA' },
  { value: 'auto_encerrado', label: 'Expirado',    color: '#6B7280', bg: '#F9FAFB', border: '#E5E7EB' },
]

const AUTO_CLOSE_HOURS = 2
const CLIENT_TYPES = ['cliente', 'human']
// Esperando o paciente = atendente/IA respondeu por último (não foi o cliente).
// Nesses casos NÃO auto-encerra — a demora é do paciente, não da secretária.
function isWaitingPatient(c) {
  return !!c?.lastTipo && !CLIENT_TYPES.includes(c.lastTipo)
}
const MANUAL_REASONS = REASONS.filter(r => r.value !== 'auto_encerrado')

// Motivos que a clínica ganha "de fábrica" — semeados no banco uma única vez
// por instância, e daí editáveis/removíveis como qualquer outro. Não precisa
// de migration nova: usa a tabela conversation_close_reasons que já existe.
// O created_at fixo (2020) garante que os padrão fiquem SEMPRE no topo, na
// ordem certa; motivos criados depois pegam now() e caem embaixo.
const DEFAULT_SEED = [
  { value: 'agendado',     label: 'Agendado',              color: '#16A34A', created_at: '2020-01-01T00:00:01Z' },
  { value: 'resolvido',    label: 'Resolvido',             color: '#2563EB', created_at: '2020-01-01T00:00:02Z' },
  { value: 'encaminhado',  label: 'Encaminhado',           color: '#7C3AED', created_at: '2020-01-01T00:00:03Z' },
  { value: 'sem_resposta', label: 'Paciente não respondeu', color: '#D97706', created_at: '2020-01-01T00:00:04Z' },
  { value: 'desistiu',     label: 'Desistiu',              color: '#DC2626', created_at: '2020-01-01T00:00:05Z' },
]
// Linha sentinela: marca que a instância JÁ foi semeada, pra não
// ressurgir um padrão que a clínica apagou de propósito.
const SEED_SENTINEL = '__seeded__'

// Motivo personalizado só tem cor; deriva o fundo/borda como as etiquetas.
function reasonStyle(color) {
  return { color, bg: (color || '#6B7280') + '15', border: (color || '#6B7280') + '44' }
}
const REASON_COLORS = ['#16A34A', '#2563EB', '#7C3AED', '#DB2777', '#D97706', '#0891B2', '#DC2626', '#6B7280']
function slugify(s) {
  // NFD separa o acento em codepoint próprio (U+0300–U+036F); removemos essa
  // faixa e tudo que não for a-z0-9 vira "_".
  return (s || '').toLowerCase().normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'motivo'
}

const SPEEDS = [1, 1.5, 2]

function AudioPlayer({ src, style = {} }) {
  const ref = useRef(null)
  const [speed, setSpeed] = useState(1)
  function changeSpeed(s) {
    setSpeed(s)
    if (ref.current) ref.current.playbackRate = s
  }
  return (
    <div style={{ display:'flex', flexDirection:'column', gap:4, ...style }}>
      <audio ref={ref} controls src={src} style={{ width:260, maxWidth:'100%', height:32, display:'block' }} />
      <div style={{ display:'flex', gap:4 }}>
        {SPEEDS.map(s => (
          <button key={s} onClick={() => changeSpeed(s)}
            style={{
              fontSize:10, fontWeight:700, padding:'2px 7px', borderRadius:4, cursor:'pointer',
              border: speed === s ? '1.5px solid #2563EB' : '1px solid #CBD5E1',
              background: speed === s ? '#EFF6FF' : 'transparent',
              color: speed === s ? '#2563EB' : '#64748B',
            }}>
            {s}x
          </button>
        ))}
      </div>
    </div>
  )
}

export default function CompanyConversations() {
  const { session } = useAuth()
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const instance      = session?.company?.instance
  const companyTz     = session?.company?.timezone || '-03:00'  // offset da clínica pros horários
  const apiInstancia  = session?.company?.api_instancia
  const contactsTable = session?.company?.contacts_table

  const isAdmin = session?.user?.role === 'admin'
  const userSector = session?.user?.sector // { id, name, color } or null
  const aiEnabled = session?.company?.ai_enabled !== false

  const [contacts, setContacts]         = useState([])
  const [closedMap, setClosedMap]       = useState({}) // session_id → reason
  const [attendancesMap, setAttendancesMap] = useState({}) // numero → attendance record
  const [assuming, setAssuming]         = useState(null)
  const [transferModal, setTransferModal] = useState(null)
  const [transferringTo, setTransferringTo] = useState('')
  const [transferring, setTransferring] = useState(false)
  const [companyUsers, setCompanyUsers] = useState([]) // outros atendentes pra transferir
  const [companyHasSectors, setCompanyHasSectors] = useState(false) // a clínica usa setores?
  const [tab, setTab]                 = useState('recepcao')
  const [loadingContacts, setLoadingContacts] = useState(false)
  const [search, setSearch]           = useState('')
  const [tagFilter, setTagFilter]     = useState([])
  const [onlyUnread, setOnlyUnread]   = useState(false)
  const { tagsOf, assignments: tagAssignments } = useContactTags(instance)
  const [selected, setSelected]       = useState(null)
  const [messages, setMessages]       = useState([])
  const [loadingMsgs, setLoadingMsgs] = useState(false)
  const [hasMoreMsgs, setHasMoreMsgs] = useState(false)
  const [loadingMoreMsgs, setLoadingMoreMsgs] = useState(false)
  // Colunas do thread: '*' (seguro) até confirmar que TODAS as colunas da lista existem, então
  // vira o modo leve (sem base64). Evita quebra por ordem de deploy da migration.
  const [msgCols, setMsgCols] = useState('*')
  useEffect(() => {
    let active = true
    supabase.from(CONV_TABLE).select(MSG_COLS).limit(1).then(({ error }) => {
      if (active && !error) setMsgCols(MSG_COLS)
    })
    return () => { active = false }
  }, [])
  const [closeModal, setCloseModal]   = useState(null)
  const [reason, setReason]           = useState('')
  const [customReasons, setCustomReasons] = useState([]) // motivos criados pela empresa
  const [addingReason, setAddingReason]   = useState(false)
  const [newReasonLabel, setNewReasonLabel] = useState('')
  const [newReasonColor, setNewReasonColor] = useState(REASON_COLORS[0])
  const [savingReason, setSavingReason]   = useState(false)
  const [editReason, setEditReason]       = useState(null) // { value, label, color } em edição
  const [selectedIds, setSelectedIds] = useState([])   // seleção múltipla para encerrar em lote
  const [closing, setClosing]         = useState(false)
  const [toast, setToast]             = useState(null)
  const [msgText, setMsgText]         = useState('')
  const [sending, setSending]         = useState(false)
  const [closedLoaded, setClosedLoaded] = useState(false)
  const [attendancesLoaded, setAttendancesLoaded] = useState(false)
  const [lightbox, setLightbox]       = useState(null)
  const [recording, setRecording]     = useState(false)
  const [recordedAudio, setRecordedAudio] = useState(null) // { base64, mime, duration }
  const [recordTime, setRecordTime]   = useState(0)
  const [attachedFiles, setAttachedFiles] = useState([]) // lista de { base64, mime, name, size, kind: 'image'|'pdf'|'video'|'file' }
  const [savedContacts, setSavedContacts] = useState({}) // numero (só dígitos) → { id, nome, notes }
  const [clientesMap, setClientesMap]     = useState({}) // numero (só dígitos) → { nome, pushname, ... }
  const [crmFunnelId, setCrmFunnelId]     = useState(null)
  const [crmStages, setCrmStages]         = useState([])  // TODAS as etapas (de todos os funis), com funil_id
  const [crmFunnels, setCrmFunnels]       = useState([])  // funis (CRMs) da clínica: [{id, nome}]
  const [crmMenuFunnel, setCrmMenuFunnel] = useState(null) // funil escolhido no seletor do menu
  const [crmLeadMap, setCrmLeadMap]       = useState({})  // telefone canônico → { id, stage_id }
  const [crmMenuOpen, setCrmMenuOpen]     = useState(false)
  const [moreMenuOpen, setMoreMenuOpen]   = useState(false) // menu "⋯ Mais" do cabeçalho da conversa
  const [crmSubOpen, setCrmSubOpen]       = useState(false)  // submenu "Enviar para etapa do CRM" dentro do ⋯
  const [crmSaving, setCrmSaving]         = useState(false)
  const [futureAppts, setFutureAppts]     = useState({}) // numero (só dígitos) → { starts_at, status, agenda_name }
  const [contextMenu, setContextMenu] = useState(null) // { x, y, contact }
  const [saveContactModal, setSaveContactModal] = useState(null) // { numero, nome, notes }
  const [savingContact, setSavingContact] = useState(false)
  const [locationModal, setLocationModal] = useState(null) // { input, name, address, geoError } | null
  const [sendingLocation, setSendingLocation] = useState(false)
  const [geoLoading, setGeoLoading] = useState(false)
  const [editingMsgId, setEditingMsgId]   = useState(null)
  const [replyingTo, setReplyingTo]       = useState(null) // { id_mensagem, content, type, numero }
  const [searchOpen, setSearchOpen]       = useState(false) // busca dentro da conversa (estilo WhatsApp)
  const [searchTerm, setSearchTerm]       = useState('')
  const [searchResults, setSearchResults] = useState([])
  const [searchLoading, setSearchLoading] = useState(false)
  const [jumpingTo, setJumpingTo]         = useState(null)   // id da msg sendo carregada pra pular
  const [confirmDelMsg, setConfirmDelMsg] = useState(null)
  const [editingText, setEditingText]     = useState('')
  const [savingEdit, setSavingEdit]       = useState(false)
  const [showEmoji, setShowEmoji]         = useState(false)
  const emojiPickerRef                    = useRef(null)
  const crmBtnRef                         = useRef(null) // botão CRM do header — posiciona o dropdown via portal
  const moreBtnRef                        = useRef(null) // botão "Mais" do header — idem
  const [readsMap, setReadsMap]           = useState({}) // session_id → last_read_at ISO
  const [readsLoaded, setReadsLoaded]     = useState(false)
  const [unreadCounts, setUnreadCounts]   = useState({}) // session_id → number
  const mediaRecorderRef = useRef(null)
  const audioChunksRef   = useRef([])
  const recordTimerRef   = useRef(null)
  const recordStartRef   = useRef(0)
  const fileInputRef     = useRef(null)
  const composerRef      = useRef(null)
  const bottomRef    = useRef(null)
  const chatBodyRef  = useRef(null)
  const skipScrollRef = useRef(false)
  const atBottomRef = useRef(true)        // usuário está no fim do chat?
  const initialScrollRef = useRef(false)  // já deu o pulo inicial pro fim nesta conversa?
  const prevCountRef = useRef(0)          // qtd de mensagens no render anterior
  function scrollToBottom(behavior = 'auto') {
    if (behavior === 'smooth') { bottomRef.current?.scrollIntoView({ behavior: 'smooth' }); return }
    const el = chatBodyRef.current
    if (el) el.scrollTop = el.scrollHeight
  }
  function handleChatScroll() {
    const el = chatBodyRef.current
    if (el) atBottomRef.current = (el.scrollHeight - el.scrollTop - el.clientHeight) < 120
  }
  // Mídia lazy que cresceu ao carregar: mantém colado no fim só se o usuário já estava lá.
  function stickIfAtBottom() {
    if (atBottomRef.current) scrollToBottom('auto')
  }

  // Auto-cresce o composer conforme digita (até ~5 linhas), tipo WhatsApp
  useEffect(() => {
    const el = composerRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = Math.min(el.scrollHeight, 120) + 'px'
  }, [msgText])
  const selectedRef  = useRef(null)
  const sentCacheRef = useRef([])
  const autoCloseDone = useRef(false)
  const initialCountsDone = useRef(false)

  useEffect(() => { selectedRef.current = selected }, [selected])

  // Fecha emoji picker ao clicar fora
  useEffect(() => {
    if (!showEmoji) return
    function handleClick(e) {
      if (emojiPickerRef.current && !emojiPickerRef.current.contains(e.target)) {
        setShowEmoji(false)
      }
    }
    document.addEventListener('mousedown', handleClick)
    return () => document.removeEventListener('mousedown', handleClick)
  }, [showEmoji])

  // Carrega leituras do usuário atual
  useEffect(() => {
    if (!instance || !session?.user?.email) return
    supabase.from('conversation_reads')
      .select('session_id, last_read_at')
      .eq('instancia', instance)
      .eq('user_email', session.user.email)
      .then(({ data }) => {
        if (data) {
          const map = {}
          data.forEach(r => { map[canonSession(r.session_id)] = r.last_read_at })
          setReadsMap(map)
        }
        setReadsLoaded(true)
      })
  }, [instance, session?.user?.email])

  // Calcula contagem inicial de não lidos (roda uma vez após contatos e leituras carregados)
  useEffect(() => {
    if (initialCountsDone.current || !readsLoaded || loadingContacts || !contacts.length || !instance) return
    initialCountsDone.current = true
    const unread = contacts.filter(c => {
      const lr = readsMap[c.session_id]
      return !lr || (c.lastTs && new Date(c.lastTs) > new Date(lr))
    })
    if (!unread.length) return
    Promise.all(
      unread.map(c =>
        supabase.from(CONV_TABLE)
          .select('id', { count: 'exact', head: true })
          .eq('numero', c.session_id)
          .eq('instancia', instance)
          .ilike('type', 'cliente')
          .gt('created_at', readsMap[c.session_id] || '1970-01-01T00:00:00Z')
          .then(({ count }) => [c.session_id, count || 0])
      )
    ).then(pairs => {
      const counts = {}
      pairs.forEach(([sid, cnt]) => { if (cnt > 0) counts[sid] = cnt })
      setUnreadCounts(counts)
    })
  }, [readsLoaded, loadingContacts, contacts, readsMap, instance])

  // Carrega agendamentos futuros (próximo por contato)
  useEffect(() => {
    if (!instance) return
    const now = new Date().toISOString()
    supabase.from('appointments')
      .select('contact_numero, starts_at, status, agenda_id, agendas(name)')
      .eq('instancia', instance)
      .gte('starts_at', now)
      .neq('status', 'cancelado')
      .neq('status', 'concluido')
      .order('starts_at', { ascending: true })
      .then(({ data }) => {
        if (data) {
          const map = {}
          data.forEach(a => {
            if (!a.contact_numero) return
            if (!map[a.contact_numero]) map[a.contact_numero] = {
              starts_at: a.starts_at, status: a.status,
              agenda_name: a.agendas?.name || '',
            }
          })
          setFutureAppts(map)
        }
      })

    const ch = supabase.channel(`convs-appts-${instance}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'appointments', filter: `instancia=eq.${instance}` },
        () => {
          const ts = new Date().toISOString()
          supabase.from('appointments')
            .select('contact_numero, starts_at, status, agendas(name)')
            .eq('instancia', instance)
            .gte('starts_at', ts)
            .neq('status', 'cancelado')
            .neq('status', 'concluido')
            .order('starts_at', { ascending: true })
            .then(({ data }) => {
              if (data) {
                const map = {}
                data.forEach(a => {
                  if (!a.contact_numero) return
                  if (!map[a.contact_numero]) map[a.contact_numero] = {
                    starts_at: a.starts_at, status: a.status,
                    agenda_name: a.agendas?.name || '',
                  }
                })
                setFutureAppts(map)
              }
            })
        })
      .subscribe()
    return () => supabase.removeChannel(ch)
  }, [instance])

  // Carrega contatos salvos
  useEffect(() => {
    if (!instance) return
    // Pagina: o PostgREST corta em 1000. Sem paginar, clínicas com +1000 contatos
    // salvos perdiam alguns do mapa → o header mostrava "Salvar" num contato que já
    // existia e o insert quebrava no UNIQUE(numero,instancia).
    ;(async () => {
      const map = {}
      for (let from = 0; from < 200000; from += 1000) {
        const { data, error } = await supabase.from('saved_contacts').select('*').eq('instancia', instance).range(from, from + 999)
        if (error || !data) break
        data.forEach(c => { map[c.numero] = c })
        if (data.length < 1000) break
      }
      setSavedContacts(map)
    })()
    const ch = supabase.channel(`convs-saved-contacts-${instance}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'saved_contacts', filter: `instancia=eq.${instance}` },
        (p) => {
          if (p.eventType === 'DELETE') {
            setSavedContacts(prev => { const n = { ...prev }; delete n[p.old.numero]; return n })
          } else if (p.new) {
            setSavedContacts(prev => ({ ...prev, [p.new.numero]: p.new }))
          }
        })
      .subscribe()
    return () => supabase.removeChannel(ch)
  }, [instance])

  // Carrega contacts_table (clientes) para fallback de nome/pushname
  useEffect(() => {
    if (!instance || !contactsTable) return
    supabase.from(contactsTable).select('numero, nome, foto').eq('instancia', instance)
      .then(({ data }) => {
        if (!data) return
        const map = {}
        data.forEach(c => {
          if (c.numero) map[c.numero.replace(/\D/g, '')] = c
        })
        setClientesMap(map)
      })
  }, [instance, contactsTable])

  // Abre conversa via ?contact=xxxx (vindo da página Contatos)
  useEffect(() => {
    const target = searchParams.get('contact')
    if (!target || loadingContacts) return
    const cleanTarget = target.replace(/\D/g, '')
    const sessionId = canonSession(cleanTarget)  // sem o 9 extra, casa com o WhatsApp
    const existing = contacts.find(c => sameConversation(c.session_id, sessionId) || c.phone === cleanTarget)
    if (existing) {
      setSelected(existing)
      // Se está finalizada, força aba certa para visualizar
      if (closedMap[canonSession(existing.session_id)]) setTab('finalizados')
      else if (attendancesMap[canonSession(existing.session_id)]) setTab('meu-setor')
      else setTab('recepcao')
    } else {
      const synthetic = { session_id: sessionId, phone: cleanTarget, lastTs: null }
      setContacts(prev => [synthetic, ...prev])
      setSelected(synthetic)
      setTab('recepcao')
    }
    searchParams.delete('contact')
    setSearchParams(searchParams, { replace: true })
  }, [searchParams, loadingContacts])

  // Fecha menu de contexto ao clicar fora
  useEffect(() => {
    if (!contextMenu) return
    const close = () => setContextMenu(null)
    window.addEventListener('click', close)
    window.addEventListener('scroll', close, true)
    return () => {
      window.removeEventListener('click', close)
      window.removeEventListener('scroll', close, true)
    }
  }, [contextMenu])

  // Copia o texto da mensagem (nossa ou do cliente) pra área de transferência
  async function copyMessageText(msg) {
    try {
      await navigator.clipboard.writeText(msg.content || '')
      setToast({ message: 'Mensagem copiada!', color: '#16A34A' })
    } catch {
      setToast({ message: 'Não deu pra copiar — tenta selecionar o texto direto.', color: '#DC2626' })
    }
    setTimeout(() => setToast(null), 2500)
  }

  // CRM: carrega o funil ativo, as etapas e o mapa de quem já é lead — pra dar
  // pra adicionar/mover o contato pelo botão do CRM no topo da conversa.
  useEffect(() => {
    if (!instance) return
    let cancelled = false
    ;(async () => {
      // Todos os funis (CRMs) + TODAS as etapas — pra deixar escolher o funil.
      const { data: fn } = await supabase.from('crm_funnels').select('id,nome').eq('instancia', instance).order('posicao')
      if (cancelled) return
      setCrmFunnels(fn || [])
      setCrmFunnelId(fn?.[0]?.id || null)
      const { data: st } = await supabase.from('crm_stages')
        .select('id,nome,cor,posicao,funil_id').eq('instancia', instance).order('posicao')
      if (!cancelled) setCrmStages(st || [])
      // mapa telefone-canônico → { id, stage_id } (pra saber se já é lead e em qual etapa)
      let from = 0, leads = []
      for (;;) {
        const { data, error } = await supabase.from('crm_contacts')
          .select('id,phone,stage_id').eq('instancia', instance).range(from, from + 999)
        if (error) break
        leads.push(...(data || []))
        if (!data || data.length < 1000) break
        from += 1000
      }
      if (cancelled) return
      const m = {}
      for (const l of leads) { const k = normalizeBRDigits(l.phone); if (k) m[k] = { id: l.id, stage_id: l.stage_id } }
      setCrmLeadMap(m)
    })()
    return () => { cancelled = true }
  }, [instance])

  // Re-busca funis + etapas sempre que o menu do CRM abre, pra pegar funis/etapas
  // criados DEPOIS que a aba carregou (senão o seletor fica com a carga velha e
  // parece que "só tem o primeiro funil").
  useEffect(() => {
    const open = crmSubOpen || crmMenuOpen
    if (!open || !instance) return
    let cancel = false
    ;(async () => {
      const [{ data: fn }, { data: st }] = await Promise.all([
        supabase.from('crm_funnels').select('id,nome').eq('instancia', instance).order('posicao'),
        supabase.from('crm_stages').select('id,nome,cor,posicao,funil_id').eq('instancia', instance).order('posicao'),
      ])
      if (cancel) return
      if (fn) setCrmFunnels(fn)
      if (st) setCrmStages(st)
    })()
    return () => { cancel = true }
  }, [crmSubOpen, crmMenuOpen, instance])

  // Fecha o menu do CRM ao trocar de conversa
  useEffect(() => { setCrmMenuOpen(false); setMoreMenuOpen(false); setCrmSubOpen(false); setCrmMenuFunnel(null) }, [selected?.session_id])
  // Recolhe o submenu do CRM quando o menu ⋯ fecha
  useEffect(() => { if (!moreMenuOpen) setCrmSubOpen(false) }, [moreMenuOpen])

  // Adiciona o contato ao CRM (ou move de etapa) na etapa escolhida.
  async function handleAddToCrm(contact, stageId) {
    if (crmSaving || !contact) return
    const phone = (contact.phone || '').replace(/\D/g, '')
    if (!phone) return
    const key = normalizeBRDigits(phone)
    setCrmSaving(true)
    try {
      const now = new Date().toISOString()
      // Funil da ETAPA escolhida (cada etapa sabe seu funil) — não o funil fixo.
      const funilId = crmStages.find(s => s.id === stageId)?.funil_id || crmFunnelId
      let existing = crmLeadMap[key]
      if (!existing) {
        // dupla checagem no banco (com/sem o 9) pra não criar lead duplicado
        const alt = key.length === 12 ? key.slice(0, 4) + '9' + key.slice(4) : key
        const { data } = await supabase.from('crm_contacts')
          .select('id,stage_id').eq('instancia', instance).in('phone', [...new Set([phone, key, alt])]).limit(1)
        if (data?.[0]) existing = { id: data[0].id, stage_id: data[0].stage_id }
      }
      if (existing) {
        // Colocar no CRM pela conversa também traz de volta um lead que tinha sido
        // removido (senão ele ganhava a etapa mas continuava escondido do quadro).
        let { error } = await supabase.from('crm_contacts')
          .update({ stage_id: stageId, funil_id: funilId, data_entrada_etapa: now, removido: false, removido_at: null }).eq('id', existing.id)
        if (error && /removido/i.test(error.message || '')) {
          ;({ error } = await supabase.from('crm_contacts')
            .update({ stage_id: stageId, funil_id: funilId, data_entrada_etapa: now }).eq('id', existing.id))
        }
        if (error) { setToast({ message: 'Erro ao mover no CRM: ' + error.message, color: '#DC2626' }); setTimeout(() => setToast(null), 5000); return }
        setCrmLeadMap(prev => ({ ...prev, [key]: { id: existing.id, stage_id: stageId } }))
      } else {
        const nome = savedContacts[phone]?.nome || clientesMap[phone]?.nome || null
        const { data, error } = await supabase.from('crm_contacts').insert({
          instancia: instance, phone, nome, origem: 'WhatsApp', temperatura: 'morno',
          stage_id: stageId, funil_id: funilId, data_entrada_etapa: now,
        }).select('id').single()
        if (error) { setToast({ message: 'Erro ao adicionar no CRM: ' + error.message, color: '#DC2626' }); setTimeout(() => setToast(null), 5000); return }
        setCrmLeadMap(prev => ({ ...prev, [key]: { id: data.id, stage_id: stageId } }))
      }
      const stName = crmStages.find(s => s.id === stageId)?.nome || 'etapa'
      setToast({ message: `Adicionado ao CRM · ${stName}`, color: '#16A34A' })
      setTimeout(() => setToast(null), 3500)
      setCrmMenuOpen(false)
    } finally {
      setCrmSaving(false)
    }
  }

  // Lista de etapas agrupadas por FUNIL (mostra o nome do funil só quando há
  // mais de um CRM). onPick(stageId) é chamado ao clicar numa etapa.
  function renderCrmStages(curStageId, onPick, small) {
    if (!crmStages.length) {
      return <div style={{ padding: small ? '6px 8px' : '8px 10px', fontSize: 12, color: 'var(--text-muted)' }}>Nenhuma etapa no CRM ainda.</div>
    }
    const multi = crmFunnels.length > 1
    // Funil ativo: o escolhido no seletor, ou o do lead atual, ou o primeiro.
    const leadFunnel = crmStages.find(s => s.id === curStageId)?.funil_id
    const activeFunnel = crmMenuFunnel || leadFunnel || crmFunnels[0]?.id || null
    const stages = multi ? crmStages.filter(s => s.funil_id === activeFunnel) : crmStages
    return (
      <>
        {multi && (
          <select
            value={activeFunnel || ''}
            onClick={e => e.stopPropagation()}
            onChange={e => setCrmMenuFunnel(e.target.value)}
            title="Escolha o funil (CRM)"
            style={{
              width: '100%', margin: '2px 0 8px', padding: '7px 8px',
              border: '1px solid #C7D2FE', borderRadius: 7, background: '#F5F3FF',
              fontSize: 12, fontWeight: 700, color: '#4F46E5', cursor: 'pointer',
            }}>
            {crmFunnels.map(f => <option key={f.id} value={f.id}>{f.nome || 'Funil'}</option>)}
          </select>
        )}
        {stages.map(s => {
          const active = curStageId === s.id
          return (
            <button key={s.id} disabled={crmSaving}
              onClick={() => onPick(s.id)}
              onMouseEnter={e => { if (!active) e.currentTarget.style.background = '#F1F5F9' }}
              onMouseLeave={e => { if (!active) e.currentTarget.style.background = 'transparent' }}
              style={{
                display: 'flex', alignItems: 'center', gap: 8, width: '100%', padding: small ? '7px 8px' : '8px 10px',
                border: 'none', borderRadius: small ? 6 : 7, background: active ? '#EFF6FF' : 'transparent',
                cursor: crmSaving ? 'default' : 'pointer', fontSize: 12.5, fontWeight: active ? 700 : 500,
                color: '#0F172A', textAlign: 'left',
              }}>
              <span style={{ width: 9, height: 9, borderRadius: '50%', background: s.cor || '#64748B', flexShrink: 0 }} />
              <span style={{ flex: 1 }}>{s.nome}</span>
              {active && <Check size={13} color="#2563EB" />}
            </button>
          )
        })}
        {!stages.length && (
          <div style={{ padding: small ? '6px 8px' : '8px 10px', fontSize: 12, color: 'var(--text-muted)' }}>Nenhuma etapa neste funil.</div>
        )}
      </>
    )
  }

  function openSaveContact(contact) {
    const numero = contact.phone.replace(/\D/g, '')
    const existing = savedContacts[numero]
    setSaveContactModal({
      id: existing?.id || null,
      numero,
      nome: existing?.nome || '',
      notes: existing?.notes || '',
    })
    setContextMenu(null)
  }

  // Pesquisa de satisfação (NPS) avulsa pra este contato: entra na fila
  // nps_envios e o banco manda em até 1 minuto (mesma enquete da pós-consulta).
  async function handleSendNps(contact, nome) {
    if (!contact || !instance) return
    if (!window.confirm(`Enviar a pesquisa de satisfação para ${nome || contact.phone}?`)) return
    // Número REAL do contato (o da última mensagem recebida dele), igual ao envio normal.
    let raw = contact.session_id
    try {
      const { data: lastIn } = await supabase.from('mensagens_geral')
        .select('numero').eq('instancia', instance)
        .in('numero', numeroVariants(contact.session_id))
        .in('type', ['cliente', 'Cliente', 'human', 'Human'])
        .order('id', { ascending: false }).limit(1).maybeSingle()
      if (lastIn?.numero) raw = lastIn.numero
    } catch {}
    const numero = numeroParaEnvio(raw)
    if (!numero) { setToast({ message: 'Número inválido para enviar a pesquisa.', color: '#DC2626' }); setTimeout(() => setToast(null), 4000); return }
    const { error } = await supabase.from('nps_envios').insert({
      instancia: instance, numero, nome: nome || null, origem: 'conversa',
      created_by_email: session?.user?.email || null,
    })
    if (error) {
      setToast({ message: /nps_envios/i.test(error.message) ? 'Falta rodar a migration 20261210_nps_envio_manual no Supabase.' : 'Erro: ' + error.message, color: '#DC2626' })
      setTimeout(() => setToast(null), 6000)
      return
    }
    setToast({ message: 'Pesquisa de satisfação na fila: sai em até 1 minuto.', color: '#16A34A' })
    setTimeout(() => setToast(null), 4000)
  }

  async function handleSaveContact() {
    if (!saveContactModal?.nome.trim()) return
    setSavingContact(true)
    const { id, numero, nome, notes } = saveContactModal
    const payload = { nome: nome.trim(), notes: notes?.trim() || null }
    // Upsert (em vez de insert) no caminho sem id: se já existir um contato salvo
    // com esse numero+instancia (ex: fora do mapa por causa do cap de 1000), ATUALIZA
    // em vez de estourar o UNIQUE(numero,instancia).
    const { data, error } = id
      ? await supabase.from('saved_contacts').update(payload).eq('id', id).select('*').single()
      : await supabase.from('saved_contacts').upsert({
          numero, instancia: instance,
          ...payload,
          created_by_email: session?.user?.email,
        }, { onConflict: 'numero,instancia' }).select('*').single()
    setSavingContact(false)
    if (!error) {
      // Atualiza o header na hora (sem depender do realtime da saved_contacts,
      // que pode não estar habilitado) — assim o nome aparece já ao salvar.
      const row = data || { id: id || null, numero, ...payload }
      setSavedContacts(prev => ({ ...prev, [row.numero]: { ...(prev[row.numero] || {}), ...row } }))
      setSaveContactModal(null)
    }
    else setToast({ message: 'Erro ao salvar: ' + error.message, color: '#DC2626' })
  }

  // Quem pode LER uma conversa assumida (att = registro de atendimento):
  //  - admin vê tudo
  //  - clínica sem setores → pool compartilhado (todo mundo vê)
  //  - tem setor → só as conversas do SEU setor
  //  - sem setor numa clínica COM setores (ex: removido do setor) → só o que
  //    não pertence a nenhum setor; conversas de setor ficam bloqueadas
  const attVisible = (att) => {
    if (!att) return true
    if (isAdmin) return true
    if (!companyHasSectors) return true
    if (userSector) return att.sector_id === userSector.id
    return att.sector_id == null
  }

  // Se a pessoa perde acesso (foi removida do setor, a conversa foi
  // transferida pra outro setor, etc.), fecha na hora a conversa aberta que
  // ela não pode mais ler — sem precisar recarregar a página.
  useEffect(() => {
    if (!selected) return
    if (!attVisible(attendancesMap[canonSession(selected.session_id)])) setSelected(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.session_id, attendancesMap, userSector?.id, isAdmin, companyHasSectors])

  // Carrega atendimentos ativos (quem está em qual setor + atendente)
  const reloadAttendances = useCallback(() => {
    if (!instance) return
    fetchAllByInstance('attendances', '*', 'numero', instance)
      .then((data) => {
        const map = {}
        ;(data || []).forEach(r => { map[canonSession(r.numero)] = r })
        setAttendancesMap(map)
        setAttendancesLoaded(true)
      })
      .catch(() => {})
  }, [instance])
  useEffect(() => { reloadAttendances() }, [reloadAttendances])

  // Rede de segurança do tempo real: se o canal ao vivo cair (rede/antivírus que
  // bloqueia websocket, aba suspensa, token renovado), uma conversa transferida
  // pra pessoa não aparecia até recarregar a página. Agora recarrega os
  // atendimentos ao voltar pra aba e, com o canal fora do ar, a cada 20s.
  const attRealtimeOkRef = useRef(false)
  useEffect(() => {
    if (!instance) return
    const onVisible = () => { if (document.visibilityState === 'visible') reloadAttendances() }
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', onVisible)
    const id = setInterval(() => { if (!attRealtimeOkRef.current) reloadAttendances() }, 20000)
    return () => {
      clearInterval(id)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', onVisible)
    }
  }, [instance, reloadAttendances])

  // Carrega outros usuários da empresa pra opção de transferir conversa
  useEffect(() => {
    const companyId = session?.company?.id
    if (!companyId) return
    supabase.from('users').select('id, name, email, role').eq('company_id', companyId)
      .then(({ data }) => setCompanyUsers(data || []))
  }, [session?.company?.id])

  // A clínica usa setores? Usado pra decidir o acesso: numa clínica COM
  // setores, quem não é de nenhum setor (ex: foi removido) não vê as
  // conversas de setor. Numa clínica SEM setores, é pool compartilhado.
  useEffect(() => {
    if (!instance) return
    let alive = true
    supabase.from('sectors').select('id').eq('instancia', instance)
      .then(({ data }) => { if (alive) setCompanyHasSectors((data?.length || 0) > 0) })
    return () => { alive = false }
  }, [instance])

  // Realtime: attendances
  useEffect(() => {
    if (!instance) return
    const ch = supabase.channel(`convs-attendances-${instance}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'attendances', filter: `instancia=eq.${instance}` },
        (p) => {
          if (p.eventType === 'DELETE') {
            setAttendancesMap(prev => { const n = { ...prev }; delete n[canonSession(p.old.numero)]; return n })
          } else if (p.new) {
            setAttendancesMap(prev => ({ ...prev, [canonSession(p.new.numero)]: p.new }))
          }
        })
      .subscribe((status) => {
        const ok = status === 'SUBSCRIBED'
        // voltou depois de cair: busca o que mudou enquanto estava fora
        if (ok && attRealtimeOkRef.current === false) reloadAttendances()
        attRealtimeOkRef.current = ok
      })
    return () => { attRealtimeOkRef.current = false; supabase.removeChannel(ch) }
  }, [instance, reloadAttendances])

  // Carrega todos os contatos únicos da mensagens_geral (apenas WhatsApp)
  useEffect(() => {
    if (!instance) return
    setLoadingContacts(true)
    // Contatos únicos vêm já agregados do servidor (RPC) — antes baixava
    // até 50.000 mensagens só para deduplicar no cliente.
    fetchConversaContatos(instance)
      .then((rows) => {
        // Junta as duas formas do mesmo número (com/sem o 9) numa conversa só.
        // A RPC já vem ordenada por recência, então o 1º de cada canônico é o
        // mais recente — mantemos ele e só marcamos outsideAssumed se algum tiver.
        const byCanon = new Map()
        ;(rows || []).forEach((r) => {
          const sid = canonSession(r.numero)
          if (byCanon.has(sid)) {
            const e = byCanon.get(sid)
            e.outsideAssumed = e.outsideAssumed || r.outside_assumed
            return
          }
          byCanon.set(sid, {
            session_id: sid,
            phone: formatPhone(sid),
            lastTs: getTimestamp(r),
            outsideAssumed: r.outside_assumed,
            preview: r.preview || '',
            lastTipo: r.last_tipo || '',
          })
        })
        setContacts([...byCanon.values()])
        setLoadingContacts(false)
      })
  }, [instance])

  // Motivos de encerramento da empresa — todos vêm do banco. Na primeira
  // vez que a instância é vista, semeamos os padrão (marcando com a linha
  // sentinela) pra que apareçam "de fábrica" mas continuem editáveis.
  useEffect(() => {
    if (!instance) return
    let cancel = false
    async function loadReasons() {
      const fetchRows = () => supabase.from('conversation_close_reasons')
        .select('value, label, color')
        .eq('instancia', instance)
        .order('created_at', { ascending: true })
      let { data, error } = await fetchRows()
      // Tabela ainda sem migration → cai no fallback do código.
      if (error) return
      const seeded = (data || []).some(r => r.value === SEED_SENTINEL)
      if (!seeded) {
        const rows = [
          ...DEFAULT_SEED.map(d => ({ instancia: instance, value: d.value, label: d.label, color: d.color, created_at: d.created_at })),
          { instancia: instance, value: SEED_SENTINEL, label: '', color: '#6B7280', created_at: '2020-01-01T00:00:09Z' },
        ]
        const { error: seedErr } = await supabase.from('conversation_close_reasons')
          .upsert(rows, { onConflict: 'instancia,value', ignoreDuplicates: true })
        if (!seedErr) {
          const res = await fetchRows()
          if (!res.error) data = res.data
        }
      }
      if (!cancel) setCustomReasons((data || []).filter(r => r.value !== SEED_SENTINEL))
    }
    loadReasons()
    return () => { cancel = true }
  }, [instance])

  // Motivos que aparecem no seletor. Se o banco trouxe motivos (já semeado),
  // usa SÓ eles — todos editáveis. Antes da migration, cai nos fixos do código.
  const dbReasons = customReasons.filter(r => r.value !== SEED_SENTINEL)
  const manualReasons = dbReasons.length
    ? dbReasons.map(r => ({ value: r.value, label: r.label, custom: true, ...reasonStyle(r.color) }))
    : MANUAL_REASONS
  // Lookup de qualquer motivo. Prioriza o do banco (rótulo/cor que a clínica
  // editou); cai no código pra 'auto_encerrado' e padrão já apagados que
  // ainda aparecem em conversas antigas.
  function findReason(value) {
    return manualReasons.find(r => r.value === value)
      || REASONS.find(r => r.value === value)
      || null
  }

  async function handleAddReason() {
    const label = newReasonLabel.trim()
    if (!label || savingReason) return
    let value = slugify(label)
    // evita colidir com fixo ou já existente
    const used = new Set([...REASONS, ...customReasons].map(r => r.value))
    if (used.has(value)) value = value + '_' + Math.floor(Math.random() * 1000)
    setSavingReason(true)
    const { data, error } = await supabase.from('conversation_close_reasons')
      .insert({ instancia: instance, value, label, color: newReasonColor })
      .select('value, label, color').single()
    setSavingReason(false)
    if (error) {
      setToast({ message: /conversation_close_reasons/.test(error.message)
        ? 'Falta rodar a migration close_reasons no Supabase.' : 'Erro: ' + error.message, color: '#DC2626' })
      setTimeout(() => setToast(null), 4000)
      return
    }
    setCustomReasons(prev => [...prev, data])
    setReason(data.value)
    setNewReasonLabel('')
    setNewReasonColor(REASON_COLORS[0])
    setAddingReason(false)
  }

  async function handleUpdateReason() {
    if (!editReason) return
    const label = (editReason.label || '').trim()
    if (!label || savingReason) return
    setSavingReason(true)
    const { error } = await supabase.from('conversation_close_reasons')
      .update({ label, color: editReason.color })
      .eq('instancia', instance).eq('value', editReason.value)
    setSavingReason(false)
    if (error) {
      setToast({ message: 'Erro ao salvar: ' + error.message, color: '#DC2626' })
      setTimeout(() => setToast(null), 4000)
      return
    }
    setCustomReasons(prev => prev.map(r => r.value === editReason.value ? { ...r, label, color: editReason.color } : r))
    setEditReason(null)
  }

  async function handleDeleteReason(value) {
    await supabase.from('conversation_close_reasons')
      .delete().eq('instancia', instance).eq('value', value)
    setCustomReasons(prev => prev.filter(r => r.value !== value))
    if (reason === value) setReason('')
    if (editReason?.value === value) setEditReason(null)
  }

  // Traz de volta os motivos padrão que a clínica apagou (sem mexer nos que
  // ela editou — ignoreDuplicates não sobrescreve os que já existem).
  async function handleRestoreDefaults() {
    if (savingReason) return
    setSavingReason(true)
    const rows = DEFAULT_SEED.map(d => ({ instancia: instance, value: d.value, label: d.label, color: d.color, created_at: d.created_at }))
    const { error } = await supabase.from('conversation_close_reasons')
      .upsert(rows, { onConflict: 'instancia,value', ignoreDuplicates: true })
    if (!error) {
      const { data } = await supabase.from('conversation_close_reasons')
        .select('value, label, color').eq('instancia', instance)
        .order('created_at', { ascending: true })
      setCustomReasons((data || []).filter(r => r.value !== SEED_SENTINEL))
    }
    setSavingReason(false)
  }

  // Carrega sessões encerradas com motivo
  useEffect(() => {
    if (!instance) return
    fetchAllByInstance('conversations', 'session_id, reason', 'session_id', instance)
      .then((data) => {
        const map = {}
        data.forEach(r => { map[canonSession(r.session_id)] = r.reason || 'resolvido' })
        setClosedMap(map)
        setClosedLoaded(true)
      })
  }, [instance])

  // Re-sincroniza finalizadas + atendimentos quando a aba volta ao foco. O realtime
  // só escuta INSERT e pode perder eventos (aba em segundo plano, reconexão), então
  // uma conversa podia aparecer ABERTA mesmo já finalizada no banco ("reabre sozinho")
  // — ou o contrário. Recarregar do banco ao focar reflete o estado real nos dois sentidos.
  useEffect(() => {
    if (!instance) return
    const resync = () => {
      if (document.visibilityState !== 'visible') return
      fetchAllByInstance('conversations', 'session_id, reason', 'session_id', instance)
        .then((data) => {
          const map = {}
          data.forEach(r => { map[canonSession(r.session_id)] = r.reason || 'resolvido' })
          setClosedMap(map)
        })
      fetchAllByInstance('attendances', '*', 'numero', instance)
        .then((data) => {
          const map = {}
          data.forEach(r => { map[canonSession(r.numero)] = r })
          setAttendancesMap(map)
        })
    }
    document.addEventListener('visibilitychange', resync)
    window.addEventListener('focus', resync)
    return () => {
      document.removeEventListener('visibilitychange', resync)
      window.removeEventListener('focus', resync)
    }
  }, [instance])

  // Auto-encerra tickets sem atividade após AUTO_CLOSE_HOURS horas.
  // Só espera os atendimentos carregarem pra NÃO encerrar (e tirar do setor)
  // uma conversa que alguém já assumiu.
  useEffect(() => {
    if (autoCloseDone.current || loadingContacts || !closedLoaded || !attendancesLoaded || !instance || !contacts.length) return
    autoCloseDone.current = true

    const cutoff = Date.now() - AUTO_CLOSE_HOURS * 3600_000
    const toClose = contacts.filter(c =>
      !closedMap[canonSession(c.session_id)] &&
      !attendancesMap[canonSession(c.session_id)] &&   // já assumida por alguém → NÃO encerra
      c.lastTs &&
      new Date(c.lastTs).getTime() < cutoff
      // "Esperando o cliente responder" também encerra 2h após a última mensagem
      // (a tag continua aparecendo; só volta a fechar automático).
    )
    if (!toClose.length) return

    toClose.forEach(c => {
      supabase.from('conversations').upsert({
        session_id: c.session_id,
        instancia: instance,
        reason: 'auto_encerrado',
        closed_at: new Date().toISOString(),
      }, { onConflict: 'session_id,instancia', ignoreDuplicates: true }).then(() => {})
      supabase.from('attendances').delete().eq('numero', c.session_id).eq('instancia', instance).then(() => {})
    })

    setClosedMap(prev => {
      const next = { ...prev }
      toClose.forEach(c => { next[c.session_id] = 'auto_encerrado' })
      return next
    })
    setAttendancesMap(prev => {
      const next = { ...prev }
      toClose.forEach(c => { delete next[c.session_id] })
      return next
    })
  }, [loadingContacts, closedLoaded, attendancesLoaded, contacts, closedMap, attendancesMap, instance])

  // Realtime: nova mensagem
  useEffect(() => {
    if (!instance) return
    const ch = supabase.channel(`convs-msgs-${instance}`)
      .on('postgres_changes',
        { event: 'INSERT', schema: 'public', table: CONV_TABLE, filter: `instancia=eq.${instance}` },
        (p) => {
          const row = p.new
          if (!row || isToolMessage(row)) return
          // Ignora mensagens que não são do WhatsApp (Instagram tem tela separada)
          if (row.aplicativo && row.aplicativo !== 'whatsapp') return
          // Mensagem de grupo → tela de grupos, não toca aqui
          if (row.idgrupo) return
          if (!row.numero || String(row.numero).includes('@g.us')) return
          const sid = canonSession(row.numero)  // junta as duas formas (com/sem 9)
          if (!sid) return
          const incomingType = (row.type || '').toLowerCase()
          const ts = getTimestamp(row)
          const isClientMsg = CLIENT_TYPES.includes(incomingType)

          // Reabre ticket encerrado SÓ quando o CLIENTE manda mensagem nova.
          // Mensagens de atendente/IA/sistema/lembrete (e o aviso de "assumido")
          // NÃO reabrem — senão uma conversa finalizada voltava a abrir sozinha.
          if (isClientMsg) {
            setClosedMap(prev => {
              if (!prev[sid]) return prev
              supabase.from('conversations').delete().eq('session_id', sid).eq('instancia', instance)
              supabase.from('attendances').delete().eq('numero', sid).eq('instancia', instance)
              setAttendancesMap(at => { const n = { ...at }; delete n[sid]; return n })
              const next = { ...prev }; delete next[sid]; return next
            })
          }

          if (isClientMsg && canonSession(selectedRef.current?.session_id) !== sid) {
            setUnreadCounts(prev => ({ ...prev, [sid]: (prev[sid] || 0) + 1 }))
          }

          const newPreview = (row.mensagem || '').trim() || (row.base64 ? '📎 Mídia' : '')
          setContacts(prev => {
            const exists = prev.find(c => c.session_id === sid)
            const isOutsideHuman = incomingType === 'atendente' || incomingType === 'humano'
            if (exists) {
              return [
                { ...exists, lastTs: ts, outsideAssumed: exists.outsideAssumed || isOutsideHuman, preview: newPreview || exists.preview, lastTipo: incomingType },
                ...prev.filter(c => c.session_id !== sid)
              ]
            }
            return [{ session_id: sid, phone: formatPhone(sid), lastTs: ts, outsideAssumed: isOutsideHuman, preview: newPreview, lastTipo: incomingType }, ...prev]
          })

          if (canonSession(selectedRef.current?.session_id) === sid) {
            const sentNome = sentCacheRef.current.find(
              s => s.content === getMessageContent(row) && (Date.now() - s.at) < 30000
            )?.nome || null
            setMessages(msgs => {
              if (msgs.some(m => m.id === row.id)) return msgs
              return [...msgs, {
                id: row.id,
                id_mensagem: row.id_mensagem || null,
                quoted_id_mensagem: row.quoted_id_mensagem || null,
                quoted_text: row.quoted_text || null,
                contact_card: row.contact_card || null,
                location: row.location || null,
                poll_name: row.poll_name || null,
                poll_options: row.poll_options || null,
                poll_votes: row.poll_votes || null,
                poll_selectable_count: row.poll_selectable_count || null,
                delivered_at: row.delivered_at || null,
                read_at: row.read_at || null,
                send_error_at: row.send_error_at || null,
                type: getMessageType(row),
                content: getMessageContent(row),
                base64: row.base64 || null,
                apagada: false,
                reaction: row.reaction || null,
                nome: sentNome || row.nome || null,
                ts,
              }]
            })
            // O realtime corta payloads grandes (~1 MB): vídeo/PDF chega sem o
            // base64 e a bolha vira só texto até dar F5. Se a mensagem anuncia
            // mídia mas o base64 não veio, busca a linha completa.
            if (!row.base64 && /🎤|🖼️|📄|🎬|📎/.test(row.mensagem || '')) {
              supabase.from(CONV_TABLE)
                .select('id, base64')
                .eq('id', row.id)
                .single()
                .then(({ data }) => {
                  if (data?.base64) {
                    setMessages(msgs => msgs.map(m => m.id === data.id ? { ...m, base64: data.base64 } : m))
                  }
                })
            }
          }
        }
      )
      // UPDATEs da conversa aberta: reflete exclusão (apagada), reação (emoji),
      // voto de enquete (poll_votes OU poll_options, o n8n pode gravar em
      // qualquer um dos dois) e status de entrega/leitura (checkmarks).
      .on('postgres_changes',
        { event: 'UPDATE', schema: 'public', table: CONV_TABLE, filter: `instancia=eq.${instance}` },
        (p) => {
          const row = p.new
          if (!row || row.idgrupo) return
          if (canonSession(selectedRef.current?.session_id) !== canonSession(row.numero)) return
          setMessages(prev => prev.map(m => m.id === row.id
            ? {
                ...m, apagada: !!row.apagada, reaction: row.reaction || null,
                poll_votes: row.poll_votes || null, poll_options: row.poll_options || m.poll_options,
                delivered_at: row.delivered_at || null, read_at: row.read_at || null,
                send_error_at: row.send_error_at || null,
                // Chegou o id_mensagem (confirmação de entrega, mesmo atrasada) →
                // limpa "entrega não confirmada"/"não entregue".
                ...(row.id_mensagem ? { id_mensagem: row.id_mensagem, falhou: false, incerto: false } : {}),
              }
            : m))
        }
      )
      .subscribe()
    return () => supabase.removeChannel(ch)
  }, [instance])

  // Realtime: conversa encerrada por outro usuário
  useEffect(() => {
    if (!instance) return
    const ch = supabase.channel(`convs-closed-${instance}`)
      .on('postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'conversations', filter: `instancia=eq.${instance}` },
        (p) => {
          if (!p.new) return
          setClosedMap(prev => ({ ...prev, [canonSession(p.new.session_id)]: p.new.reason || 'resolvido' }))
          setSelected(prev => prev?.session_id === p.new.session_id ? null : prev)
        }
      )
      .subscribe()
    return () => supabase.removeChannel(ch)
  }, [instance])

  const MSG_PAGE = 50

  // Ao trocar de conversa, cancela qualquer resposta/edição/busca em andamento
  // e LIMPA o campo de digitar (o rascunho é estado único — sem isso o mesmo
  // texto/anexo "vazava" pra todas as conversas).
  useEffect(() => {
    setReplyingTo(null)
    setEditingMsgId(null)
    setSearchOpen(false)
    setSearchTerm('')
    setSearchResults([])
    setMsgText(''); setAttachedFiles([]); setRecordedAudio(null); setRecordTime(0)
  }, [selected?.session_id])

  // ── Cache + pré-carregamento das conversas ──────────────────────────────
  // Abrir conversa ficava vários segundos em "Carregando mensagens..." em
  // máquina/internet mais lenta (o banco responde em ~0,1s; a espera é de rede).
  // 1) cache: conversa já aberta reabre NA HORA e se atualiza em segundo plano;
  // 2) pré-carrega ao passar o mouse na conversa, antes mesmo do clique.
  const threadCacheRef = useRef(new Map())    // canonSession → { msgs, hasMore }
  const threadInflightRef = useRef(new Map()) // canonSession → Promise
  const hoverPrefetchRef = useRef(null)
  const threadOwnerRef = useRef(null)          // canonSession da conversa cujas msgs estão na tela
  // Guarda no máx. 30 conversas (as de mídia carregam base64 — não deixa a memória crescer sem fim).
  function cachePut(key, val) {
    const m = threadCacheRef.current
    m.delete(key); m.set(key, val)
    while (m.size > 30) m.delete(m.keys().next().value)
  }

  function fetchThread(sessionId) {
    const key = canonSession(sessionId)
    const inflight = threadInflightRef.current.get(key)
    if (inflight) return inflight
    const p = supabase.from(CONV_TABLE).select(msgCols)
      .eq('instancia', instance)
      .in('numero', numeroVariants(sessionId))
      .is('idgrupo', null)
      .or('aplicativo.eq.whatsapp,aplicativo.is.null')
      .order('id', { ascending: false })
      .limit(MSG_PAGE)
      .then(({ data, error }) => {
        if (error || !data) return null
        const res = {
          msgs: [...data].reverse().filter(r => !isToolMessage(r)).map(rowToMsg),
          hasMore: data.length === MSG_PAGE,
        }
        cachePut(key, res)
        return res
      })
      .finally(() => threadInflightRef.current.delete(key))
    threadInflightRef.current.set(key, p)
    return p
  }

  function prefetchOnHover(c) {
    clearTimeout(hoverPrefetchRef.current)
    if (!c || !instance) return
    // pequeno atraso: só pré-carrega se o mouse PARAR na conversa (rolar a lista não dispara)
    hoverPrefetchRef.current = setTimeout(() => {
      const key = canonSession(c.session_id)
      if (threadCacheRef.current.has(key) || threadInflightRef.current.has(key)) return
      fetchThread(c.session_id)
    }, 120)
  }

  // Troca de instância (ADM mestre trocando de empresa): o cache é de outra empresa.
  useEffect(() => { threadCacheRef.current.clear() }, [instance])

  // Carrega mensagens da conversa selecionada (apenas as 50 mais recentes)
  useEffect(() => {
    if (!selected || !instance) return
    // Corrida: clicar rápido em outra conversa pode fazer a resposta desta
    // chegar depois e sobrescrever a conversa já aberta. Descarta se obsoleta.
    let active = true
    const key = canonSession(selected.session_id)
    const cached = threadCacheRef.current.get(key)
    threadOwnerRef.current = key       // de quem são as mensagens que vão pra tela
    initialScrollRef.current = false   // nova conversa: o próximo render pula pro fim
    atBottomRef.current = true
    prevCountRef.current = 0
    if (cached) {
      // Mostra na hora o que já tinha e atualiza por trás (sempre busca de novo:
      // pode ter chegado mensagem enquanto ela estava fechada).
      setMessages(cached.msgs)
      setHasMoreMsgs(cached.hasMore)
      setLoadingMsgs(false)
    } else {
      setLoadingMsgs(true)
      setMessages([])
      setHasMoreMsgs(false)
    }
    fetchThread(selected.session_id).then(res => {
      if (!active) return
      if (res) {
        if (cached) {
          // Atualização em segundo plano: o banco manda, mas não perde o que
          // chegou pelo realtime depois da busca nem o histórico antigo já carregado.
          setMessages(prev => {
            const freshIds = new Set(res.msgs.map(m => m.id))
            const maxFresh = res.msgs.length ? res.msgs[res.msgs.length - 1].id : 0
            const newer = prev.filter(m => !freshIds.has(m.id) && m.id > maxFresh)
            return [...res.msgs, ...newer]
          })
        } else {
          setMessages(res.msgs)
        }
        setHasMoreMsgs(res.hasMore)
      }
      setLoadingMsgs(false)
    })
    return () => { active = false }
  }, [selected, instance])

  // Mantém o cache da conversa aberta igual à tela (msgs novas, reações, apagadas).
  // Usa o dono gravado no carregamento (não o `selected`), senão no render da troca
  // as mensagens da conversa ANTERIOR iam pro cache da nova.
  useEffect(() => {
    const key = threadOwnerRef.current
    if (!key || loadingMsgs || messages.length === 0) return
    cachePut(key, {
      msgs: messages.slice(-MSG_PAGE), hasMore: hasMoreMsgs || messages.length > MSG_PAGE,
    })
  }, [messages, loadingMsgs, hasMoreMsgs])

  async function loadMoreMessages() {
    if (loadingMoreMsgs || !hasMoreMsgs || !selected || !instance) return
    const oldestId = messages[0]?.id
    if (!oldestId) return
    setLoadingMoreMsgs(true)
    const prevScrollHeight = chatBodyRef.current?.scrollHeight || 0
    const { data, error } = await supabase.from(CONV_TABLE)
      .select(msgCols)
      .eq('instancia', instance)
      .in('numero', numeroVariants(selected.session_id))
      .is('idgrupo', null)
      .or('aplicativo.eq.whatsapp,aplicativo.is.null')
      .lt('id', oldestId)
      .order('id', { ascending: false })
      .limit(MSG_PAGE)
    if (!error && data) {
      const sorted = [...data].reverse()
      setHasMoreMsgs(data.length === MSG_PAGE)
      const older = sorted.filter(r => !isToolMessage(r)).map(r => ({
        id: r.id,
        id_mensagem: r.id_mensagem || null,
        quoted_id_mensagem: r.quoted_id_mensagem || null,
        quoted_text: r.quoted_text || null,
        contact_card: r.contact_card || null,
        location: r.location || null,
        poll_name: r.poll_name || null,
        poll_options: r.poll_options || null,
        poll_votes: r.poll_votes || null,
        poll_selectable_count: r.poll_selectable_count || null,
        delivered_at: r.delivered_at || null,
        read_at: r.read_at || null,
        send_error_at: r.send_error_at || null,
        type: getMessageType(r),
        content: getMessageContent(r),
        base64: r.base64 || null,
        temMidia: r.tem_midia,
        apagada: r.apagada || false,
        reaction: r.reaction || null,
        nome: r.nome || null,
        ts: getTimestamp(r),
      }))
      skipScrollRef.current = true
      setMessages(prev => [...older, ...prev])
      requestAnimationFrame(() => {
        if (chatBodyRef.current) {
          chatBodyRef.current.scrollTop = chatBodyRef.current.scrollHeight - prevScrollHeight
        }
      })
    }
    setLoadingMoreMsgs(false)
  }

  async function handleDeleteMessage(msg) {
    // A mensagem recém-enviada pode ainda não ter id_mensagem (o n8n preenche
    // alguns segundos depois). Se faltar no estado local, busca no banco.
    let idMsg = msg?.id_mensagem
    if (!idMsg && msg?.id) {
      const { data } = await supabase.from(CONV_TABLE).select('id_mensagem').eq('id', msg.id).maybeSingle()
      idMsg = data?.id_mensagem || null
    }
    if (!idMsg) {
      setToast({ message: 'A mensagem ainda está sincronizando. Tente de novo em alguns segundos.', color: '#D97706' })
      setTimeout(() => setToast(null), 3500)
      return
    }
    const contactDigits = (selected?.session_id || '').replace(/\D/g, '')
    const payload = {
      id_mensagem: idMsg,
      fromMe: String(msg.type !== 'cliente'),   // atendente/IA = "true", cliente = "false"
      api: apiInstancia || '',
      instancia: instance || '',
      // Número da conversa (contato) — é o que vai no remoteJid do Evolution numa DM
      numero: contactDigits,
      remoteJid: contactDigits ? `${contactDigits}@s.whatsapp.net` : '',
      // Número da própria empresa (instância) — caso o fluxo precise
      numero_empresa: session?.company?.numero_base || '',
    }
    console.log('[apagarmeg] enviando webhook:', payload)
    // Envia como form-urlencoded (requisição "simples") para NÃO disparar o
    // preflight CORS — assim a requisição chega no n8n mesmo que o webhook não
    // devolva cabeçalho CORS. Os campos chegam em body.* no n8n.
    try {
      await fetch('https://n8n.nexladesenvolvimento.com.br/webhook/apagarmeg', {
        method: 'POST',
        body: new URLSearchParams(payload),
        keepalive: true,
      })
    } catch (e) {
      // O request costuma ser entregue mesmo quando o fetch rejeita (CORS na resposta)
      console.warn('[apagarmeg] fetch rejeitou (provável CORS na resposta; o request foi enviado):', e)
    }
    // Marca como apagada (persistente) e risca na tela
    await supabase.from(CONV_TABLE).update({ apagada: true }).eq('id', msg.id)
    setMessages(prev => prev.map(m => m.id === msg.id ? { ...m, apagada: true } : m))
    setToast({ message: 'Mensagem apagada.', color: '#16A34A' })
    setTimeout(() => setToast(null), 2500)
  }

  useEffect(() => {
    if (loadingMsgs) return
    if (skipScrollRef.current) { skipScrollRef.current = false; prevCountRef.current = messages.length; return }
    if (!initialScrollRef.current) {
      // Abertura da conversa: pula direto pro fim, SEM animação.
      scrollToBottom('auto')
      initialScrollRef.current = true
      atBottomRef.current = true
    } else if (messages.length > prevCountRef.current) {
      if (atBottomRef.current) scrollToBottom('smooth')
    }
    prevCountRef.current = messages.length
  }, [messages, loadingMsgs])

  // Scroll para o fim ao abrir edição (evita textarea ficar atrás do compositor)
  useEffect(() => {
    if (editingMsgId) {
      setTimeout(() => bottomRef.current?.scrollIntoView({ behavior: 'smooth' }), 50)
    }
  }, [editingMsgId])

  function handleSelectContact(c) {
    setSelected(c)
    if (!unreadCounts[c.session_id]) return
    setUnreadCounts(prev => { const n = { ...prev }; delete n[c.session_id]; return n })
    const now = new Date().toISOString()
    setReadsMap(prev => ({ ...prev, [c.session_id]: now }))
    if (session?.user?.email) {
      supabase.from('conversation_reads').upsert({
        instancia: instance,
        session_id: c.session_id,
        user_email: session.user.email,
        last_read_at: now,
      }, { onConflict: 'instancia,session_id,user_email' }).then(() => {})
    }
  }

  // Marca como NÃO lida: recua a leitura para antes da última mensagem do
  // paciente, para o contador voltar a acusar pendência.
  async function handleMarkUnread(c) {
    setContextMenu(null)
    const { data } = await supabase.from(CONV_TABLE)
      .select('created_at')
      .eq('numero', c.session_id)
      .eq('instancia', instance)
      .ilike('type', 'cliente')
      .order('created_at', { ascending: false })
      .limit(1)
    const lastClientTs = data?.[0]?.created_at
    if (!lastClientTs) return // sem mensagem do paciente não há o que marcar
    const before = new Date(new Date(lastClientTs).getTime() - 1000).toISOString()

    setUnreadCounts(prev => ({ ...prev, [c.session_id]: prev[c.session_id] || 1 }))
    setReadsMap(prev => ({ ...prev, [c.session_id]: before }))
    // Sai da conversa, senão ela continua aberta "não lida" e confunde
    if (selectedRef.current?.session_id === c.session_id) setSelected(null)

    if (session?.user?.email) {
      await supabase.from('conversation_reads').upsert({
        instancia: instance,
        session_id: c.session_id,
        user_email: session.user.email,
        last_read_at: before,
      }, { onConflict: 'instancia,session_id,user_email' })
    }
  }

  async function handleMarkRead(c) {
    setContextMenu(null)
    setUnreadCounts(prev => { const n = { ...prev }; delete n[c.session_id]; return n })
    const now = new Date().toISOString()
    setReadsMap(prev => ({ ...prev, [c.session_id]: now }))
    if (session?.user?.email) {
      await supabase.from('conversation_reads').upsert({
        instancia: instance,
        session_id: c.session_id,
        user_email: session.user.email,
        last_read_at: now,
      }, { onConflict: 'instancia,session_id,user_email' })
    }
  }

  async function handleAssume(contact, e) {
    e?.stopPropagation()
    if (attendancesMap[canonSession(contact.session_id)] || assuming === contact.session_id) return
    setAssuming(contact.session_id)
    const name = session?.user?.name || 'Atendente'
    const sectorLabel = userSector ? ` (${userSector.name})` : ''

    const payload = {
      numero: contact.session_id,
      instancia: instance,
      sector_id: userSector?.id || null,
      sector_name: userSector?.name || null,
      sector_color: userSector?.color || '#6B7280',
      attendant_name: name,
      attendant_email: session?.user?.email,
      assumed_at: new Date().toISOString(),
    }

    // INSERT sem ON CONFLICT UPDATE — se outro atendente assumiu primeiro,
    // o banco retorna 23505 e a gente confere QUEM é em vez de sobrescrever.
    let { error: insertErr } = await supabase.from('attendances').insert(payload)

    if (insertErr?.code === '23505') {
      // Já existe linha. Pode ser outro atendente de verdade, ou uma linha
      // órfã do ticket anterior correndo contra a limpeza do "finalizar".
      const { data: existing } = await supabase.from('attendances')
        .select('*')
        .eq('numero', contact.session_id)
        .eq('instancia', instance)
        .maybeSingle()

      if (existing && existing.attendant_email !== session?.user?.email) {
        // Outro atendente de verdade — mostra quem e sincroniza a tela.
        setAttendancesMap(prev => ({ ...prev, [contact.session_id]: existing }))
        setAssuming(null)
        setToast({
          message: `Essa conversa já está com ${existing.attendant_name || 'outro atendente'}${existing.sector_name ? ` (${existing.sector_name})` : ''}.`,
          color: '#DC2626',
        })
        setTimeout(() => setToast(null), 4000)
        return
      }

      if (existing) {
        // A linha já era minha (tela desatualizada) — só sincroniza e segue.
        setAttendancesMap(prev => ({ ...prev, [contact.session_id]: existing }))
        setTab('meu-setor')
        setAssuming(null)
        return
      }

      // A linha órfã sumiu entre o insert e a checagem — tenta uma vez mais.
      ;({ error: insertErr } = await supabase.from('attendances').insert(payload))
    }

    if (insertErr) {
      setAssuming(null)
      setToast({ message: 'Não consegui assumir: ' + insertErr.message, color: '#DC2626' })
      setTimeout(() => setToast(null), 4000)
      return
    }

    const assumeMsg = `▶ Atendimento assumido por ${name}${sectorLabel}`
    await supabase.rpc('send_mensagem_geral', {
      p_instancia: instance,
      p_numero: contact.session_id,
      p_mensagem: assumeMsg,
      p_type: 'atendente',
      p_hora: new Date().toISOString(),
    })

    // Assumir NÃO dispara webhook de envio: o fluxo do n8n montava "*Nome*:"
    // e mandava a mensagem vazia pro WhatsApp do paciente. O aviso de assumido
    // fica só na plataforma (send_mensagem_geral acima). Se a IA precisar
    // saber que a conversa foi assumida, o n8n deve consultar a tabela
    // attendances em vez de receber esse ping.

    setAttendancesMap(prev => ({
      ...prev,
      [contact.session_id]: {
        numero: contact.session_id, instancia: instance,
        sector_id: userSector?.id, sector_name: userSector?.name,
        sector_color: userSector?.color || '#6B7280',
        attendant_name: name, attendant_email: session?.user?.email,
      }
    }))
    setTab('meu-setor')
    setAssuming(null)
  }

  async function handlePullConversation(contact) {
    const att = attendancesMap[canonSession(contact.session_id)]
    if (!att) return
    const meName = session?.user?.name || 'Atendente'
    const meEmail = session?.user?.email

    const { data: memberData } = await supabase
      .from('sector_members')
      .select('sector_id, sectors(id, name, color)')
      .eq('user_id', session?.user?.id)
      .maybeSingle()
    const mySector = memberData?.sectors || null

    const updated = {
      attendant_name:  meName,
      attendant_email: meEmail,
      sector_id:    mySector?.id ?? att.sector_id ?? null,
      sector_name:  mySector?.name ?? att.sector_name ?? null,
      sector_color: mySector?.color ?? att.sector_color ?? '#6B7280',
    }

    const { error } = await supabase
      .from('attendances')
      .update(updated)
      .eq('numero', contact.session_id)
      .eq('instancia', instance)

    if (error) {
      setToast({ message: 'Erro ao puxar conversa: ' + error.message, color: '#DC2626' })
      setTimeout(() => setToast(null), 3500)
      return
    }

    const prevName = att.attendant_name || 'outro atendente'
    await supabase.rpc('send_mensagem_geral', {
      p_instancia: instance,
      p_numero: contact.session_id,
      p_mensagem: `↩ Atendimento retomado por ${meName} (era de ${prevName})`,
      p_type: 'atendente',
      p_hora: new Date().toISOString(),
    })

    setAttendancesMap(prev => ({
      ...prev,
      [contact.session_id]: { ...(prev[contact.session_id] || {}), ...updated },
    }))
    setToast({ message: `Conversa puxada para você`, color: '#16A34A' })
    setTimeout(() => setToast(null), 3500)
  }

  async function handleTransfer() {
    if (!transferModal || !transferringTo || transferring) return
    const target = companyUsers.find(u => u.email === transferringTo)
    if (!target) return
    setTransferring(true)

    // Tenta achar o setor do novo atendente
    const { data: memberData } = await supabase
      .from('sector_members')
      .select('sector_id, sectors(id, name, color)')
      .eq('user_id', target.id)
      .maybeSingle()
    const targetSector = memberData?.sectors || null

    const updated = {
      attendant_name: target.name,
      attendant_email: target.email,
      sector_id:    targetSector?.id ?? null,
      sector_name:  targetSector?.name ?? null,
      sector_color: targetSector?.color ?? '#6B7280',
    }

    const { error } = await supabase
      .from('attendances')
      .update(updated)
      .eq('numero', transferModal.session_id)
      .eq('instancia', instance)

    if (error) {
      setTransferring(false)
      setToast({ message: 'Erro ao transferir: ' + error.message, color: '#DC2626' })
      setTimeout(() => setToast(null), 3500)
      return
    }

    // Mensagem-marco no histórico
    const meName = session?.user?.name || 'Atendente'
    const handoverMsg = `↪ Atendimento transferido por ${meName} para ${target.name}`
    await supabase.rpc('send_mensagem_geral', {
      p_instancia: instance,
      p_numero: transferModal.session_id,
      p_mensagem: handoverMsg,
      p_type: 'atendente',
      p_hora: new Date().toISOString(),
    })

    const tKey = canonSession(transferModal.session_id)
    setAttendancesMap(prev => ({
      ...prev,
      [tKey]: {
        ...(prev[tKey] || prev[transferModal.session_id] || {}),
        ...updated,
      },
    }))
    setTransferring(false)
    setTransferModal(null)
    setTransferringTo('')
    setToast({ message: `Conversa transferida pra ${target.name}`, color: '#7C3AED' })
    setTimeout(() => setToast(null), 3500)
  }

  async function startRecording() {
    if (recording) return
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
        ? 'audio/webm;codecs=opus'
        : MediaRecorder.isTypeSupported('audio/ogg;codecs=opus')
          ? 'audio/ogg;codecs=opus'
          : 'audio/webm'
      const mr = new MediaRecorder(stream, { mimeType })
      mr._stream = stream
      audioChunksRef.current = []
      mr.ondataavailable = e => { if (e.data.size > 0) audioChunksRef.current.push(e.data) }
      mediaRecorderRef.current = mr
      recordStartRef.current = Date.now()
      mr.start()
      setRecording(true)
      setRecordTime(0)
      recordTimerRef.current = setInterval(() => {
        setRecordTime(Math.floor((Date.now() - recordStartRef.current) / 1000))
      }, 500)
    } catch (e) {
      console.error('Erro ao acessar microfone:', e)
      setToast({ message: 'Não foi possível acessar o microfone', color: '#DC2626' })
      setTimeout(() => setToast(null), 3000)
    }
  }

  function stopRecording({ persistPreview = true } = {}) {
    return new Promise(resolve => {
      const mr = mediaRecorderRef.current
      if (!mr) return resolve(null)
      mr.onstop = async () => {
        const mimeType = mr.mimeType
        const blob = new Blob(audioChunksRef.current, { type: mimeType })
        const buf = await blob.arrayBuffer()
        const bytes = new Uint8Array(buf)
        let bin = ''
        for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
        const base64 = btoa(bin)
        const duration = Math.floor((Date.now() - recordStartRef.current) / 1000)
        const audioData = { base64, mime: mimeType, duration }
        if (persistPreview) setRecordedAudio(audioData)
        mr._stream?.getTracks().forEach(t => t.stop())
        resolve(audioData)
      }
      mr.stop()
      if (recordTimerRef.current) { clearInterval(recordTimerRef.current); recordTimerRef.current = null }
      setRecording(false)
    })
  }

  function discardAudio() {
    setRecordedAudio(null)
    setRecordTime(0)
  }

  async function attachFile(file) {
    if (!file) return
    // O arquivo viaja como base64 (~1,33x o tamanho) num JSON até o Supabase e o
    // n8n. Com N8N_PAYLOAD_SIZE_MAX=64 MB no n8n, 25 MB de arquivo (~33 MB em
    // base64) passa com folga.
    const MAX = 25 * 1024 * 1024
    if (file.size > MAX) {
      setToast({ message: `Arquivo muito grande (${(file.size / 1024 / 1024).toFixed(1)} MB) — o limite é 25 MB.`, color: '#DC2626' })
      setTimeout(() => setToast(null), 5000)
      return
    }
    const buf = await file.arrayBuffer()
    const bytes = new Uint8Array(buf)
    let bin = ''
    const chunk = 0x8000
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk))
    }
    const base64 = btoa(bin)
    const kind = file.type.startsWith('image/') ? 'image'
      : file.type === 'application/pdf' ? 'pdf'
      : file.type.startsWith('video/') ? 'video'
      : 'file'
    setAttachedFiles(prev => prev.length >= 10 ? prev : [...prev, { base64, mime: file.type || 'application/octet-stream', name: file.name || `arquivo-${Date.now()}`, size: file.size, kind }])
  }

  async function handlePickFile(e) {
    const files = Array.from(e.target.files || [])
    e.target.value = ''
    for (const f of files) await attachFile(f)  // seleção múltipla (igual WhatsApp)
  }

  // Colar imagem da área de transferência (Ctrl+V) — ex: um print de tela.
  async function handlePaste(e) {
    const items = e.clipboardData?.items
    if (!items) return
    for (let i = 0; i < items.length; i++) {
      const it = items[i]
      if (it.kind !== 'file') continue
      const file = it.getAsFile()
      if (!file || !file.size) continue
      const t = file.type || ''
      // Só mídia suportada (imagem/pdf/vídeo) — igual ao anexo pelo clipe.
      if (!(t.startsWith('image/') || t === 'application/pdf' || t.startsWith('video/'))) continue
      e.preventDefault() // não deixa o navegador colar nada no texto
      // Print vem sem nome → dá um nome amigável com a extensão certa.
      const ext = t.split('/')[1] || 'png'
      const named = file.name ? file : new File([file], `captura-${Date.now()}.${ext}`, { type: t })
      await attachFile(named)
      return
    }
  }

  function discardFile(idx) {
    setAttachedFiles(prev => typeof idx === 'number' ? prev.filter((_, i) => i !== idx) : [])
  }

  // Pega a localização atual do aparelho (GPS/navegador), igual ao "enviar
  // localização atual" do WhatsApp, e preenche as coordenadas no modal.
  function grabCurrentLocation() {
    if (!navigator.geolocation) {
      setLocationModal(p => p && ({ ...p, geoError: 'Seu navegador não suporta localização.' }))
      return
    }
    setGeoLoading(true)
    setLocationModal(p => p && ({ ...p, geoError: '' }))
    navigator.geolocation.getCurrentPosition(
      pos => {
        setGeoLoading(false)
        const { latitude, longitude } = pos.coords
        setLocationModal(p => p && ({ ...p, input: `${latitude.toFixed(6)}, ${longitude.toFixed(6)}`, geoError: '' }))
      },
      err => {
        setGeoLoading(false)
        const msg = err.code === 1 ? 'Permissão de localização negada — libere no cadeado 🔒 do navegador e tente de novo.'
          : err.code === 3 ? 'Demorou pra pegar a localização. Tente de novo.'
          : 'Não consegui pegar sua localização. Cole o link do Google Maps.'
        setLocationModal(p => p && ({ ...p, geoError: msg }))
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 }
    )
  }

  // Envia uma localização (pin). A pessoa cola o link do Google Maps ou as
  // coordenadas; a gente extrai lat/long, mostra na conversa e dispara pro
  // webhook que chama o sendLocation da Evolution.
  async function handleSendLocation() {
    if (!locationModal || sendingLocation) return
    const coords = parseLatLng(locationModal.input)
    if (!coords) return
    const { lat, lng } = coords
    const name = (locationModal.name || '').trim()
    const address = (locationModal.address || '').trim()
    setSendingLocation(true)
    try {
      const canonSid = canonSession(selected.session_id)
      const hora = new Date().toISOString()
      const loc = { latitude: lat, longitude: lng, name: name || null, address: address || null }
      const fallbackText = '📍 ' + (name || address || 'Localização')
      const baseRow = {
        instancia: instance, numero: canonSid, mensagem: fallbackText,
        type: 'atendente', nome: session?.user?.name || null,
        horaLastMessage: hora, created_at: hora,
      }
      // Insere já na conversa. Se a coluna location ainda não existe, reinsere
      // sem ela (o texto 📍 continua aparecendo).
      let ins = await supabase.from('mensagens_geral').insert({ ...baseRow, location: loc }).select('id').single()
      if (ins.error && /location/i.test(ins.error.message || '')) {
        ins = await supabase.from('mensagens_geral').insert(baseRow).select('id').single()
        setToast({ message: 'Localização enviada, mas o cartão no chat precisa da migration no Supabase.', color: '#D97706' })
        setTimeout(() => setToast(null), 5000)
      }
      if (ins.error) {
        setToast({ message: 'A localização não foi salva: ' + ins.error.message, color: '#DC2626' })
        setTimeout(() => setToast(null), 6000)
      }
      const insertedId = ins.data?.id
      fetch('https://n8n.nexladesenvolvimento.com.br/webhook/locamed', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          session_id: canonSid,
          number: canonSid.replace(/@.*/, ''),
          phone: canonSid.replace(/@.*/, ''),
          instancia: instance,
          api_instancia: apiInstancia,
          latitude: lat,
          longitude: lng,
          name: name || null,
          address: address || null,
          sender_name: session?.user?.name,
          sender_email: session?.user?.email,
          company: session?.company?.name,
        }),
      })
        .then(r => r.text())
        .then(t => {
          const locErr = detectSendError(t)
          if (locErr) {
            setToast({ message: `⚠️ Localização NÃO entregue no WhatsApp: ${locErr}. Confira o número e tente de novo.`, color: '#DC2626' })
            setTimeout(() => setToast(null), 8000)
            return
          }
          const lines = (t || '').trim().split('\n')
          const msgId = lines.length >= 3 ? lines[lines.length - 1].trim() : ''
          if (insertedId && msgId && !/\s/.test(msgId)) {
            supabase.from('mensagens_geral').update({ id_mensagem: msgId }).eq('id', insertedId).then(() => {})
          }
        })
        .catch(e => console.warn('webhook locamed:', e))
      setLocationModal(null)
    } finally {
      setSendingLocation(false)
    }
  }

  // Helper: usuário atual pode responder essa conversa?
  // Regra: dono da conversa OU admin OU conversa ainda sem atendimento.
  function canRespond(contact) {
    if (!contact) return false
    if (closedMap[canonSession(contact.session_id)]) return false
    const att = attendancesMap[canonSession(contact.session_id)]
    if (!att) return true
    if (isAdmin) return true
    return att.attendant_email === session?.user?.email
  }

  // opts.file definido = chamada interna do loop de várias imagens (não lê/limpa
  // o composer; usa opts.file/text/audio/replySnap).
  async function handleSend(opts = {}) {
    if (!selected) return
    const override = opts.file !== undefined
    if (sending && !override) return
    if (!canRespond(selected)) {
      const att = attendancesMap[canonSession(selected.session_id)]
      setToast({
        message: `Conversa em atendimento por ${att?.attendant_name || 'outro atendente'}. Peça pra ele transferir ou finalize antes.`,
        color: '#DC2626',
      })
      setTimeout(() => setToast(null), 4000)
      return
    }
    // Várias imagens (igual WhatsApp): manda uma a uma — legenda na última,
    // resposta citada na primeira. Cada imagem vira uma mensagem.
    if (!override && attachedFiles.length > 1) {
      let audioM = recordedAudio
      if (recording) audioM = await stopRecording({ persistPreview: false })
      const files = attachedFiles
      const text = msgText.trim()
      const replySnap = replyingTo
      setMsgText(''); setAttachedFiles([]); setReplyingTo(null); setRecordedAudio(null); setRecordTime(0)
      for (let i = 0; i < files.length; i++) {
        await handleSend({ file: files[i], text: i === files.length - 1 ? text : '', audio: null, replySnap: i === 0 ? replySnap : null })
        if (i < files.length - 1) await new Promise(r => setTimeout(r, 350))
      }
      return
    }
    let audio = override ? (opts.audio || null) : recordedAudio
    if (!override && recording) {
      audio = await stopRecording({ persistPreview: false })
    }
    if (!override && !msgText.trim() && !audio && !attachedFiles.length) return
    setSending(true)
    try {
      // Auto-assume se ainda não está atribuído a ninguém
      const canonSid = canonSession(selected.session_id)
      if (!attendancesMap[canonSid] && !closedMap[canonSid]) {
        const name = session?.user?.name || 'Atendente'
        const newAtt = {
          numero: canonSid, instancia: instance,
          sector_id: userSector?.id || null,
          sector_name: userSector?.name || null,
          sector_color: userSector?.color || '#6B7280',
          attendant_name: name, attendant_email: session?.user?.email,
          assumed_at: new Date().toISOString(),
        }
        await supabase.from('attendances').upsert(newAtt, { onConflict: 'numero,instancia' })
        setAttendancesMap(prev => ({ ...prev, [canonSid]: newAtt }))
        setTab('meu-setor')
      }
      const text = override ? (opts.text || '') : msgText.trim()
      const file = override ? opts.file : (attachedFiles[0] || null)
      // Foto do reply antes de limpar o estado (o envio é assíncrono)
      const replySnap = override ? (opts.replySnap || null) : replyingTo
      // Resposta nativa (balão de citação) só com id do WhatsApp. Sem ele
      // (mensagem antiga), embute a citação no próprio texto.
      const nativeQuote = !!replySnap?.id_mensagem
      const citation = (replySnap && !nativeQuote)
        ? `↩️ _${(replySnap.content || 'mensagem').replace(/\s+/g, ' ').trim().slice(0, 120)}_\n\n`
        : ''
      const sentText = citation + text
      if (!override) {
        setReplyingTo(null)
        setMsgText('')
        setRecordedAudio(null)
        setRecordTime(0)
        setAttachedFiles([])
      }

      const filePrefix = file
        ? (file.kind === 'image' ? '🖼️ ' : file.kind === 'pdf' ? '📄 ' : file.kind === 'video' ? '🎬 ' : '📎 ') + file.name
        : null
      const mensagemPayload = audio
        ? (sentText || '🎤 Áudio')
        : file
          ? (sentText ? `${filePrefix}\n${sentText}` : filePrefix)
          : sentText
      const mediaBase64 = audio?.base64 || file?.base64 || null
      const senderName = session?.user?.name || null
      sentCacheRef.current = [
        { content: mensagemPayload, nome: senderName, at: Date.now() },
        ...sentCacheRef.current.filter(s => Date.now() - s.at < 30000),
      ]
      // Monta os params. p_quoted só entra quando é resposta — assim o envio
      // normal não depende da migration que adicionou esse parâmetro.
      const rpcParams = {
        p_instancia: instance,
        p_numero: canonSid,
        p_mensagem: mensagemPayload,
        p_type: 'atendente',
        p_hora: new Date().toISOString(),
        p_base64: mediaBase64,
        p_nome: senderName,
      }
      if (nativeQuote) rpcParams.p_quoted = replySnap.id_mensagem
      let { error: insErr } = await supabase.rpc('send_mensagem_geral', rpcParams)
      // Se a migration do reply ainda não rodou, reenvia sem o vínculo (a
      // mensagem vai igual, só não fica marcada como resposta no banco).
      if (insErr && rpcParams.p_quoted && /p_quoted|schema cache|PGRST202|could not find/i.test(insErr.message || insErr.code || '')) {
        delete rpcParams.p_quoted
        ;({ error: insErr } = await supabase.rpc('send_mensagem_geral', rpcParams))
        setToast({ message: 'Mensagem enviada, mas a resposta citada precisa da migration no Supabase.', color: '#D97706' })
        setTimeout(() => setToast(null), 5000)
      }
      if (insErr) console.error('send_mensagem_geral:', insErr)

      // Resposta nativa → webhook próprio (monta o quote na Evolution); senão
      // envio normal (a citação já vai embutida no texto).
      const webhookUrl = nativeQuote
        ? 'https://n8n.nexladesenvolvimento.com.br/webhook/respondermensagem'
        : 'https://n8n.nexladesenvolvimento.com.br/webhook/envioNexla'
      const quotedPayload = nativeQuote ? {
        quoted_id:        replySnap.id_mensagem,
        quoted_text:      replySnap.content,
        // A original era nossa (atendente/IA)? A Evolution precisa disso pra key
        quoted_fromMe:    ['atendente', 'humano', 'ia', 'bot'].includes((replySnap.type || '').toLowerCase()),
        quoted_remoteJid: replySnap.numero,
      } : {}

      // Monta o corpo do POST pro n8n. O número de SAÍDA (session_id/phone) é
      // parametrizado pra permitir o retry com o 9 alternado — o que a gente
      // grava no banco continua no formato canônico (canonSid, sem 9).
      const buildBody = (sidJid) => JSON.stringify({
        message: sentText,
        mensagem: mensagemPayload,
        audio_base64: audio?.base64 || null,
        audio_mime: audio?.mime || null,
        audio_duration: audio?.duration || null,
        file_base64: file?.base64 || null,
        file_mime: file?.mime || null,
        file_name: file?.name || null,
        file_kind: file?.kind || null,
        session_id: sidJid,
        phone: sidJid.replace(/@.*/, ''),
        instancia: instance,
        api_instancia: apiInstancia,
        ai_enabled: session?.company?.ai_enabled !== false,
        company: session?.company?.name,
        sender_name: session?.user?.name,
        sender_email: session?.user?.email,
        ...quotedPayload,
      })

      // Uma tentativa de envio (com timeout próprio). Devolve o texto e o motivo
      // de falha (null = sucesso).
      const postOnce = async (sidJid) => {
        const ctrl = new AbortController()
        const timer = setTimeout(() => ctrl.abort(), 45000)
        try {
          const r = await fetch(webhookUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: ctrl.signal,
            body: buildBody(sidJid),
            // Texto (sem mídia): o envio sobrevive se a aba for fechada/trocada no
            // meio — o navegador termina o POST em segundo plano. keepalive tem
            // teto de 64KB, então NÃO usa quando tem base64 (áudio/imagem/vídeo).
            keepalive: !mediaBase64,
          })
          const text = await r.text().catch(() => '')
          // Ruído de infra do n8n (ex.: lock do SQLite no "Respond to Webhook")
          // não é falha de entrega — ignora em silêncio (sem aviso, sem falhou).
          if (isN8nInfraNoise(text)) return { text: '', reason: null }
          if (!r.ok) throw new Error('HTTP ' + r.status)
          return { text, reason: detectSendError(text) }
        } finally {
          clearTimeout(timer)
        }
      }

      const sleep = (ms) => new Promise(r => setTimeout(r, ms))
      // Falha de CONEXÃO = a requisição não chegou no n8n (fetch rejeitou por
      // rede). NÃO inclui timeout/abort nem erro HTTP — nesses o n8n pode ter
      // recebido, então re-tentar arriscaria enviar 2x.
      const isConnFailure = (e) =>
        (e && e.name === 'TypeError') ||
        /failed to fetch|networkerror|err_network|load failed/i.test(String(e?.message || ''))

      // Envia; se a requisição NÃO chegar no n8n (falha de conexão), re-tenta
      // até 3x com backoff leve. Timeout/erro HTTP não re-tenta (risco de 2x).
      const sendWithRetry = async (sidJid) => {
        const MAX = 3
        for (let attempt = 1; ; attempt++) {
          try {
            return await postOnce(sidJid)
          } catch (e) {
            if (!isConnFailure(e) || attempt >= MAX) throw e
            await sleep(1000 * attempt)  // 1s, depois 2s
          }
        }
      }

      // Marca a última mensagem própria com um flag (falhou = vermelho "não
      // entregue"; incerto = laranja "entrega não confirmada").
      const markMsg = (patch) => setMessages(prev => {
        for (let i = prev.length - 1; i >= 0; i--) {
          if (prev[i].type === 'atendente' && prev[i].content === mensagemPayload) {
            const n = [...prev]; n[i] = { ...n[i], ...patch }; return n
          }
        }
        return prev
      })
      // retryFn: o botão "Reenviar" da própria mensagem roda a entrega de novo
      // (mesma linha no banco — não duplica no chat). Vale enquanto a tela está aberta.
      const markFalhou = () => markMsg({ falhou: true, incerto: false, retrying: false, retryFn: deliver })
      const markIncerto = () => markMsg({ incerto: true, retrying: false, retryFn: deliver })
      const markOk = () => markMsg({ falhou: false, incerto: false, retrying: false, retryFn: null })

      // Sucesso: n8n devolve instancia / mensagem / id_mensagem (uma por linha).
      const applyOk = async (text) => {
        const lines = text.trim().split('\n')
        if (lines.length < 3) return
        const instResp = lines[0].trim()
        const msgId    = lines[lines.length - 1].trim()
        const msgResp  = lines.slice(1, -1).join('\n').trim()
        if (!msgId || !instResp || !msgResp) return
        // id_mensagem nunca tem espaço — se tiver, o corte saiu errado.
        if (/\s/.test(msgId)) return
        const { data: row } = await supabase
          .from('mensagens_geral')
          .select('id')
          .eq('instancia', instResp)
          .in('numero', numeroVariants(selected.session_id))
          .eq('mensagem', msgResp)
          .eq('type', 'atendente')
          .order('id', { ascending: false })
          .limit(1)
          .maybeSingle()
        if (row?.id) {
          supabase.from('mensagens_geral').update({ id_mensagem: msgId }).eq('id', row.id).then(() => {})
          setMessages(prev => prev.map(m => m.id === row.id ? { ...m, id_mensagem: msgId } : m))
        }
      }

      // Fire-and-forget: tenta enviar (com auto-retry em falha de conexão). Se o
      // Evolution disser "número não existe" (nono dígito), reenvia com o 9
      // alternado. Aviso em 2 níveis: vermelho quando REALMENTE não foi (sem
      // conexão / Evolution recusou); laranja quando só faltou a confirmação
      // (timeout / resposta perdida — provavelmente foi, não dá pra ter certeza).
      async function deliver() {
        try {
          // Envia pro JID REAL que o cliente usa — o número da última mensagem
          // RECEBIDA dele. Isso acerta o nono dígito de cara (ex.: contato que
          // recebe em 5521 9 8228... mas normalizaria pra 5521 8228... e falharia).
          // Fallback: canonSid. O retry com/sem 9 segue como reforço.
          let sendSid = canonSid
          try {
            const { data: lastIn } = await supabase.from('mensagens_geral')
              .select('numero').eq('instancia', instance)
              .in('numero', numeroVariants(selected.session_id))
              .in('type', ['cliente', 'Cliente', 'human', 'Human'])
              .order('id', { ascending: false }).limit(1).maybeSingle()
            if (lastIn?.numero) sendSid = String(lastIn.numero).includes('@') ? lastIn.numero : `${lastIn.numero}@s.whatsapp.net`
          } catch {}
          let res = await sendWithRetry(sendSid)
          if (res.reason && /n[aã]o existe/i.test(res.reason)) {
            const alt = brToggle9(sendSid)
            if (alt && alt !== sendSid) res = await sendWithRetry(alt)
          }
          if (res.reason) {
            setToast({
              message: `⚠️ Mensagem NÃO entregue no WhatsApp: ${res.reason}. Confira o número e tente de novo.`,
              color: '#DC2626',
            })
            setTimeout(() => setToast(null), 8000)
            markFalhou()
            return false
          }
          markOk()
          await applyOk(res.text)
          return true
        } catch (e) {
          console.warn('webhook envio:', e)
          if (isConnFailure(e)) {
            // Não chegou no n8n mesmo após re-tentar → realmente não enviou.
            setToast({
              message: '⚠️ Mensagem NÃO enviada — sem conexão com o servidor (já tentei reenviar). Tente de novo em instantes.',
              color: '#DC2626',
            })
            setTimeout(() => setToast(null), 8000)
            markFalhou()
          } else {
            // Timeout / erro HTTP → o n8n pode ter recebido; provavelmente foi.
            setToast({
              message: 'ℹ️ Entrega não confirmada. A mensagem ficou salva e provavelmente foi enviada — confira no WhatsApp antes de reenviar (pra não duplicar).',
              color: '#D97706',
            })
            setTimeout(() => setToast(null), 8000)
            markIncerto()
          }
          return false
        }
      }
      deliver()
    } finally {
      setSending(false)
      // Mantém o foco na caixa de texto pra digitar a próxima sem clicar de novo
      // (cobre o envio pelo botão, que joga o foco pro botão). Igual WhatsApp.
      setTimeout(() => composerRef.current?.focus(), 0)
    }
  }

  // "Reenviar" numa mensagem que não chegou no WhatsApp. Enviada nesta sessão →
  // repete a mesma entrega (inclui mídia). Vinda do banco (recarregou a página ou a
  // Evolution avisou o erro depois) → só dá pra reenviar texto.
  const canResend = (msg) => !!msg.retryFn || (!msg.base64 && !msg.temMidia && !!(msg.content || '').trim())
  async function resendMessage(msg) {
    if (!selected || msg.retrying || !canResend(msg)) return
    const setFlag = (patch) => setMessages(prev => prev.map(m => m === msg || (msg.id && m.id === msg.id) ? { ...m, ...patch } : m))
    setFlag({ retrying: true })
    if (msg.retryFn) { await msg.retryFn(); setFlag({ retrying: false }); return }
    try {
      const sid = String(msg.numero || selected.session_id)
      const jid = sid.includes('@') ? sid : `${sid}@s.whatsapp.net`
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), 45000)
      const r = await fetch('https://n8n.nexladesenvolvimento.com.br/webhook/envioNexla', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: ctrl.signal,
        body: JSON.stringify({
          message: msg.content, mensagem: msg.content,
          session_id: jid, phone: jid.replace(/@.*/, ''),
          instancia: instance, api_instancia: apiInstancia,
          ai_enabled: session?.company?.ai_enabled !== false,
          company: session?.company?.name,
          sender_name: session?.user?.name, sender_email: session?.user?.email,
        }),
      }).finally(() => clearTimeout(timer))
      const text = await r.text().catch(() => '')
      const reason = isN8nInfraNoise(text) ? null : (!r.ok ? 'HTTP ' + r.status : detectSendError(text))
      if (reason) throw new Error(reason)
      const lines = text.trim().split('\n')
      const msgId = lines.length >= 3 ? lines[lines.length - 1].trim() : ''
      const patch = { send_error_at: null, ...(msgId && !/\s/.test(msgId) ? { id_mensagem: msgId } : {}) }
      if (msg.id) await supabase.from('mensagens_geral').update(patch).eq('id', msg.id)
      setFlag({ ...patch, falhou: false, incerto: false, retrying: false })
      setToast({ message: 'Mensagem reenviada.', color: '#16A34A' })
      setTimeout(() => setToast(null), 3000)
    } catch (e) {
      setFlag({ retrying: false })
      setToast({ message: `⚠️ Não deu pra reenviar: ${e?.name === 'AbortError' ? 'o WhatsApp não respondeu a tempo' : (e?.message || 'falha de conexão')}`, color: '#DC2626' })
      setTimeout(() => setToast(null), 8000)
    }
  }

  async function handleSaveEdit(msg) {
    const newText = editingText.trim()
    if (!newText || savingEdit) return
    setSavingEdit(true)
    try {
      // Busca id_mensagem atualizado do banco (pode ter sido preenchido pelo n8n após o envio)
      const { data: fresh } = await supabase
        .from('mensagens_geral')
        .select('id_mensagem')
        .eq('id', msg.id)
        .maybeSingle()
      const id_mensagem = fresh?.id_mensagem || msg.id_mensagem

      // Grava a edição NO BANCO (independente do WhatsApp) — senão, ao sair e voltar
      // na conversa, a mensagem voltava pro texto original (a tela editava, o banco não).
      await supabase.from('mensagens_geral').update({ mensagem: newText }).eq('id', msg.id)
      setMessages(prev => prev.map(m => m.id === msg.id ? { ...m, content: newText } : m))
      setEditingMsgId(null)
      setEditingText('')

      // Edita no WhatsApp só se temos o id da mensagem lá
      if (id_mensagem) {
        fetch('https://n8n.nexladesenvolvimento.com.br/webhook/envioNexlaeditar', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: msg.id,
            id_mensagem,
            message: newText,
            session_id: selected?.session_id,
            phone: selected?.phone,
            instancia: instance,
            api_instancia: apiInstancia,
            ai_enabled: session?.company?.ai_enabled !== false,
            company: session?.company?.name,
            sender_name: session?.user?.name,
            sender_email: session?.user?.email,
          }),
        }).catch(e => console.warn('webhook editar:', e))
        setToast({ message: 'Mensagem editada', color: '#16A34A' })
        setTimeout(() => setToast(null), 2500)
      } else {
        setToast({ message: 'Editado aqui na plataforma. No WhatsApp não deu (mensagem antiga, sem identificador).', color: '#D97706' })
        setTimeout(() => setToast(null), 6000)
      }
    } catch (e) {
      setToast({ message: 'Erro ao editar: ' + e.message, color: '#DC2626' })
      setTimeout(() => setToast(null), 3500)
    } finally {
      setSavingEdit(false)
    }
  }

  // Começa a responder uma mensagem (cita ela). Com id_mensagem do WhatsApp
  // vira resposta nativa (balão de citação). Sem ele (mensagem antiga), a
  // citação vai embutida no texto — assim dá pra responder qualquer mensagem,
  // inclusive as nossas.
  function startReply(msg) {
    if (!msg || msg.apagada) return
    const clean = (msg.content || '').replace(/^\*[^*]+\*:\n?/, '').trim()
    setReplyingTo({
      id_mensagem: msg.id_mensagem || null,
      content: clean.slice(0, 200) || ((msg.base64 || msg.temMidia) ? '📎 Mídia' : ''),
      type: msg.type,
      numero: selected?.session_id,
    })
    setEditingMsgId(null)
    setTimeout(() => composerRef.current?.focus(), 30)
  }

  // Rola até a mensagem original citada e dá um flash de destaque nela.
  function scrollToOriginal(idMensagem) {
    if (!idMensagem) return
    const el = document.querySelector(`[data-msg-id="${CSS.escape(idMensagem)}"]`)
    if (!el) return
    el.scrollIntoView({ behavior: 'smooth', block: 'center' })
    el.style.transition = 'box-shadow 0.25s, transform 0.25s'
    el.style.boxShadow = '0 0 0 3px #16A34A88'
    el.style.borderRadius = '10px'
    el.style.transform = 'scale(1.015)'
    setTimeout(() => { el.style.boxShadow = 'none'; el.style.transform = 'none' }, 1100)
  }

  // Rola até uma mensagem pelo id do banco (usado pela busca) e destaca em azul.
  function flashDbMessage(id) {
    const el = document.querySelector(`[data-db-id="${id}"]`)
    if (!el) return false
    el.scrollIntoView({ behavior: 'smooth', block: 'center' })
    el.style.transition = 'box-shadow 0.25s, transform 0.25s'
    el.style.boxShadow = '0 0 0 3px #2563EB99'
    el.style.borderRadius = '10px'
    el.style.transform = 'scale(1.015)'
    setTimeout(() => { el.style.boxShadow = 'none'; el.style.transform = 'none' }, 1300)
    return true
  }

  // Mapeia uma linha do banco pro formato de mensagem da tela.
  function rowToMsg(r) {
    return {
      id: r.id,
      id_mensagem: r.id_mensagem || null,
      quoted_id_mensagem: r.quoted_id_mensagem || null,
      quoted_text: r.quoted_text || null,
      contact_card: r.contact_card || null,
      location: r.location || null,
      poll_name: r.poll_name || null,
      poll_options: r.poll_options || null,
      poll_votes: r.poll_votes || null,
      poll_selectable_count: r.poll_selectable_count || null,
      delivered_at: r.delivered_at || null,
      read_at: r.read_at || null,
      send_error_at: r.send_error_at || null,
      type: getMessageType(r),
      content: getMessageContent(r),
      base64: r.base64 || null,
      temMidia: r.tem_midia,
      apagada: r.apagada || false,
      reaction: r.reaction || null,
      nome: r.nome || null,
      ts: getTimestamp(r),
    }
  }

  // Busca dentro da conversa (histórico inteiro, não só o que está carregado).
  useEffect(() => {
    if (!searchOpen || !selected || !instance) return
    const q = searchTerm.trim()
    if (q.length < 2) { setSearchResults([]); setSearchLoading(false); return }
    let cancel = false
    setSearchLoading(true)
    const esc = q.replace(/[\\%_]/g, s => '\\' + s)
    const h = setTimeout(async () => {
      const { data } = await supabase.from(CONV_TABLE)
        .select(msgCols)
        .eq('instancia', instance)
        .in('numero', numeroVariants(selected.session_id))
        .is('idgrupo', null)
        .or('aplicativo.eq.whatsapp,aplicativo.is.null')
        .ilike('mensagem', `%${esc}%`)
        .order('id', { ascending: false })
        .limit(80)
      if (cancel) return
      setSearchResults((data || []).filter(r => !isToolMessage(r) && !r.apagada))
      setSearchLoading(false)
    }, 300)
    return () => { cancel = true; clearTimeout(h) }
  }, [searchTerm, searchOpen, selected?.session_id, instance])

  // Pula pra uma mensagem achada na busca. Se ela for antiga (fora da janela
  // carregada), busca o intervalo até ela antes de rolar.
  async function jumpToSearchResult(row) {
    if (messages.some(m => m.id === row.id)) { flashDbMessage(row.id); return }
    setJumpingTo(row.id)
    const oldestId = messages[0]?.id
    let query = supabase.from(CONV_TABLE).select(msgCols)
      .eq('instancia', instance).in('numero', numeroVariants(selected.session_id))
      .is('idgrupo', null).or('aplicativo.eq.whatsapp,aplicativo.is.null')
      .gte('id', row.id).order('id', { ascending: false }).limit(1000)
    if (oldestId) query = query.lt('id', oldestId)
    const { data } = await query
    if (data) {
      const mapped = [...data].reverse().filter(r => !isToolMessage(r)).map(rowToMsg)
      setMessages(prev => {
        const have = new Set(prev.map(m => m.id))
        return [...mapped.filter(m => !have.has(m.id)), ...prev]
      })
      setHasMoreMsgs(true) // ainda pode haver mais antigas antes do resultado
    }
    setJumpingTo(null)
    // espera o React pintar as novas bolhas antes de rolar
    setTimeout(() => flashDbMessage(row.id), 180)
  }

  // Trecho do resultado com o termo destacado (janela em volta do match).
  function searchSnippet(row, term) {
    const t = getMessageContent(row)
    const q = term.trim()
    const i = t.toLowerCase().indexOf(q.toLowerCase())
    if (i < 0) return t
    const start = Math.max(0, i - 24)
    return (
      <>
        {start > 0 ? '…' : ''}{t.slice(start, i)}
        <mark style={{ background: '#FDE68A', color: 'inherit', padding: '0 1px', borderRadius: 2 }}>{t.slice(i, i + q.length)}</mark>
        {t.slice(i + q.length)}
      </>
    )
  }
  function searchWho(row) {
    const ty = (row.type || '').toLowerCase()
    if (ty === 'cliente') return resolveName(selected?.phone) !== selected?.phone ? resolveName(selected?.phone) : 'Cliente'
    if (ty === 'atendente' || ty === 'humano') return row.nome || 'Você'
    return 'IA'
  }
  function searchDate(row) {
    return formatMsgTime(getTimestamp(row), companyTz)
  }

  async function handleReopen(contact) {
    if (!contact || !instance) return
    await supabase.from('conversations').delete().eq('session_id', contact.session_id).eq('instancia', instance)
    await supabase.from('attendances').delete().eq('numero', contact.session_id).eq('instancia', instance)
    setClosedMap(prev => { const n = { ...prev }; delete n[contact.session_id]; delete n[canonSession(contact.session_id)]; return n })
    setAttendancesMap(prev => { const n = { ...prev }; delete n[contact.session_id]; delete n[canonSession(contact.session_id)]; return n })
    setTab('recepcao')
    setToast({ message: 'Conversa reaberta', color: '#16A34A' })
    setTimeout(() => setToast(null), 2500)
  }

  async function handleClose() {
    if (!reason || !closeModal) return
    const ids = closeModal.bulk ? [...selectedIds] : [closeModal.session_id]
    if (!ids.length) return
    setClosing(true)
    const nowISO = new Date().toISOString()
    // Grava quem tava atendendo no momento do fechamento — attendances é
    // apagada logo abaixo, sem isso não sobra registro de quem finalizou
    // (o ranking de atendentes em Métricas depende disso).
    const rows = ids.map(sid => {
      const att = attendancesMap[canonSession(sid)] || attendancesMap[sid]
      return {
        session_id: sid, instancia: instance, reason, closed_at: nowISO,
        closed_by_email: att?.attendant_email || null,
        closed_by_name: att?.attendant_name || null,
        closed_by_sector_id: att?.sector_id || null,
        closed_by_sector_name: att?.sector_name || null,
      }
    })
    let { error } = await supabase.from('conversations').upsert(rows, { onConflict: 'session_id,instancia' })
    // Banco sem as colunas closed_by_* (migration 20260902 não rodou): finaliza
    // mesmo assim, só sem registrar quem fechou.
    if (error && /closed_by_/.test(error.message || '')) {
      ({ error } = await supabase.from('conversations').upsert(rows.map(({ closed_by_email, closed_by_name, closed_by_sector_id, closed_by_sector_name, ...r }) => r), { onConflict: 'session_id,instancia' }))
    }
    if (error) {
      setClosing(false)
      setToast({ message: `Não foi possível finalizar: ${error.message}`, color: '#DC2626' })
      setTimeout(() => setToast(null), 6000)
      return
    }
    // Espera a limpeza dos atendimentos aterrissar. Sem o await, reabrir e
    // assumir logo em seguida corre contra esse delete e bate na trava de
    // duplicidade ("já foi assumida por outro atendente" sem ter ninguém).
    await Promise.all(ids.map(sid =>
      supabase.from('attendances').delete().eq('numero', sid).eq('instancia', instance)
    ))
    setClosing(false)
    setClosedMap(prev => { const n = { ...prev }; ids.forEach(sid => { n[canonSession(sid)] = reason }); return n })
    setAttendancesMap(prev => { const n = { ...prev }; ids.forEach(sid => { delete n[sid]; delete n[canonSession(sid)] }); return n })
    if (selected && ids.includes(selected.session_id)) setSelected(null)
    setSelectedIds([])
    setCloseModal(null)
    setReason('')
    // NÃO troca pra aba "Finalizados": a conversa encerrada já sai da lista atual
    // sozinha (vira finalizada). Assim dá pra encerrar uma atrás da outra sem a
    // tela pular toda hora pra Finalizados.
    const label = findReason(reason)?.label || reason
    const color = findReason(reason)?.color || '#16A34A'
    setToast({ message: ids.length > 1 ? `${ids.length} conversas finalizadas — ${label}` : `Conversa finalizada — ${label}`, color })
    setTimeout(() => setToast(null), 3500)
  }

  // Resolve nome do contato: saved_contacts > clientes.nome > clientes.pushname > telefone
  function resolveName(phone) {
    const clean = (phone || '').replace(/\D/g, '')
    return savedContacts[clean]?.nome
        || clientesMap[clean]?.nome
        || clientesMap[clean]?.pushname
        || phone
  }

  const closed = new Set(Object.keys(closedMap))
  // closedMap/attendancesMap são indexados por canonSession — SEMPRE consultar
  // pela forma canônica (com/sem o 9, com/sem @s.whatsapp.net batem no mesmo).
  // Sem isso, uma conversa finalizada com forma de número diferente da lista
  // caía na Recepção como se tivesse "reaberto sozinha".
  const recepcao    = contacts.filter(c => !closed.has(canonSession(c.session_id)) && !attendancesMap[canonSession(c.session_id)])
  const meuSetor    = contacts.filter(c => !closed.has(canonSession(c.session_id)) && attendancesMap[canonSession(c.session_id)] &&
    attVisible(attendancesMap[canonSession(c.session_id)]))
  const finalizados = contacts.filter(c => closed.has(canonSession(c.session_id)))

  const tabList = [
    { id: 'recepcao',    label: 'Recepção',              icon: Inbox,      count: recepcao.length },
    { id: 'meu-setor',  label: isAdmin ? 'Setores' : 'Meu setor', icon: UserCheck, count: meuSetor.length },
    { id: 'finalizados', label: 'Finalizados',            icon: Archive,    count: finalizados.length },
  ]

  const currentList = tab === 'recepcao' ? recepcao : tab === 'meu-setor' ? meuSetor : finalizados
  const tagMatch = buildTagFilter(tagFilter, tagAssignments)
  // Busca por telefone tolera o 9º dígito: "65 9911-8837" acha quem está salvo como
  // 65 99911-8837 e vice-versa (antes só achava se digitasse igual ao banco).
  const searchDigits = search.replace(/\D/g, '')
  const searchVariants = (() => {
    const d = searchDigits, v = new Set(d ? [d] : [])
    const local = d.startsWith('55') && d.length >= 12 ? d.slice(2) : d
    const pre = local === d ? '' : '55'
    if (local.length === 10) v.add(pre + local.slice(0, 2) + '9' + local.slice(2))           // sem 9 → com 9
    if (local.length === 11 && local[2] === '9') v.add(pre + local.slice(0, 2) + local.slice(3)) // com 9 → sem 9
    return [...v]
  })()
  const filtered = currentList
    .filter(c => {
      if (!search) return true
      const cleanNum = c.phone.replace(/\D/g, '')
      const nome = resolveName(c.phone)
      const phoneMatch = searchVariants.some(v => cleanNum.includes(v))
      const nameMatch = nome.toLowerCase().includes(search.toLowerCase())
      return phoneMatch || nameMatch
    })
    .filter(c => tagMatch(c.phone))
    .filter(c => !onlyUnread || unreadCounts[c.session_id] > 0)
  const isClosed = selected ? closed.has(canonSession(selected.session_id)) : false

  // Seleção múltipla (só nas abas não-finalizadas)
  const selectableIds = filtered.map(c => c.session_id)
  const allSelected = selectableIds.length > 0 && selectedIds.length === selectableIds.length
  const toggleSelect = (sid) => setSelectedIds(prev => prev.includes(sid) ? prev.filter(x => x !== sid) : [...prev, sid])
  const toggleAll = () => setSelectedIds(allSelected ? [] : selectableIds)

  return (
    <div className={`contacts-root ${selected ? 'has-selected' : ''}`}>
      <div className="contacts-list">
        {/* Abas */}
        <div style={{ display: 'flex', borderBottom: '1px solid var(--border)', background: 'var(--bg-surface)' }}>
          {tabList.map(t => (
            <button
              key={t.id}
              onClick={() => { setTab(t.id); setSelected(null); setSelectedIds([]) }}
              style={{
                flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 3,
                padding: '10px 4px', border: 'none', background: 'none', cursor: 'pointer',
                borderBottom: tab === t.id ? '2px solid #2563EB' : '2px solid transparent',
                color: tab === t.id ? '#2563EB' : 'var(--text-muted)',
                fontSize: 11, fontWeight: tab === t.id ? 700 : 500,
                transition: 'all 0.15s',
              }}
            >
              <t.icon size={14} />
              {t.label}
              {t.count > 0 && (
                <span style={{
                  fontSize: 10, fontWeight: 700, minWidth: 16, height: 16,
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  borderRadius: 20, padding: '0 4px',
                  background: tab === t.id ? '#2563EB' : '#E2E8F0',
                  color: tab === t.id ? '#fff' : 'var(--text-muted)',
                }}>
                  {t.count}
                </span>
              )}
            </button>
          ))}
        </div>

        <div className="contacts-list-header" style={{ paddingTop: 10 }}>
          <input
            className="contacts-search"
            placeholder="Buscar por telefone..."
            value={search}
            onChange={e => setSearch(e.target.value)}
          />
          <div style={{ marginTop: 8, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <TagFilter instancia={instance} value={tagFilter} onChange={setTagFilter} />
            <button
              type="button"
              onClick={() => setOnlyUnread(v => !v)}
              title="Mostrar só conversas não lidas"
              style={{
                display: 'inline-flex', alignItems: 'center', gap: 5,
                padding: '5px 10px', borderRadius: 8, fontSize: 12, fontWeight: 600,
                cursor: 'pointer', fontFamily: 'inherit',
                background: onlyUnread ? '#2563EB' : '#fff',
                color: onlyUnread ? '#fff' : 'var(--text-secondary)',
                border: `1px solid ${onlyUnread ? '#2563EB' : 'var(--border)'}`,
              }}
            >
              <Inbox size={13} /> Não lidas
            </button>
          </div>
        </div>

        {tab !== 'finalizados' && filtered.length > 0 && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 14px', borderBottom: '1px solid var(--border)', background: selectedIds.length ? '#EFF6FF' : 'var(--bg-surface)' }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12, color: 'var(--text-secondary)', cursor: 'pointer', fontWeight: 600 }}>
              <input type="checkbox" checked={allSelected} onChange={toggleAll} style={{ width: 15, height: 15, cursor: 'pointer' }} />
              {selectedIds.length ? `${selectedIds.length} selecionada${selectedIds.length > 1 ? 's' : ''}` : 'Selecionar todas'}
            </label>
            {selectedIds.length > 0 && (
              <>
                <button onClick={() => setSelectedIds([])} style={{ fontSize: 11, color: 'var(--text-muted)', background: 'none', border: 'none', cursor: 'pointer' }}>Limpar</button>
                <button onClick={() => { setCloseModal({ bulk: true }); setReason('') }}
                  style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 6, background: '#16A34A', color: '#fff', border: 'none', borderRadius: 8, padding: '6px 12px', fontSize: 12, fontWeight: 700, cursor: 'pointer' }}>
                  <CheckCircle2 size={13} /> Encerrar {selectedIds.length}
                </button>
              </>
            )}
          </div>
        )}

        <div className="contacts-list-body">
          {loadingContacts && (
            <div style={{ padding: '2rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: 13 }}>Carregando...</div>
          )}
          {!loadingContacts && filtered.length === 0 && (
            <div style={{ padding: '2rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: 13 }}>
              Nenhuma conversa aqui.
            </div>
          )}
          {filtered.map(c => {
            const att = attendancesMap[canonSession(c.session_id)]
            const isAssuming = assuming === c.session_id
            const closedReason = closedMap[canonSession(c.session_id)]
            const rs = closedReason ? findReason(closedReason) : null
            const cleanNum = c.phone.replace(/\D/g, '')
            const saved = savedContacts[cleanNum]
            const cliente = clientesMap[cleanNum]
            const displayName = saved?.nome || cliente?.nome || cliente?.pushname || null
            const nextAppt = futureAppts[cleanNum]
            return (
              <div
                key={c.session_id}
                className={`contact-item ${selected?.session_id === c.session_id ? 'selected' : ''} ${unreadCounts[c.session_id] ? 'unread' : ''}`}
                onClick={() => handleSelectContact(c)}
                onMouseEnter={() => prefetchOnHover(c)}
                onMouseLeave={() => clearTimeout(hoverPrefetchRef.current)}
                onContextMenu={(e) => {
                  e.preventDefault()
                  setContextMenu({ x: e.clientX, y: e.clientY, contact: c })
                }}
              >
                {tab !== 'finalizados' && (
                  <input
                    type="checkbox"
                    checked={selectedIds.includes(c.session_id)}
                    onClick={e => e.stopPropagation()}
                    onChange={() => toggleSelect(c.session_id)}
                    style={{ width: 16, height: 16, flexShrink: 0, cursor: 'pointer', marginRight: 2 }}
                  />
                )}
                {(() => {
                  const contactPhoto = toImgSrc(saved?.photo) || toImgSrc(cliente?.foto)
                  return (
                    <div className="contact-avatar" style={contactPhoto ? { background: 'transparent', overflow: 'hidden' } : {}}>
                      {contactPhoto
                        ? <img src={contactPhoto} alt={displayName || c.phone} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                        : displayName
                          ? <span style={{ fontWeight: 700, fontSize: 12, color: '#2563EB' }}>{displayName.charAt(0).toUpperCase()}</span>
                          : <User size={14} style={{ opacity: 0.4 }} />}
                    </div>
                  )
                })()}
                <div className="contact-info" style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                    <div className="contact-name" style={{ fontWeight: unreadCounts[c.session_id] ? 800 : displayName ? 600 : 400 }}>
                      {displayName || c.phone}
                    </div>
                    {displayName && (
                      <span style={{ fontSize: 10, color: 'var(--text-muted)', fontFamily: 'monospace' }}>{c.phone}</span>
                    )}
                    <TagList tags={tagsOf(c.phone)} max={2} size="sm" />
                    {nextAppt && (
                      <span style={{
                        display: 'inline-flex', alignItems: 'center', gap: 3,
                        fontSize: 10, fontWeight: 700, padding: '1px 7px', borderRadius: 20,
                        color: '#7C3AED', background: '#F5F3FF', border: '1px solid #DDD6FE',
                        lineHeight: '16px',
                      }}>
                        <Calendar size={9} /> {formatApptShort(nextAppt.starts_at)}
                      </span>
                    )}
                    {tab === 'recepcao' && c.outsideAssumed && (
                      <span title="Alguém respondeu direto pelo WhatsApp, fora da plataforma" style={{ display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 10, fontWeight: 700, padding: '1px 7px', borderRadius: 20, color: '#92400E', background: '#FFFBEB', border: '1px solid #FDE68A', lineHeight: '16px' }}>
                        <PhoneCall size={9} /> Atendido fora
                      </span>
                    )}
                    {tab === 'recepcao' && aiEnabled && !c.outsideAssumed && (
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 10, fontWeight: 700, padding: '1px 7px', borderRadius: 20, color: '#2563EB', background: '#EFF6FF', border: '1px solid #BFDBFE', lineHeight: '16px' }}>
                        <Sparkles size={9} /> IA
                      </span>
                    )}
                    {tab === 'meu-setor' && att && (
                      <>
                        {att.sector_name && (
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 10, fontWeight: 700, padding: '1px 7px', borderRadius: 20, color: '#fff', background: att.sector_color || '#6B7280', lineHeight: '16px' }}>
                            {att.sector_name}
                          </span>
                        )}
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 10, fontWeight: 600, padding: '1px 7px', borderRadius: 20, color: '#16A34A', background: '#F0FDF4', border: '1px solid #BBF7D0', lineHeight: '16px' }}>
                          <Headset size={9} /> {att.attendant_name?.split(' ')[0]}
                        </span>
                      </>
                    )}
                    {tab === 'finalizados' && rs && (
                      <span style={{ fontSize: 10, fontWeight: 700, padding: '1px 7px', borderRadius: 20, color: rs.color, background: rs.bg, border: `1px solid ${rs.border}`, lineHeight: '16px' }}>{rs.label}</span>
                    )}
                    {tab !== 'finalizados' && isWaitingPatient(c) && (
                      <span title="O atendente já respondeu — aguardando o paciente responder" style={{ display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 10, fontWeight: 700, padding: '1px 7px', borderRadius: 20, color: '#B45309', background: '#FFFBEB', border: '1px solid #FDE68A', lineHeight: '16px' }}>
                        ⏳ Aguardando paciente
                      </span>
                    )}
                  </div>
                  {c.preview && (
                    <div style={{
                      fontSize: 12,
                      color: unreadCounts[c.session_id] ? 'var(--text-primary)' : 'var(--text-muted)',
                      fontWeight: unreadCounts[c.session_id] ? 600 : 400,
                      overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                      maxWidth: '100%', marginTop: 2,
                    }}>
                      {c.preview}
                    </div>
                  )}
                  {tab === 'recepcao' && (
                    <button
                      onClick={e => handleAssume(c, e)}
                      disabled={isAssuming}
                      style={{ marginTop: 4, display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, fontWeight: 600, padding: '3px 10px', borderRadius: 6, background: '#16A34A', color: '#fff', border: 'none', cursor: 'pointer', opacity: isAssuming ? 0.6 : 1 }}
                    >
                      <Headset size={10} />
                      {isAssuming ? 'Assumindo...' : 'Assumir atendimento'}
                    </button>
                  )}
                </div>
                <div className="contact-meta">
                  {c.lastTs && <div className="contact-time" style={{ fontWeight: unreadCounts[c.session_id] ? 700 : 400, color: unreadCounts[c.session_id] ? '#2563EB' : undefined }}>{formatContactTime(c.lastTs)}</div>}
                  {unreadCounts[c.session_id] > 0 && (
                    <div style={{ minWidth: 20, height: 20, borderRadius: 10, background: '#2563EB', color: '#fff', fontSize: 11, fontWeight: 800, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '0 5px', marginTop: 3 }}>
                      {unreadCounts[c.session_id] > 99 ? '99+' : unreadCounts[c.session_id]}
                    </div>
                  )}
                </div>
              </div>
            )
          })}
        </div>
      </div>

      <div className="chat-panel">
        {!selected ? (
          <div className="chat-empty">
            <MessageSquare size={32} style={{ opacity: 0.2 }} />
            <div style={{ fontSize: 14 }}>Selecione uma conversa</div>
          </div>
        ) : (
          <>
            <div className="chat-header">
              <button
                type="button"
                className="chat-back-mobile"
                onClick={() => setSelected(null)}
                aria-label="Voltar para a lista">
                <ChevronLeft size={20} />
              </button>
              {(() => {
                const cleanNum = selected.phone.replace(/\D/g, '')
                const saved = savedContacts[cleanNum]
                const cliente = clientesMap[cleanNum]
                const headerName = saved?.nome || cliente?.nome || cliente?.pushname || null
                return (
                  <>
                    {(() => {
                      const headerPhoto = toImgSrc(saved?.photo) || toImgSrc(cliente?.foto)
                      return (
                        <div className="contact-avatar"
                          style={{
                            width: 38, height: 38,
                            background: headerPhoto ? 'transparent' : undefined,
                            overflow: 'hidden',
                            cursor: saved ? 'pointer' : 'default',
                          }}
                          onClick={() => saved && navigate(`/painel/contatos/${saved.id}`)}
                          title={saved ? 'Abrir ficha do paciente' : ''}
                        >
                          {headerPhoto
                            ? <img src={headerPhoto} alt={headerName || selected.phone} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                            : headerName
                              ? <span style={{ fontWeight: 700, fontSize: 14, color: '#2563EB' }}>{headerName.charAt(0).toUpperCase()}</span>
                              : <User size={14} style={{ opacity: 0.4 }} />}
                        </div>
                      )
                    })()}
                    <div className="chat-header-info" style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                        <div
                          style={{ fontWeight: 700, fontSize: 15, color: 'var(--text-primary)', cursor: saved ? 'pointer' : 'default', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                          onClick={() => saved && navigate(`/painel/contatos/${saved.id}`)}
                        >
                          {headerName || selected.phone}
                        </div>
                        {/* Lápis pra dar/editar o nome — igual ao renomear grupo */}
                        <button
                          onClick={() => openSaveContact(selected)}
                          title={saved ? 'Editar o nome desse contato' : 'Dar um nome pra esse contato'}
                          style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 3, color: 'var(--text-muted)', flexShrink: 0, display: 'inline-flex' }}
                        >
                          <Pencil size={12} />
                        </button>
                      </div>
                      {/* Uma linha só, com "..." no fim em vez de quebrar — antes
                          era um flex row de 2 spans que "brigavam" por espaço e
                          embolava telefone+contador em 2-3 linhas no celular. */}
                      <div style={{ fontSize: 12, color: 'var(--text-muted)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {headerName && <span style={{ fontFamily: 'monospace' }}>{selected.phone}</span>}
                        {headerName && !loadingMsgs && ' · '}
                        {!loadingMsgs && `${messages.length} mensagem(ns)`}
                      </div>
                    </div>
                  </>
                )
              })()}
              {/* Ações do header numa faixa própria: no celular ela vira uma
                  tira com scroll horizontal (em vez de quebrar linha e
                  empilhar em cima do nome/telefone). */}
              <div className="chat-header-actions">
              <button
                className="nx-btn-ghost"
                style={{ fontSize: 12, padding: '7px 10px', display: 'flex', alignItems: 'center', color: searchOpen ? '#2563EB' : 'var(--text-muted)', borderColor: searchOpen ? '#BFDBFE' : undefined, background: searchOpen ? '#EFF6FF' : undefined }}
                onClick={() => setSearchOpen(v => !v)}
                title="Pesquisar nesta conversa"
              >
                <Search size={15} />
              </button>
              {!isClosed && (() => {
                const cleanNum = selected.phone.replace(/\D/g, '')
                const saved = savedContacts[cleanNum]
                const nome = saved?.nome || ''
                const hasContact = !!saved
                const att = attendancesMap[canonSession(selected.session_id)]
                const myEmail = session?.user?.email
                const isOwner = att?.attendant_email === myEmail
                const isElse  = att && !isOwner
                const canClose = !att || isAdmin || att.attendant_email === myEmail
                const canTransfer = att && (isOwner || isAdmin)
                // estilo dos itens do menu "Mais"
                const mi = { display: 'flex', alignItems: 'center', gap: 10, width: '100%', padding: '9px 10px', border: 'none', borderRadius: 7, background: 'transparent', cursor: 'pointer', fontSize: 13, fontWeight: 500, color: '#0F172A', textAlign: 'left' }
                const hov = e => e.currentTarget.style.background = '#F1F5F9'
                const out = e => e.currentTarget.style.background = 'transparent'
                return (
                  <>
                    {/* Etiquetas */}
                    <TagPicker
                      instancia={instance}
                      numero={selected.phone}
                      userEmail={session?.user?.email}
                      anchor="bottom-right"
                    />
                    {/* CRM: adiciona/move o contato numa etapa do funil, direto da conversa (só ícone) */}
                    {(() => {
                      const crmKey = normalizeBRDigits(selected.phone)
                      const lead = crmLeadMap[crmKey]
                      const curStage = lead ? crmStages.find(s => s.id === lead.stage_id) : null
                      return (
                        <div style={{ position: 'relative' }}>
                          <button
                            ref={crmBtnRef}
                            className="nx-btn-ghost"
                            style={{
                              fontSize: 12, padding: '7px 10px', display: 'flex', alignItems: 'center', gap: 6,
                              color: lead ? '#16A34A' : '#4F46E5',
                              borderColor: lead ? '#BBF7D0' : undefined, background: lead ? '#F0FDF4' : undefined,
                            }}
                            title={lead ? `No CRM: ${curStage?.nome || 'etapa'}` : 'Adicionar este contato ao CRM'}
                            onClick={() => setCrmMenuOpen(v => !v)}
                          >
                            <Kanban size={15} />
                          </button>
                          {/* Portal: sem isso o dropdown fica preso dentro da tira de
                              ações do header (overflow-x:auto corta na vertical). */}
                          {crmMenuOpen && createPortal(
                            <>
                              <div style={{ position: 'fixed', inset: 0, zIndex: 99997 }} onClick={() => setCrmMenuOpen(false)} />
                              <div style={{
                                position: 'fixed', zIndex: 99998,
                                ...(() => {
                                  const rect = crmBtnRef.current?.getBoundingClientRect()
                                  if (!rect) return { top: 0, right: 0 }
                                  return { top: rect.bottom + 6, right: window.innerWidth - rect.right }
                                })(),
                                background: '#fff', border: '1px solid var(--border)', borderRadius: 10,
                                boxShadow: '0 8px 28px rgba(0,0,0,0.14)', padding: 6, minWidth: 230,
                              }}>
                                <div style={{ fontSize: 10.5, fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', padding: '5px 10px 7px' }}>
                                  {lead ? 'Mover para a etapa' : 'Adicionar ao CRM na etapa'}
                                </div>
                                {renderCrmStages(curStage?.id, (id) => handleAddToCrm(selected, id), false)}
                              </div>
                            </>,
                            document.body
                          )}
                        </div>
                      )
                    })()}
                    {/* Finalizar — ação principal (dono/admin) */}
                    {canClose && (
                      <button
                        className="nx-btn-ghost"
                        style={{ fontSize: 12, padding: '7px 14px', display: 'flex', alignItems: 'center', gap: 6, color: '#16A34A', borderColor: '#BBF7D0', background: '#F0FDF4' }}
                        onClick={() => { setCloseModal(selected); setReason('') }}
                        title="Finalizar esta conversa"
                      >
                        <CheckCircle2 size={14} /> <span className="btn-label">Finalizar</span>
                      </button>
                    )}
                    {/* ⋯ Mais — ações secundárias agrupadas pra não poluir o cabeçalho */}
                    <div style={{ position: 'relative' }}>
                      <button
                        ref={moreBtnRef}
                        className="nx-btn-ghost"
                        style={{ fontSize: 12, padding: '7px 10px', display: 'flex', alignItems: 'center', color: moreMenuOpen ? '#2563EB' : 'var(--text-muted)', borderColor: moreMenuOpen ? '#BFDBFE' : undefined, background: moreMenuOpen ? '#EFF6FF' : undefined }}
                        onClick={() => setMoreMenuOpen(v => !v)}
                        title="Mais ações"
                      >
                        <MoreHorizontal size={16} />
                      </button>
                      {/* Portal: idem CRM — escapa do overflow-x:auto da tira de ações. */}
                      {moreMenuOpen && createPortal(
                        <>
                          <div style={{ position: 'fixed', inset: 0, zIndex: 99997 }} onClick={() => setMoreMenuOpen(false)} />
                          <div style={{
                            position: 'fixed', zIndex: 99998,
                            ...(() => {
                              const rect = moreBtnRef.current?.getBoundingClientRect()
                              if (!rect) return { top: 0, right: 0 }
                              return { top: rect.bottom + 6, right: window.innerWidth - rect.right }
                            })(),
                            background: '#fff', border: '1px solid var(--border)', borderRadius: 10,
                            boxShadow: '0 8px 28px rgba(0,0,0,0.14)', padding: 6, minWidth: 210,
                          }}>
                            {/* Enviar para etapa do CRM (submenu que expande as etapas) */}
                            {(() => {
                              const crmKey = normalizeBRDigits(selected.phone)
                              const lead = crmLeadMap[crmKey]
                              const curStage = lead ? crmStages.find(s => s.id === lead.stage_id) : null
                              return (
                                <>
                                  <button style={mi} onMouseEnter={hov} onMouseLeave={out}
                                    onClick={() => setCrmSubOpen(v => !v)}>
                                    <Kanban size={15} color={lead ? '#16A34A' : '#4F46E5'} />
                                    <span style={{ flex: 1 }}>{lead ? `No CRM: ${curStage?.nome || 'etapa'}` : 'Enviar para etapa do CRM'}</span>
                                    <ChevronRight size={14} color="var(--text-muted)" style={{ transform: crmSubOpen ? 'rotate(90deg)' : 'none', transition: 'transform .15s' }} />
                                  </button>
                                  {crmSubOpen && (
                                    <div style={{ margin: '2px 0 6px 12px', paddingLeft: 8, borderLeft: '2px solid #EEF2F7' }}>
                                      <div style={{ fontSize: 10, fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', padding: '4px 8px 5px' }}>
                                        {lead ? 'Mover para a etapa' : 'Adicionar na etapa'}
                                      </div>
                                      {renderCrmStages(curStage?.id, (id) => { handleAddToCrm(selected, id); setMoreMenuOpen(false) }, true)}
                                    </div>
                                  )}
                                  <div style={{ height: 1, background: '#F1F5F9', margin: '4px 6px' }} />
                                </>
                              )
                            })()}
                            <button style={mi} onMouseEnter={hov} onMouseLeave={out}
                              onClick={() => { setMoreMenuOpen(false); openSaveContact(selected) }}>
                              {hasContact ? <UserCheck size={15} color="#16A34A" /> : <UserPlus size={15} color="#C9A074" />}
                              <span>{hasContact ? 'Editar contato' : 'Salvar contato'}</span>
                            </button>
                            <button style={mi} onMouseEnter={hov} onMouseLeave={out}
                              onClick={() => { setMoreMenuOpen(false); navigate(`/painel/agenda?numero=${cleanNum}${nome ? `&nome=${encodeURIComponent(nome)}` : ''}`) }}>
                              <Calendar size={15} color="#7C3AED" />
                              <span>Agendar consulta</span>
                            </button>
                            {isModuleOn(session?.company, 'nps') && (
                              <button style={mi} onMouseEnter={hov} onMouseLeave={out}
                                onClick={() => { setMoreMenuOpen(false); handleSendNps(selected, nome) }}>
                                <Star size={15} color="#CA8A04" />
                                <span>Enviar pesquisa de satisfação</span>
                              </button>
                            )}
                            {canTransfer && (
                              <button style={mi} onMouseEnter={hov} onMouseLeave={out}
                                onClick={() => { setMoreMenuOpen(false); setTransferModal(selected); setTransferringTo('') }}>
                                <ArrowRightLeft size={15} color="#0891B2" />
                                <span>Transferir conversa</span>
                              </button>
                            )}
                            {isElse && (
                              <button style={mi} onMouseEnter={hov} onMouseLeave={out}
                                onClick={() => { setMoreMenuOpen(false); handlePullConversation(selected) }}>
                                <Inbox size={15} color="#D97706" />
                                <span>Puxar para mim</span>
                              </button>
                            )}
                          </div>
                        </>,
                        document.body
                      )}
                    </div>
                  </>
                )
              })()}
              {isClosed && (
                <>
                  <TagPicker
                    instancia={instance}
                    numero={selected.phone}
                    userEmail={session?.user?.email}
                    anchor="bottom-right"
                  />
                  {(() => {
                    const cleanNum = selected.phone.replace(/\D/g, '')
                    const saved = savedContacts[cleanNum]
                    const hasContact = !!saved
                    return (
                      <button
                        className="nx-btn-ghost"
                        style={{
                          fontSize: 12, padding: '7px 14px',
                          display: 'flex', alignItems: 'center', gap: 6,
                          color: hasContact ? '#16A34A' : '#C9A074',
                          borderColor: hasContact ? '#BBF7D0' : '#F0E0B6',
                          background: hasContact ? '#F0FDF4' : '#FFFBEB',
                        }}
                        title={hasContact ? `Já salvo como ${saved.nome}` : 'Salvar contato pra aparecer com nome'}
                        onClick={() => openSaveContact(selected)}
                      >
                        {hasContact ? <UserCheck size={14} /> : <UserPlus size={14} />}
                        <span className="btn-label">{hasContact ? `Editar ${saved.nome}` : 'Salvar contato'}</span>
                      </button>
                    )
                  })()}
                  {(() => {
                    const rs = findReason(closedMap[canonSession(selected.session_id)])
                    return rs ? (
                      <span style={{
                        fontSize: 11, fontWeight: 700, padding: '4px 12px', borderRadius: 20,
                        color: rs.color, background: rs.bg, border: `1px solid ${rs.border}`,
                      }}>{rs.label}</span>
                    ) : null
                  })()}
                </>
              )}
              </div>
            </div>

            {/* Busca dentro da conversa (histórico inteiro) */}
            {searchOpen && (
              <div style={{ borderBottom: '1px solid var(--border)', background: 'var(--bg-surface)', flexShrink: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 16px' }}>
                  <Search size={15} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
                  <input
                    autoFocus
                    placeholder="Pesquisar palavras nesta conversa..."
                    value={searchTerm}
                    onChange={e => setSearchTerm(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Escape') setSearchOpen(false) }}
                    style={{ flex: 1, fontSize: 13, border: 'none', background: 'transparent', outline: 'none', color: 'var(--text-primary)' }}
                  />
                  {searchTerm.trim().length >= 2 && (
                    <span style={{ fontSize: 12, color: 'var(--text-muted)', flexShrink: 0, ...(searchLoading ? {} : {}) }}>
                      {searchLoading ? '...' : `${searchResults.length} resultado${searchResults.length === 1 ? '' : 's'}`}
                    </span>
                  )}
                  <button onClick={() => setSearchOpen(false)} title="Fechar busca" style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', padding: 2, display: 'inline-flex', flexShrink: 0 }}><X size={16} /></button>
                </div>
                {searchTerm.trim().length >= 2 && (
                  <div style={{ maxHeight: 280, overflowY: 'auto', borderTop: '1px solid var(--border)' }}>
                    {searchLoading ? (
                      <div style={{ padding: '14px 16px', fontSize: 12.5, color: 'var(--text-muted)' }}>Procurando...</div>
                    ) : searchResults.length === 0 ? (
                      <div style={{ padding: '14px 16px', fontSize: 12.5, color: 'var(--text-muted)' }}>Nenhuma mensagem com “{searchTerm.trim()}”.</div>
                    ) : searchResults.map(r => (
                      <button
                        key={r.id}
                        onClick={() => jumpToSearchResult(r)}
                        disabled={jumpingTo === r.id}
                        style={{ display: 'block', width: '100%', textAlign: 'left', background: 'none', border: 'none', borderBottom: '1px solid var(--border)', padding: '9px 16px', cursor: 'pointer' }}
                        onMouseEnter={e => e.currentTarget.style.background = 'var(--bg-hover, #F8FAFC)'}
                        onMouseLeave={e => e.currentTarget.style.background = 'none'}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, marginBottom: 2 }}>
                          <span style={{ fontSize: 11, fontWeight: 700, color: (r.type || '').toLowerCase() === 'cliente' ? 'var(--text-secondary)' : '#16A34A' }}>{searchWho(r)}</span>
                          <span style={{ fontSize: 10.5, color: 'var(--text-muted)', flexShrink: 0 }}>{jumpingTo === r.id ? 'abrindo...' : searchDate(r)}</span>
                        </div>
                        <div style={{ fontSize: 12.5, color: 'var(--text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{searchSnippet(r, searchTerm)}</div>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Banner: conversa assumida por outro atendente (não-dono e não-admin) */}
            {(() => {
              if (isClosed) return null
              const att = attendancesMap[canonSession(selected.session_id)]
              if (!att) return null
              const isOwner = att.attendant_email === session?.user?.email
              if (isOwner || isAdmin) return null
              return (
                <div style={{
                  display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12,
                  background: 'linear-gradient(90deg, #FEF3C7 0%, #FED7AA 100%)',
                  borderBottom: '1px solid #FDBA74',
                  padding: '10px 20px', flexShrink: 0,
                }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, color: '#92400E' }}>
                    <Lock size={14} style={{ color: '#D97706' }} />
                    <span>
                      Conversa em atendimento por <strong>{att.attendant_name}</strong> — você não pode responder.
                      Peça pra ele <strong>transferir</strong> ou aguarde a conversa ser finalizada pra abrir novo ticket.
                    </span>
                  </div>
                </div>
              )
            })()}

            {/* Banner Recepção: botão assumir
                Nova lógica: se já tem mensagem de atendente/humano no histórico,
                significa que alguém respondeu por fora (direto no WhatsApp) — mostra
                aviso laranja em vez do banner azul "sob IA". */}
            {(() => {
              if (isClosed || attendancesMap[canonSession(selected.session_id)]) return null
              const respondidaPorFora = messages.some(m => {
                const t = (m.type || '').toLowerCase()
                return t === 'atendente' || t === 'humano'
              })
              if (respondidaPorFora) {
                return (
                  <div className="chat-banner chat-banner-wa">
                    <div className="chat-banner-text">
                      <PhoneCall size={15} style={{ color: '#D97706', flexShrink: 0 }} />
                      <span><span className="chat-banner-long">Conversa atendida </span><strong>direto no WhatsApp</strong> <span className="chat-banner-long">(fora da plataforma) — IA não está mais respondendo</span></span>
                    </div>
                    <button
                      onClick={e => handleAssume(selected, e)}
                      disabled={assuming === selected.session_id}
                      title="Trazer essa conversa pro seu setor pra continuar dentro da plataforma"
                      className="chat-banner-btn"
                      style={{
                        background: 'transparent', color: '#92400E',
                        border: '1.5px solid #D97706',
                        opacity: assuming === selected.session_id ? 0.6 : 1,
                      }}>
                      <UserCheck size={14} />
                      {assuming === selected.session_id ? 'Trazendo...' : 'Trazer pro meu setor'}
                    </button>
                  </div>
                )
              }
              return (
              <div style={{
                display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                background: aiEnabled ? '#EFF6FF' : '#F8FAFC',
                borderBottom: `1px solid ${aiEnabled ? '#BFDBFE' : 'var(--border)'}`,
                padding: '10px 20px', flexShrink: 0, gap: 12,
              }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, color: aiEnabled ? '#1E40AF' : 'var(--text-secondary)' }}>
                  {aiEnabled ? (
                    <>
                      <Sparkles size={15} style={{ color: '#2563EB' }} />
                      <span>Conversa sob atendimento da <strong>IA</strong></span>
                    </>
                  ) : (
                    <>
                      <Inbox size={15} style={{ color: '#64748B' }} />
                      <span>Conversa aguardando atendimento</span>
                    </>
                  )}
                </div>
                <button
                  onClick={e => handleAssume(selected, e)}
                  disabled={assuming === selected.session_id}
                  style={{
                    display: 'inline-flex', alignItems: 'center', gap: 8,
                    background: '#16A34A', color: '#fff', border: 'none',
                    borderRadius: 8, padding: '10px 22px',
                    fontSize: 14, fontWeight: 700, cursor: 'pointer',
                    boxShadow: '0 2px 8px rgba(22,163,74,0.3)',
                    opacity: assuming === selected.session_id ? 0.6 : 1,
                    flexShrink: 0,
                  }}
                >
                  <Headset size={16} />
                  {assuming === selected.session_id ? 'Assumindo...' : 'Assumir atendimento'}
                </button>
              </div>
              )
            })()}

            {/* Banner Finalizados */}
            {isClosed && (
              <div style={{
                display: 'flex', alignItems: 'center', gap: 8,
                background: '#F8FAFC', borderBottom: '1px solid var(--border)',
                padding: '8px 18px', flexShrink: 0,
                fontSize: 12, color: 'var(--text-muted)',
              }}>
                <Archive size={13} />
                <span style={{ flex: 1 }}>
                  Conversa encerrada. Se o cliente enviar nova mensagem, um novo ticket será aberto automaticamente.
                </span>
                <button
                  onClick={() => handleReopen(selected)}
                  style={{
                    display: 'inline-flex', alignItems: 'center', gap: 5,
                    background: '#2563EB', color: '#fff', border: 'none',
                    borderRadius: 6, padding: '5px 12px',
                    fontSize: 11, fontWeight: 700, cursor: 'pointer', flexShrink: 0,
                  }}
                >
                  <MessageSquare size={11} /> Reabrir conversa
                </button>
              </div>
            )}

            <div className="chat-body" ref={chatBodyRef} onScroll={handleChatScroll}>
              {loadingMsgs && (
                <div style={{ textAlign: 'center', fontSize: 13, color: 'var(--text-muted)', marginTop: '2rem' }}>
                  Carregando mensagens...
                </div>
              )}
              {!loadingMsgs && hasMoreMsgs && (
                <div style={{ display: 'flex', justifyContent: 'center', padding: '10px 0 4px' }}>
                  <button
                    onClick={loadMoreMessages}
                    disabled={loadingMoreMsgs}
                    style={{
                      fontSize: 12, color: 'var(--text-muted)', background: 'var(--bg-surface)',
                      border: '1px solid var(--border)', borderRadius: 20,
                      padding: '4px 14px', cursor: loadingMoreMsgs ? 'default' : 'pointer',
                      opacity: loadingMoreMsgs ? 0.6 : 1,
                    }}
                  >
                    {loadingMoreMsgs ? 'Carregando...' : 'Carregar mensagens anteriores'}
                  </button>
                </div>
              )}
              {!loadingMsgs && messages.length === 0 && (
                <div style={{ textAlign: 'center', fontSize: 13, color: 'var(--text-muted)', marginTop: '2rem' }}>Sem mensagens.</div>
              )}
              {messages.map((msg, msgIdx) => {
                const isCliente    = msg.type === 'cliente'
                const isAtendente  = msg.type === 'atendente'
                const isLeft       = isCliente
                const isImage      = isCliente && /^(esta imagem|a imagem|esse documento|este documento|essa imagem|o documento|a foto|essa foto)/i.test(msg.content.trim())
                const labelColor   = isCliente ? 'var(--text-muted)' : isAtendente ? '#16A34A' : '#2563EB'
                const prevMsg = messages[msgIdx - 1]
                const showDateDivider = msg.ts && dayKeyTz(msg.ts, companyTz) !== (prevMsg?.ts ? dayKeyTz(prevMsg.ts, companyTz) : null)
                return (
                  <div key={msg.id} data-msg-id={msg.id_mensagem || undefined} data-db-id={msg.id}>
                    {showDateDivider && (
                      <div style={{ display: 'flex', justifyContent: 'center', margin: '14px 0 10px' }}>
                        <div style={{
                          background: 'var(--bg-surface)', border: '1px solid var(--border)',
                          borderRadius: 14, padding: '4px 14px', fontSize: 11.5, fontWeight: 600,
                          color: 'var(--text-muted)', boxShadow: '0 1px 2px rgba(15,23,42,0.06)',
                        }}>
                          {formatDateDivider(msg.ts, companyTz)}
                        </div>
                      </div>
                    )}
                    <div className="msg-label" style={{
                      display: 'flex', alignItems: 'center', gap: 4,
                      justifyContent: isLeft ? 'flex-start' : 'flex-end',
                      color: labelColor,
                    }}>
                      {isCliente
                        ? <><User size={10} /> {resolveName(selected?.phone) !== selected?.phone ? resolveName(selected?.phone) : 'Cliente'}</>
                        : isAtendente
                          ? <><Headset size={10} /> {msg.nome || 'Atendente'}</>
                          : <><Bot size={10} /> IA</>}
                    </div>
                    <div className={`msg-row ${isLeft ? 'ai' : 'client'}`}>
                      {(() => {
                        const media = detectMedia(msg.base64)
                        const rawContent = msg.content || ''
                        // Mídia ainda não baixada (tem_midia nas novas, rótulo emoji nas antigas):
                        // baixa o base64 sob demanda quando a bolha aparece na tela.
                        const lazyKind = announcesMediaKind(rawContent)
                        // (base64 já veio mas não decodifica → não é "pendente": cai no aviso de mídia falhou)
                        const wantsMedia = !media && !msg.base64 && (msg.temMidia === true || (msg.temMidia == null && !!lazyKind))
                        const fileLineMatch = rawContent.match(/^(🎤 Áudio|🖼️ [^\n]+|📄 [^\n]+|🎬 [^\n]+|📎 [^\n]+)(\n([\s\S]*))?$/)
                        const fileLine = fileLineMatch?.[1] || null
                        const extraText = fileLineMatch?.[3]?.trim() || ''
                        const isPlaceholder = !!fileLine
                        const cards = contactCardsOf(msg.contact_card)
                        const loc = locationOf(msg.location)
                        const poll = pollOf(msg)
                        // "📇 Nome" / "📍 ..." / "📊 ..." é só rótulo pra lista/preview — dentro
                        // da bolha o cartão já mostra tudo, então não repete o texto.
                        const contactLabelOnly = cards.length > 0 && /^📇/.test(rawContent.trim())
                        const locationLabelOnly = !!loc && /^📍/.test(rawContent.trim())
                        const pollLabelOnly = !!poll && /^📊/.test(rawContent.trim())
                        const displayContent = (contactLabelOnly || locationLabelOnly || pollLabelOnly) ? '' : (isPlaceholder ? extraText : rawContent)
                        const hasOnlyMedia = (media || wantsMedia) && !displayContent
                        // Só um contato/localização/enquete compartilhado (sem texto/mídia) → bolha "nua"
                        const contactOnly = cards.length > 0 && !displayContent && !media
                        const locationOnly = !!loc && !displayContent && !media && cards.length === 0
                        const pollOnly = !!poll && !displayContent && !media && cards.length === 0 && !loc
                        const bare = hasOnlyMedia || contactOnly || locationOnly || pollOnly
                        const bubbleStyle = isAtendente
                          ? bare
                            ? { background: 'transparent', padding: 0, boxShadow: 'none', border: 'none' }
                            : { background: '#16A34A', color: '#fff', borderBottomRightRadius: 4 }
                          : bare
                            ? { background: 'transparent', padding: 0, boxShadow: 'none', border: 'none' }
                            : {}
                        return (
                          <div className="msg-bubble" style={{ ...bubbleStyle, ...(editingMsgId === msg.id ? { maxWidth: '94%' } : {}) }}>
                            {/* Bloco de citação (respondendo a outra mensagem) */}
                            {(msg.quoted_id_mensagem || msg.quoted_text) && (() => {
                              const orig = msg.quoted_id_mensagem ? messages.find(m => m.id_mensagem === msg.quoted_id_mensagem) : null
                              const origIsCliente = orig ? orig.type === 'cliente' : false
                              let author = !orig ? '' : origIsCliente
                                ? (resolveName(selected?.phone) !== selected?.phone ? resolveName(selected?.phone) : 'Cliente')
                                : (orig.nome || 'Você')
                              // Sem a original carregada, mostra o trecho citado que o WhatsApp mandou.
                              // O quoted_text às vezes vem como "*Andrielly:*\nteste" — separa autor + texto.
                              let origText
                              if (orig) {
                                origText = (orig.content || '').replace(/^\*[^*]+\*:\n?/, '').trim() || ((orig.base64 || orig.temMidia) ? '📎 Mídia' : '')
                              } else {
                                const raw = (msg.quoted_text || '').trim()
                                // quoted_text vem "*Andrielly:*\nteste" (: dentro) ou "*Andrielly*:\n..." (: fora)
                                const m = raw.match(/^\*([^*]+?):?\*:?\s*\n?([\s\S]*)$/)
                                if (m) { author = m[1].replace(/:$/, '').trim(); origText = m[2].trim() }
                                else origText = raw || '(mensagem original)'
                              }
                              const canScroll = !!orig
                              const accent = isAtendente ? 'rgba(255,255,255,0.9)' : '#16A34A'
                              return (
                                <div
                                  onClick={() => canScroll && scrollToOriginal(msg.quoted_id_mensagem)}
                                  title={canScroll ? 'Ir para a mensagem original' : undefined}
                                  style={{
                                    display: 'flex', gap: 8, cursor: canScroll ? 'pointer' : 'default', marginBottom: 6,
                                    background: isAtendente ? 'rgba(255,255,255,0.15)' : 'rgba(22,163,74,0.08)',
                                    borderRadius: 6, padding: '5px 9px', maxWidth: 280,
                                  }}>
                                  <div style={{ width: 3, borderRadius: 2, background: accent, flexShrink: 0 }} />
                                  <div style={{ minWidth: 0 }}>
                                    {author && <div style={{ fontSize: 11, fontWeight: 700, color: accent, marginBottom: 1 }}>{author}</div>}
                                    <div style={{
                                      fontSize: 12, opacity: 0.85,
                                      color: isAtendente ? 'rgba(255,255,255,0.92)' : 'var(--text-secondary)',
                                      overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 260,
                                    }}>{origText}</div>
                                  </div>
                                </div>
                              )
                            })()}
                            {media && (() => {
                              const src = `data:${media.mime};base64,${msg.base64}`
                              if (media.type === 'audio') return (
                                <AudioPlayer src={src} style={{ marginBottom: hasOnlyMedia ? 0 : 6 }} />
                              )
                              if (media.type === 'image') return (
                                <img src={src} alt="mídia" onLoad={stickIfAtBottom} style={{ maxWidth: 280, width: '100%', borderRadius: 8, display: 'block', marginBottom: hasOnlyMedia ? 0 : 6, cursor: 'zoom-in' }}
                                  onClick={() => setLightbox(src)} />
                              )
                              if (media.type === 'video') return (
                                <video controls onLoadedData={stickIfAtBottom} style={{ maxWidth: 280, width: '100%', borderRadius: 8, display: 'block', marginBottom: hasOnlyMedia ? 0 : 6 }}>
                                  <source src={src} type={media.mime} />
                                </video>
                              )
                              if (media.type === 'pdf') {
                                const fileName = (fileLine || '').replace(/^📄\s*/, '').trim() || 'documento.pdf'
                                return (
                                  <a href={src} download={fileName} target="_blank" rel="noreferrer"
                                    style={{
                                      display: 'inline-flex', alignItems: 'center', gap: 10,
                                      background: '#FEF2F2', border: '1px solid #FECACA',
                                      borderRadius: 8, padding: '10px 14px', textDecoration: 'none',
                                      minWidth: 220, marginBottom: hasOnlyMedia ? 0 : 6,
                                    }}>
                                    <div style={{
                                      width: 36, height: 36, borderRadius: 6, background: '#FEE2E2',
                                      display: 'flex', alignItems: 'center', justifyContent: 'center',
                                      color: '#DC2626', fontWeight: 700, fontSize: 11, flexShrink: 0,
                                    }}>PDF</div>
                                    <div style={{ flex: 1, minWidth: 0 }}>
                                      <div style={{ fontSize: 12, fontWeight: 600, color: '#111827', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                        {fileName}
                                      </div>
                                      <div style={{ fontSize: 11, color: '#6B7280' }}>Clique para baixar/abrir</div>
                                    </div>
                                  </a>
                                )
                              }
                              if (media.type === 'doc') {
                                const ext = media.ext || 'docx'
                                const fileName = (fileLine || '').replace(/^(📄|📎)\s*/, '').trim() || `documento.${ext}`
                                const label = media.label || 'DOC'
                                const color = media.color || '#2563EB'
                                return (
                                  <a href={src} download={fileName} target="_blank" rel="noreferrer"
                                    style={{
                                      display: 'inline-flex', alignItems: 'center', gap: 10,
                                      background: '#EFF6FF', border: '1px solid #BFDBFE',
                                      borderRadius: 8, padding: '10px 14px', textDecoration: 'none',
                                      minWidth: 220, marginBottom: hasOnlyMedia ? 0 : 6,
                                    }}>
                                    <div style={{
                                      width: 36, height: 36, borderRadius: 6, background: '#DBEAFE',
                                      display: 'flex', alignItems: 'center', justifyContent: 'center',
                                      color, fontWeight: 700, fontSize: 11, flexShrink: 0,
                                    }}>{label}</div>
                                    <div style={{ flex: 1, minWidth: 0 }}>
                                      <div style={{ fontSize: 12, fontWeight: 600, color: '#111827', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                        {fileName}
                                      </div>
                                      <div style={{ fontSize: 11, color: '#6B7280' }}>Clique para baixar/abrir</div>
                                    </div>
                                  </a>
                                )
                              }
                              return null
                            })()}
                            {wantsMedia && (
                              <LazyMedia
                                id={msg.id}
                                kind={lazyKind || 'image'}
                                onLoaded={(b64) => setMessages(prev => prev.map(m => m.id === msg.id ? { ...m, base64: b64 } : m))}
                              />
                            )}
                            {/* Cartão de contato compartilhado (vCard) */}
                            {cards.map((cc, ci) => (
                              <div key={ci} style={{
                                background: '#fff', border: '1px solid #E9EDF3', borderRadius: 14,
                                overflow: 'hidden', minWidth: 248, maxWidth: 290,
                                marginBottom: displayContent ? 6 : 0,
                                boxShadow: '0 1px 2px rgba(15,23,42,0.05), 0 8px 20px -8px rgba(15,23,42,0.14)',
                              }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '14px 15px 13px' }}>
                                  <div style={{ position: 'relative', flexShrink: 0 }}>
                                    <div style={{
                                      width: 46, height: 46, borderRadius: '50%',
                                      background: 'linear-gradient(140deg, #EFF5FF 0%, #DBE8FF 100%)',
                                      boxShadow: 'inset 0 0 0 1px rgba(37,99,235,0.14)',
                                      display: 'flex', alignItems: 'center', justifyContent: 'center',
                                      color: '#2563EB', fontWeight: 800, fontSize: 18, letterSpacing: '-0.02em',
                                    }}>
                                      {cc.name ? cc.name.trim().charAt(0).toUpperCase() : <User size={20} />}
                                    </div>
                                    <div style={{
                                      position: 'absolute', right: -2, bottom: -2, width: 18, height: 18, borderRadius: '50%',
                                      background: '#2563EB', border: '2px solid #fff',
                                      display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#fff',
                                    }}>
                                      <User size={9} strokeWidth={2.6} />
                                    </div>
                                  </div>
                                  <div style={{ minWidth: 0, flex: 1 }}>
                                    <div style={{ fontSize: 9.5, fontWeight: 800, letterSpacing: '0.09em', color: '#9AA6B6', textTransform: 'uppercase', marginBottom: 1 }}>Contato</div>
                                    <div style={{ fontSize: 14, fontWeight: 700, color: '#0F172A', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', lineHeight: 1.25 }}>{cc.name}</div>
                                    <div style={{ fontSize: 12.5, color: '#64748B', fontVariantNumeric: 'tabular-nums', marginTop: 1 }}>{cc.phone || 'sem número'}</div>
                                  </div>
                                </div>
                                <div style={{ display: 'flex', borderTop: '1px solid #EEF1F6' }}>
                                  <button
                                    onClick={e => { e.stopPropagation(); if (cc.digits) navigate(`/painel/conversas?contact=${cc.digits}`) }}
                                    disabled={!cc.digits}
                                    onMouseEnter={e => { if (cc.digits) e.currentTarget.style.background = '#F0FDF4' }}
                                    onMouseLeave={e => { e.currentTarget.style.background = 'transparent' }}
                                    style={{ flex: 1, padding: '10px 8px', border: 'none', borderRight: '1px solid #EEF1F6', background: 'transparent', color: cc.digits ? '#16A34A' : '#B6C0CE', fontWeight: 700, fontSize: 12.5, cursor: cc.digits ? 'pointer' : 'default', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6, transition: 'background 0.12s' }}>
                                    <MessageSquare size={14} /> Conversar
                                  </button>
                                  <button
                                    onClick={e => { e.stopPropagation(); if (!cc.digits) return; const existing = savedContacts[cc.digits]; setSaveContactModal({ id: existing?.id || null, numero: cc.digits, nome: existing?.nome || cc.name || '', notes: '' }) }}
                                    disabled={!cc.digits}
                                    onMouseEnter={e => { if (cc.digits) e.currentTarget.style.background = '#EFF6FF' }}
                                    onMouseLeave={e => { e.currentTarget.style.background = 'transparent' }}
                                    style={{ flex: 1, padding: '10px 8px', border: 'none', background: 'transparent', color: cc.digits ? '#2563EB' : '#B6C0CE', fontWeight: 700, fontSize: 12.5, cursor: cc.digits ? 'pointer' : 'default', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6, transition: 'background 0.12s' }}>
                                    <UserPlus size={14} /> Salvar
                                  </button>
                                </div>
                              </div>
                            ))}
                            {/* Cartão de localização (pin) */}
                            {loc && (
                              <a href={loc.url} target="_blank" rel="noreferrer"
                                onClick={e => e.stopPropagation()}
                                style={{
                                  display: 'block', textDecoration: 'none',
                                  background: '#fff', border: '1px solid #E9EDF3', borderRadius: 14,
                                  overflow: 'hidden', minWidth: 240, maxWidth: 290,
                                  marginBottom: displayContent ? 6 : 0,
                                  boxShadow: '0 1px 2px rgba(15,23,42,0.05), 0 8px 20px -8px rgba(15,23,42,0.14)',
                                }}>
                                <div style={{
                                  height: 74, background: 'linear-gradient(135deg, #E6F4EA 0%, #D3EAF7 100%)',
                                  position: 'relative', display: 'flex', alignItems: 'center', justifyContent: 'center',
                                  borderBottom: '1px solid #EEF1F6',
                                }}>
                                  {/* linhas sutis de "mapa" */}
                                  <div style={{ position: 'absolute', inset: 0, opacity: 0.5, backgroundImage: 'linear-gradient(0deg, rgba(255,255,255,0.6) 1px, transparent 1px), linear-gradient(90deg, rgba(255,255,255,0.6) 1px, transparent 1px)', backgroundSize: '22px 22px' }} />
                                  <div style={{
                                    width: 40, height: 40, borderRadius: '50%', background: '#DC2626',
                                    display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#fff',
                                    boxShadow: '0 4px 10px -2px rgba(220,38,38,0.5)', zIndex: 1,
                                  }}>
                                    <MapPin size={20} fill="#fff" />
                                  </div>
                                </div>
                                <div style={{ padding: '11px 14px 8px' }}>
                                  <div style={{ fontSize: 9.5, fontWeight: 800, letterSpacing: '0.09em', color: '#9AA6B6', textTransform: 'uppercase', marginBottom: 2 }}>Localização</div>
                                  <div style={{ fontSize: 14, fontWeight: 700, color: '#0F172A', lineHeight: 1.25 }}>{loc.name || 'Local compartilhado'}</div>
                                  {loc.address && <div style={{ fontSize: 12.5, color: '#64748B', marginTop: 1 }}>{loc.address}</div>}
                                </div>
                                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6, borderTop: '1px solid #EEF1F6', padding: '9px 8px', color: '#2563EB', fontWeight: 700, fontSize: 12.5 }}>
                                  <ExternalLink size={14} /> Abrir no mapa
                                </div>
                              </a>
                            )}
                            {/* Enquete (poll) — confirmação de presença ou qualquer votação */}
                            {poll && (
                              <div style={{
                                background: '#fff', border: '1px solid #E9EDF3', borderRadius: 14,
                                overflow: 'hidden', minWidth: 248, maxWidth: 300,
                                marginBottom: displayContent ? 6 : 0,
                                boxShadow: '0 1px 2px rgba(15,23,42,0.05), 0 8px 20px -8px rgba(15,23,42,0.14)',
                              }}>
                                <div style={{ padding: '13px 15px 10px' }}>
                                  <div style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 9.5, fontWeight: 800, letterSpacing: '0.09em', color: '#9AA6B6', textTransform: 'uppercase', marginBottom: 5 }}>
                                    <BarChart3 size={11} /> Enquete
                                  </div>
                                  <div style={{ fontSize: 14, fontWeight: 700, color: '#0F172A', lineHeight: 1.3 }}>{poll.name}</div>
                                  <div style={{ fontSize: 11, color: '#94A3B8', marginTop: 3, display: 'flex', alignItems: 'center', gap: 4 }}>
                                    <Check size={11} /> {poll.selectableCount > 1 ? `Selecione até ${poll.selectableCount} opções` : 'Selecione uma opção'}
                                  </div>
                                </div>
                                <div style={{ padding: '2px 15px 13px', display: 'flex', flexDirection: 'column', gap: 11 }}>
                                  {poll.options.map((o, oi) => {
                                    const pct = poll.total > 0 ? Math.round((o.votes / poll.total) * 100) : 0
                                    return (
                                      <div key={oi}>
                                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                          <div style={{ width: 15, height: 15, borderRadius: '50%', border: '1.5px solid #CBD5E1', flexShrink: 0 }} />
                                          <div style={{ flex: 1, fontSize: 12.5, color: '#1E293B', fontWeight: 500, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{o.text}</div>
                                          <div style={{ fontSize: 11.5, color: '#94A3B8', fontVariantNumeric: 'tabular-nums', flexShrink: 0 }}>{o.votes}</div>
                                        </div>
                                        <div style={{ height: 4, borderRadius: 2, background: '#F1F5F9', marginTop: 5, overflow: 'hidden' }}>
                                          <div style={{ height: '100%', width: `${pct}%`, background: '#16A34A', borderRadius: 2, transition: 'width 0.3s' }} />
                                        </div>
                                      </div>
                                    )
                                  })}
                                </div>
                                <div style={{ borderTop: '1px solid #EEF1F6', padding: '8px 15px', fontSize: 11, color: '#94A3B8', textAlign: 'center' }}>
                                  {poll.total} {poll.total === 1 ? 'voto' : 'votos'}
                                </div>
                              </div>
                            )}
                            {isAtendente && editingMsgId === msg.id ? (
                              <div style={{ width: '100%', minWidth: 'min(400px, 78vw)' }}>
                                <textarea
                                  autoFocus
                                  rows={5}
                                  value={editingText}
                                  onChange={e => setEditingText(e.target.value)}
                                  onKeyDown={e => {
                                    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); handleSaveEdit(msg) }
                                    if (e.key === 'Escape') { setEditingMsgId(null); setEditingText('') }
                                  }}
                                  style={{
                                    width: '100%', minHeight: 120, maxHeight: 340, overflowY: 'auto', boxSizing: 'border-box',
                                    background: 'rgba(255,255,255,0.15)',
                                    border: '1.5px solid rgba(255,255,255,0.45)',
                                    borderRadius: 8, padding: '9px 11px',
                                    color: '#fff', fontSize: 14,
                                    lineHeight: 1.5, resize: 'vertical',
                                    fontFamily: 'inherit', outline: 'none',
                                  }}
                                />
                                <div style={{ display: 'flex', gap: 6, marginTop: 7, justifyContent: 'flex-end' }}>
                                  <button
                                    onClick={() => { setEditingMsgId(null); setEditingText('') }}
                                    style={{
                                      fontSize: 11, fontWeight: 600, padding: '4px 11px',
                                      borderRadius: 6, border: '1px solid rgba(255,255,255,0.3)',
                                      background: 'transparent', color: 'rgba(255,255,255,0.8)', cursor: 'pointer',
                                    }}
                                  >Cancelar</button>
                                  <button
                                    onClick={() => handleSaveEdit(msg)}
                                    disabled={savingEdit}
                                    style={{
                                      fontSize: 11, fontWeight: 700, padding: '4px 13px',
                                      borderRadius: 6, border: 'none',
                                      background: 'rgba(255,255,255,0.92)', color: '#16A34A',
                                      cursor: savingEdit ? 'default' : 'pointer',
                                      opacity: savingEdit ? 0.65 : 1,
                                    }}
                                  >{savingEdit ? 'Salvando...' : 'Salvar'}</button>
                                </div>
                              </div>
                            ) : displayContent ? (
                              <span style={{ whiteSpace: 'pre-wrap', ...(msg.apagada ? { textDecoration: 'line-through', opacity: 0.6 } : {}) }}>
                                {renderTextWithLinks(displayContent, {
                                  color: isAtendente ? 'rgba(255,255,255,0.9)' : '#2563EB',
                                  textDecoration: 'underline',
                                  wordBreak: 'break-all',
                                })}
                              </span>
                            ) : (!media && !wantsMedia && !fileLine && cards.length === 0 && !loc && !poll && !msg.apagada) ? (
                              // Mensagem sem texto, sem mídia reconhecida e sem nenhum outro tipo de
                              // conteúdo — a bolha ficava um retângulo colorido vazio, sem explicação
                              // (isso é o que o usuário via como "não salvou"/"não aparece"). Na
                              // prática é falha no download/anexo da mídia lá na origem (Evolution/n8n),
                              // não dá pra recuperar o conteúdo aqui — só deixa o problema visível.
                              <div style={{ fontSize: 11.5, fontStyle: 'italic', display: 'flex', alignItems: 'center', gap: 4, color: isAtendente ? 'rgba(255,255,255,0.85)' : '#DC2626' }}>
                                <AlertCircle size={11} /> Mídia não pôde ser carregada
                              </div>
                            ) : null}
                            {/* Mesmo problema acima, mas pra quando TEM a legenda tipo "📄 nome.pdf"
                                (isPlaceholder=true) e mesmo assim a mídia não decodificou — esse é o
                                caso real do PDF que não aparece: o branch acima não cobria porque
                                exige !fileLine, e aqui fileLine existe. Fica como aviso à parte,
                                independente do texto, igual os avisos de apagada/não entregue abaixo. */}
                            {!media && !wantsMedia && fileLine && cards.length === 0 && !loc && !poll && !msg.apagada && (
                              <div style={{ fontSize: 11.5, fontWeight: 600, marginTop: displayContent ? 6 : 0, display: 'flex', alignItems: 'center', gap: 4, color: isAtendente ? 'rgba(255,255,255,0.85)' : '#DC2626' }}>
                                <AlertCircle size={11} /> {fileLine} — não pôde ser carregado
                              </div>
                            )}
                            {msg.apagada && (
                              <div style={{ fontSize: 10.5, fontStyle: 'italic', opacity: 0.7, marginTop: displayContent ? 4 : 0, display: 'flex', alignItems: 'center', gap: 4 }}>
                                <Trash2 size={10} /> {isCliente ? 'mensagem apagada pelo cliente' : 'mensagem apagada'}
                              </div>
                            )}
                            {(msg.falhou || msg.send_error_at) && (
                              <div style={{ fontSize: 10.5, fontWeight: 700, marginTop: 4, display: 'flex', alignItems: 'center', gap: 4, color: isAtendente ? '#FCA5A5' : '#DC2626' }}
                                title={msg.send_error_at ? `A Evolution reportou erro de entrega às ${formatMsgTime(msg.send_error_at, companyTz)}` : undefined}>
                                <AlertCircle size={10} /> não entregue no WhatsApp
                                {canResend(msg) && (
                                  <button onClick={() => resendMessage(msg)} disabled={msg.retrying}
                                    style={{ marginLeft: 6, display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 10.5, fontWeight: 700, padding: '1px 8px', borderRadius: 20, border: 'none', background: '#fff', color: '#B91C1C', cursor: msg.retrying ? 'default' : 'pointer', opacity: msg.retrying ? 0.7 : 1 }}>
                                    {msg.retrying ? 'Reenviando…' : <><RotateCw size={10} /> Reenviar</>}
                                  </button>
                                )}
                              </div>
                            )}
                            {msg.incerto && !msg.falhou && !msg.send_error_at && (
                              <div style={{ fontSize: 10.5, fontWeight: 700, marginTop: 4, display: 'flex', alignItems: 'center', gap: 4, color: isAtendente ? '#FDE68A' : '#D97706' }}
                                title="A mensagem foi salva e provavelmente enviada, mas o servidor não confirmou. Confira no WhatsApp antes de reenviar.">
                                <AlertCircle size={10} /> entrega não confirmada
                                {canResend(msg) && (
                                  <button onClick={() => resendMessage(msg)} disabled={msg.retrying}
                                    title="Confira no WhatsApp antes: se a mensagem chegou, reenviar duplica."
                                    style={{ marginLeft: 6, display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 10.5, fontWeight: 700, padding: '1px 8px', borderRadius: 20, border: 'none', background: '#fff', color: '#B45309', cursor: msg.retrying ? 'default' : 'pointer', opacity: msg.retrying ? 0.7 : 1 }}>
                                    {msg.retrying ? 'Reenviando…' : <><RotateCw size={10} /> Reenviar</>}
                                  </button>
                                )}
                              </div>
                            )}
                          </div>
                        )
                      })()}
                    </div>
                    {msg.reaction && (
                      <div style={{ display: 'flex', justifyContent: isLeft ? 'flex-start' : 'flex-end', marginTop: -5, marginBottom: 3 }}>
                        <div style={{
                          background: '#fff', border: '1px solid var(--border)', borderRadius: 20,
                          padding: '0 8px', height: 23, minWidth: 27, display: 'inline-flex',
                          alignItems: 'center', justifyContent: 'center', fontSize: 14.5, lineHeight: '23px',
                          boxShadow: '0 1px 3px rgba(0,0,0,0.18)',
                        }} title={isCliente ? 'Reação' : 'Reação do cliente'}>
                          {msg.reaction}
                        </div>
                      </div>
                    )}
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: isLeft ? 'flex-start' : 'flex-end', gap: 5 }}>
                      {!msg.apagada && editingMsgId !== msg.id && (
                        <button
                          onClick={() => startReply(msg)}
                          title="Responder"
                          style={{
                            display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                            width: 18, height: 18, borderRadius: 4, border: 'none',
                            background: 'transparent', cursor: 'pointer',
                            color: '#16A34A', opacity: 0.6, padding: 0,
                            transition: 'opacity 0.15s',
                          }}
                          onMouseEnter={e => e.currentTarget.style.opacity = '1'}
                          onMouseLeave={e => e.currentTarget.style.opacity = '0.6'}
                        >
                          <Reply size={12} />
                        </button>
                      )}
                      {!msg.apagada && editingMsgId !== msg.id && (msg.content || '').trim() && (
                        <button
                          onClick={() => copyMessageText(msg)}
                          title="Copiar texto"
                          style={{
                            display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                            width: 18, height: 18, borderRadius: 4, border: 'none',
                            background: 'transparent', cursor: 'pointer',
                            color: 'var(--text-muted)', opacity: 0.55, padding: 0,
                            transition: 'opacity 0.15s',
                          }}
                          onMouseEnter={e => e.currentTarget.style.opacity = '1'}
                          onMouseLeave={e => e.currentTarget.style.opacity = '0.55'}
                        >
                          <Copy size={10} />
                        </button>
                      )}
                      {isAtendente && !msg.base64 && !msg.temMidia && !msg.apagada && editingMsgId !== msg.id && (
                        <button
                          onClick={() => { setEditingMsgId(msg.id); setEditingText(msg.content || '') }}
                          title="Editar mensagem"
                          style={{
                            display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                            width: 18, height: 18, borderRadius: 4, border: 'none',
                            background: 'transparent', cursor: 'pointer',
                            color: 'var(--text-muted)', opacity: 0.55, padding: 0,
                            transition: 'opacity 0.15s',
                          }}
                          onMouseEnter={e => e.currentTarget.style.opacity = '1'}
                          onMouseLeave={e => e.currentTarget.style.opacity = '0.55'}
                        >
                          <Pencil size={10} />
                        </button>
                      )}
                      {!isCliente && !msg.apagada && editingMsgId !== msg.id && (
                        <button
                          onClick={() => setConfirmDelMsg(msg)}
                          title="Apagar mensagem"
                          style={{
                            display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                            width: 18, height: 18, borderRadius: 4, border: 'none',
                            background: 'transparent', cursor: 'pointer',
                            color: '#DC2626', opacity: 0.5, padding: 0,
                            transition: 'opacity 0.15s',
                          }}
                          onMouseEnter={e => e.currentTarget.style.opacity = '1'}
                          onMouseLeave={e => e.currentTarget.style.opacity = '0.5'}
                        >
                          <Trash2 size={10} />
                        </button>
                      )}
                      {msg.ts && (
                        <div className="msg-time" style={{ textAlign: isLeft ? 'left' : 'right' }}>
                          {formatMsgTime(msg.ts, companyTz)}
                        </div>
                      )}
                      {/* Status de entrega/leitura — sempre 2 tiques: cinza (enviado) ou azul (lido) */}
                      {!isCliente && !msg.falhou && !msg.send_error_at && !msg.apagada && (
                        <span
                          title={msg.read_at ? `Lido às ${formatMsgTime(msg.read_at, companyTz)}` : 'Enviado'}
                          style={{ display: 'inline-flex', color: msg.read_at ? '#0EA5E9' : 'var(--text-secondary)', opacity: 1 }}>
                          <CheckCheck size={15} strokeWidth={2.5} />
                        </span>
                      )}
                    </div>
                  </div>
                )
              })}
              <div ref={bottomRef} />
            </div>

            {!isClosed && (
              <div style={{ padding: '12px 18px calc(16px + env(safe-area-inset-bottom, 0px))', borderTop: '0.5px solid var(--border)', background: 'var(--bg-surface)', flexShrink: 0 }}>
                {/* Faixa "Respondendo" — mostra a mensagem citada acima do input */}
                {replyingTo && (
                  <div style={{
                    display: 'flex', alignItems: 'center', gap: 10,
                    background: '#F0FDF4', borderLeft: '3px solid #16A34A',
                    borderRadius: 6, padding: '7px 12px', marginBottom: 8,
                  }}>
                    <Reply size={14} style={{ color: '#16A34A', flexShrink: 0 }} />
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: 11, fontWeight: 700, color: '#16A34A' }}>
                        Respondendo {['atendente','humano','ia','bot'].includes((replyingTo.type||'').toLowerCase()) ? 'à sua mensagem' : 'ao cliente'}
                      </div>
                      <div style={{ fontSize: 12, color: 'var(--text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {replyingTo.content || '(mídia)'}
                      </div>
                    </div>
                    <button onClick={() => setReplyingTo(null)} title="Cancelar resposta"
                      style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', padding: 2, flexShrink: 0 }}>
                      <X size={15} />
                    </button>
                  </div>
                )}
                {attachedFiles.length > 0 && (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
                    {attachedFiles.map((af, idx) => (
                      <div key={idx} style={{
                        display: 'flex', alignItems: 'center', gap: 8,
                        background: '#EFF6FF', border: '1px solid #BFDBFE',
                        borderRadius: 8, padding: '6px 8px',
                      }}>
                        {af.kind === 'image' ? (
                          <img src={`data:${af.mime};base64,${af.base64}`} alt={af.name}
                            style={{ width: 40, height: 40, objectFit: 'cover', borderRadius: 6, flexShrink: 0 }} />
                        ) : af.kind === 'video' ? (
                          <div style={{ width: 40, height: 40, borderRadius: 6, background: '#EDE9FE', color: '#7C3AED', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}><Film size={18} /></div>
                        ) : (
                          <div style={{ width: 40, height: 40, borderRadius: 6, background: af.kind === 'pdf' ? '#FEE2E2' : '#E5E7EB', color: af.kind === 'pdf' ? '#DC2626' : '#6B7280', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}><FileText size={18} /></div>
                        )}
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 140 }}>{af.name}</div>
                          <div style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                            {af.size >= 1024 * 1024 ? (af.size / (1024 * 1024)).toFixed(1) + ' MB' : (af.size / 1024).toFixed(0) + ' KB'}
                          </div>
                        </div>
                        <button onClick={() => discardFile(idx)} title="Remover"
                          style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', background: '#FEF2F2', border: '1px solid #FECACA', color: '#DC2626', borderRadius: 6, width: 24, height: 24, cursor: 'pointer', flexShrink: 0 }}>
                          <X size={13} />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
                {recordedAudio && (
                  <div style={{
                    display: 'flex', alignItems: 'center', gap: 10,
                    background: '#F0FDF4', border: '1px solid #BBF7D0',
                    borderRadius: 8, padding: '8px 12px', marginBottom: 8,
                  }}>
                    <AudioPlayer src={`data:${recordedAudio.mime};base64,${recordedAudio.base64}`} style={{ flex: 1 }} />
                    <button onClick={discardAudio} title="Descartar áudio"
                      style={{
                        display: 'inline-flex', alignItems: 'center', gap: 4,
                        background: '#FEF2F2', border: '1px solid #FECACA',
                        color: '#DC2626', borderRadius: 6, padding: '5px 10px',
                        fontSize: 11, fontWeight: 600, cursor: 'pointer', flexShrink: 0,
                      }}>
                      <Trash2 size={11} /> Descartar
                    </button>
                  </div>
                )}
                {recording && (
                  <div style={{
                    display: 'flex', alignItems: 'center', gap: 10,
                    background: '#FEF2F2', border: '1px solid #FECACA',
                    borderRadius: 8, padding: '8px 12px', marginBottom: 8,
                    fontSize: 12, color: '#DC2626', fontWeight: 600,
                  }}>
                    <span style={{ width: 8, height: 8, borderRadius: '50%', background: '#DC2626', animation: 'pulse-dot 1.2s infinite' }} />
                    Gravando... {String(Math.floor(recordTime / 60)).padStart(2, '0')}:{String(recordTime % 60).padStart(2, '0')}
                    <button onClick={() => stopRecording()} title="Parar e ouvir antes de enviar" style={{
                      marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 5,
                      background: '#fff', color: '#DC2626', border: '1px solid #FECACA',
                      borderRadius: 6, padding: '5px 12px', fontSize: 11, fontWeight: 700, cursor: 'pointer',
                    }}>
                      <Square size={11} /> Parar
                    </button>
                    <button onClick={() => handleSend()} disabled={sending || !canRespond(selected)} title="Parar e enviar o áudio" style={{
                      display: 'inline-flex', alignItems: 'center', gap: 5,
                      background: '#16A34A', color: '#fff', border: 'none',
                      borderRadius: 6, padding: '5px 12px', fontSize: 11, fontWeight: 700, cursor: 'pointer',
                    }}>
                      <Send size={11} /> Enviar
                    </button>
                  </div>
                )}
                <div className="chat-composer-row" style={{ display: 'flex', gap: 8, marginBottom: 10, position: 'relative' }}>
                  {/* Emoji picker popup */}
                  {showEmoji && (
                    <div ref={emojiPickerRef} style={{ position: 'absolute', bottom: 'calc(100% + 8px)', left: 0, zIndex: 9999 }}>
                      <Suspense fallback={<div style={{ width: 320, height: 380, background: '#fff', border: '1px solid var(--border)', borderRadius: 8 }} />}>
                        <EmojiPicker
                          onEmojiClick={({ emoji }) => {
                            setMsgText(prev => prev + emoji)
                            setShowEmoji(false)
                          }}
                          searchPlaceholder="Buscar emoji..."
                          skinTonesDisabled
                          height={380}
                          width={320}
                          previewConfig={{ showPreview: false }}
                        />
                      </Suspense>
                    </div>
                  )}
                  <input
                    ref={fileInputRef}
                    type="file"
                    multiple
                    accept="image/*,application/pdf,video/*"
                    style={{ display: 'none' }}
                    onChange={handlePickFile}
                  />
                  <textarea
                    ref={composerRef}
                    rows={1}
                    className="nx-input chat-composer-input"
                    style={{ flex: 1, minWidth: 0, resize: 'none', minHeight: 38, maxHeight: 120, overflowY: 'auto', lineHeight: 1.4, fontFamily: 'inherit' }}
                    placeholder={
                      !canRespond(selected) ? "Conversa está com outro atendente — você não pode responder"
                      : recordedAudio ? "Mensagem opcional para acompanhar o áudio..."
                      : attachedFiles.length ? (attachedFiles.length > 1 ? "Legenda (vai na última imagem)..." : "Mensagem opcional para acompanhar o arquivo...")
                      : "Digite uma mensagem...  (Shift+Enter pula linha)"
                    }
                    value={msgText}
                    onChange={e => setMsgText(e.target.value)}
                    onPaste={handlePaste}
                    onKeyDown={e => {
                      if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault()
                        handleSend()
                      }
                      if (e.key === 'Escape' && replyingTo) { setReplyingTo(null) }
                    }}
                    // NÃO desabilita durante o envio: a caixa continua focada e já dá
                    // pra digitar a próxima (o texto é limpo no início do handleSend).
                    disabled={recording || !canRespond(selected)}
                  />
                  {!recording && !recordedAudio && !attachedFiles.length && (
                    <>
                      <button
                        onClick={() => setShowEmoji(v => !v)}
                        title="Emojis"
                        disabled={!canRespond(selected)}
                        style={{
                          padding: '0 12px', flexShrink: 0,
                          background: showEmoji ? '#FEF9C3' : '#fff',
                          border: `1px solid ${showEmoji ? '#FDE047' : 'var(--border)'}`,
                          borderRadius: 8, fontSize: 17, lineHeight: 1,
                          cursor: canRespond(selected) ? 'pointer' : 'not-allowed',
                          opacity: canRespond(selected) ? 1 : 0.45,
                          display: 'inline-flex', alignItems: 'center',
                        }}
                      >
                        😊
                      </button>
                      <QuickMessages
                        instancia={instance}
                        onSelect={text => setMsgText(prev => prev ? prev + ' ' + text : text)}
                      />
                      <button
                        onClick={() => fileInputRef.current?.click()}
                        title="Anexar imagem, PDF ou vídeo"
                        disabled={!canRespond(selected)}
                        style={{
                          padding: '0 14px', flexShrink: 0,
                          background: '#fff', border: '1px solid var(--border)',
                          borderRadius: 8, color: '#6B7280',
                          cursor: canRespond(selected) ? 'pointer' : 'not-allowed',
                          opacity: canRespond(selected) ? 1 : 0.45,
                          display: 'inline-flex', alignItems: 'center',
                        }}
                      >
                        <Paperclip size={15} />
                      </button>
                      <button
                        onClick={startRecording}
                        title="Gravar áudio"
                        disabled={!canRespond(selected)}
                        style={{
                          padding: '0 14px', flexShrink: 0,
                          background: '#fff', border: '1px solid var(--border)',
                          borderRadius: 8, color: '#6B7280',
                          cursor: canRespond(selected) ? 'pointer' : 'not-allowed',
                          opacity: canRespond(selected) ? 1 : 0.45,
                          display: 'inline-flex', alignItems: 'center',
                        }}
                      >
                        <Mic size={15} />
                      </button>
                      <button
                        onClick={() => setLocationModal({ input: '', name: '', address: '' })}
                        title="Enviar localização"
                        disabled={!canRespond(selected)}
                        style={{
                          padding: '0 14px', flexShrink: 0,
                          background: '#fff', border: '1px solid var(--border)',
                          borderRadius: 8, color: '#6B7280',
                          cursor: canRespond(selected) ? 'pointer' : 'not-allowed',
                          opacity: canRespond(selected) ? 1 : 0.45,
                          display: 'inline-flex', alignItems: 'center',
                        }}
                      >
                        <MapPin size={15} />
                      </button>
                    </>
                  )}
                  {/* Enviar também vale durante a gravação: para e já manda o áudio. */}
                  <button
                    className="nx-btn-primary"
                    style={{ padding: '0 16px', flexShrink: 0 }}
                    onClick={() => handleSend()}
                    title={recording ? 'Parar e enviar o áudio' : 'Enviar'}
                    disabled={(!msgText.trim() && !recordedAudio && !attachedFiles.length && !recording) || sending || !canRespond(selected)}
                  >
                    <Send size={14} />
                  </button>
                </div>
                <a
                  href={`https://wa.me/${selected.phone}`}
                  target="_blank" rel="noreferrer"
                  style={{
                    display: 'inline-flex', alignItems: 'center', gap: 8,
                    background: '#25D366', color: '#fff', borderRadius: 8,
                    padding: '9px 18px', fontSize: 13, fontWeight: 600,
                    textDecoration: 'none', boxShadow: '0 1px 4px rgba(37,211,102,0.3)',
                  }}
                >
                  <PhoneCall size={15} /> WhatsApp
                </a>
                {session?.company?.digisac_url && (
                  <a
                    href={session.company.digisac_url}
                    target="_blank" rel="noreferrer"
                    style={{
                      display: 'inline-flex', alignItems: 'center', gap: 8,
                      background: '#7C3AED', color: '#fff', borderRadius: 8,
                      padding: '9px 18px', fontSize: 13, fontWeight: 600,
                      textDecoration: 'none', boxShadow: '0 1px 4px rgba(124,58,237,0.3)',
                    }}
                  >
                    <PhoneCall size={15} /> Digisac
                  </a>
                )}
              </div>
            )}
          </>
        )}
      </div>

      {contextMenu && createPortal(
        <div style={{
          position: 'fixed', left: contextMenu.x, top: contextMenu.y, zIndex: 99998,
          background: '#fff', border: '1px solid var(--border)',
          borderRadius: 8, boxShadow: '0 6px 24px rgba(0,0,0,0.12)',
          padding: 4, minWidth: 180,
        }}
        onClick={e => e.stopPropagation()}
        >
          {(() => {
            const cleanNum = contextMenu.contact.phone.replace(/\D/g, '')
            const saved = savedContacts[cleanNum]
            const isUnread = unreadCounts[contextMenu.contact.session_id] > 0
            const itemStyle = {
              display: 'flex', alignItems: 'center', gap: 8, width: '100%',
              padding: '8px 12px', border: 'none', background: 'transparent',
              fontSize: 13, color: 'var(--text-primary)', cursor: 'pointer',
              borderRadius: 6, textAlign: 'left',
            }
            const hoverOn  = e => e.currentTarget.style.background = '#F8FAFC'
            const hoverOff = e => e.currentTarget.style.background = 'transparent'
            return (
              <>
                <button
                  onClick={() => openSaveContact(contextMenu.contact)}
                  style={itemStyle}
                  onMouseEnter={hoverOn}
                  onMouseLeave={hoverOff}
                >
                  <User size={13} />
                  {saved ? 'Editar paciente' : 'Salvar paciente'}
                </button>
                <button
                  onClick={() => isUnread
                    ? handleMarkRead(contextMenu.contact)
                    : handleMarkUnread(contextMenu.contact)}
                  style={itemStyle}
                  onMouseEnter={hoverOn}
                  onMouseLeave={hoverOff}
                >
                  {isUnread ? <MailOpen size={13} /> : <Mail size={13} />}
                  {isUnread ? 'Marcar como lida' : 'Marcar como não lida'}
                </button>
              </>
            )
          })()}
        </div>
      , document.body)}

      {saveContactModal && createPortal(
        <div style={{
          position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.4)',
          display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 9999,
          backdropFilter: 'blur(4px)', padding: '1.5rem',
        }}>
          <div className="nx-card" style={{ width: '100%', maxWidth: 420 }}>
            <div style={{ padding: '1.25rem 1.5rem', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <div>
                <div style={{ fontWeight: 700, fontSize: 15, color: 'var(--text-primary)' }}>
                  {saveContactModal.id ? 'Editar contato' : 'Salvar contato'}
                </div>
                <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2, fontFamily: 'monospace' }}>
                  {saveContactModal.numero}
                </div>
              </div>
              <button style={{ background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer' }} onClick={() => setSaveContactModal(null)}>
                <X size={16} />
              </button>
            </div>
            <div style={{ padding: '1.25rem 1.5rem', display: 'flex', flexDirection: 'column', gap: 14 }}>
              <div>
                <label style={{ display: 'block', fontSize: 11, fontWeight: 500, color: 'var(--text-muted)', marginBottom: 5, textTransform: 'uppercase', letterSpacing: '0.05em' }}>Nome</label>
                <input className="nx-input" autoFocus placeholder="Ex: João Silva"
                  value={saveContactModal.nome}
                  onChange={e => setSaveContactModal(p => ({ ...p, nome: e.target.value }))}
                  onKeyDown={e => e.key === 'Enter' && handleSaveContact()} />
              </div>
              <div>
                <label style={{ display: 'block', fontSize: 11, fontWeight: 500, color: 'var(--text-muted)', marginBottom: 5, textTransform: 'uppercase', letterSpacing: '0.05em' }}>Notas (opcional)</label>
                <textarea className="nx-input" rows={3} placeholder="Anotações sobre este contato..."
                  value={saveContactModal.notes || ''}
                  onChange={e => setSaveContactModal(p => ({ ...p, notes: e.target.value }))} />
              </div>
            </div>
            <div style={{ padding: '1rem 1.5rem', borderTop: '1px solid var(--border)', display: 'flex', gap: 10 }}>
              <button className="nx-btn-ghost" style={{ flex: 1 }} onClick={() => setSaveContactModal(null)}>Cancelar</button>
              <button className="nx-btn-primary" style={{ flex: 1, justifyContent: 'center' }}
                onClick={handleSaveContact}
                disabled={!saveContactModal.nome.trim() || savingContact}>
                {savingContact ? 'Salvando...' : 'Salvar'}
              </button>
            </div>
          </div>
        </div>
      , document.body)}

      {locationModal && createPortal(
        (() => {
          const coords = parseLatLng(locationModal.input)
          return (
            <div style={{
              position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.4)',
              display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 9999,
              backdropFilter: 'blur(4px)', padding: '1.5rem',
            }}>
              <div className="nx-card" style={{ width: '100%', maxWidth: 440 }}>
                <div style={{ padding: '1.25rem 1.5rem', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <MapPin size={18} style={{ color: '#DC2626' }} />
                    <div style={{ fontWeight: 700, fontSize: 15, color: 'var(--text-primary)' }}>Enviar localização</div>
                  </div>
                  <button style={{ background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer' }} onClick={() => setLocationModal(null)}>
                    <X size={16} />
                  </button>
                </div>
                <div style={{ padding: '1.25rem 1.5rem', display: 'flex', flexDirection: 'column', gap: 14 }}>
                  <div>
                    <label style={{ display: 'block', fontSize: 11, fontWeight: 500, color: 'var(--text-muted)', marginBottom: 5, textTransform: 'uppercase', letterSpacing: '0.05em' }}>Link do Google Maps ou coordenadas</label>
                    <textarea className="nx-input" rows={2} autoFocus
                      placeholder="Cole o link do Google Maps  (ou: -8.7616, -63.9022)"
                      value={locationModal.input}
                      onChange={e => setLocationModal(p => ({ ...p, input: e.target.value }))} />
                    {locationModal.input.trim() && (
                      coords
                        ? <div style={{ fontSize: 11.5, color: '#16A34A', marginTop: 6, display: 'flex', alignItems: 'center', gap: 5, fontWeight: 600 }}>
                            <CheckCircle2 size={13} /> Coordenadas encontradas: {coords.lat.toFixed(5)}, {coords.lng.toFixed(5)}
                          </div>
                        : <div style={{ fontSize: 11.5, color: '#D97706', marginTop: 6, lineHeight: 1.5 }}>
                            Não achei as coordenadas nesse texto. Cole o <strong>link completo</strong> do Google Maps (o link curto <em>maps.app.goo.gl</em> abra antes no navegador), ou digite <strong>latitude, longitude</strong>.
                          </div>
                    )}
                    {/* Localização atual (GPS), igual ao WhatsApp */}
                    <button
                      onClick={grabCurrentLocation}
                      disabled={geoLoading}
                      style={{
                        marginTop: 10, width: '100%', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 7,
                        padding: '9px 12px', borderRadius: 8, border: '1px dashed #93C5FD',
                        background: '#F0F7FF', color: '#2563EB', fontSize: 12.5, fontWeight: 700,
                        cursor: geoLoading ? 'default' : 'pointer', opacity: geoLoading ? 0.7 : 1,
                      }}>
                      <LocateFixed size={15} /> {geoLoading ? 'Obtendo sua localização…' : 'Usar minha localização atual'}
                    </button>
                    {locationModal.geoError && (
                      <div style={{ fontSize: 11.5, color: '#DC2626', marginTop: 6, lineHeight: 1.5 }}>{locationModal.geoError}</div>
                    )}
                  </div>
                  <div>
                    <label style={{ display: 'block', fontSize: 11, fontWeight: 500, color: 'var(--text-muted)', marginBottom: 5, textTransform: 'uppercase', letterSpacing: '0.05em' }}>Nome do local (opcional)</label>
                    <input className="nx-input" placeholder="Ex: Clínica CliniSac"
                      value={locationModal.name}
                      onChange={e => setLocationModal(p => ({ ...p, name: e.target.value }))} />
                  </div>
                  <div>
                    <label style={{ display: 'block', fontSize: 11, fontWeight: 500, color: 'var(--text-muted)', marginBottom: 5, textTransform: 'uppercase', letterSpacing: '0.05em' }}>Endereço (opcional)</label>
                    <input className="nx-input" placeholder="Ex: Av. Principal, 123 - Centro"
                      value={locationModal.address}
                      onChange={e => setLocationModal(p => ({ ...p, address: e.target.value }))} />
                  </div>
                </div>
                <div style={{ padding: '1rem 1.5rem', borderTop: '1px solid var(--border)', display: 'flex', gap: 10 }}>
                  <button className="nx-btn-ghost" style={{ flex: 1 }} onClick={() => setLocationModal(null)}>Cancelar</button>
                  <button className="nx-btn-primary" style={{ flex: 1, justifyContent: 'center', display: 'inline-flex', alignItems: 'center', gap: 6 }}
                    onClick={handleSendLocation}
                    disabled={!coords || sendingLocation}>
                    <MapPin size={14} /> {sendingLocation ? 'Enviando...' : 'Enviar localização'}
                  </button>
                </div>
              </div>
            </div>
          )
        })()
      , document.body)}

      {lightbox && <ImageLightbox src={lightbox} alt="mídia" onClose={() => setLightbox(null)} />}

      {toast && createPortal(
        <div style={{
          position: 'fixed', bottom: 24, right: 24, zIndex: 10000,
          background: '#fff', border: `1.5px solid ${toast.color}`,
          borderRadius: 10, padding: '12px 20px',
          boxShadow: '0 4px 20px rgba(0,0,0,0.12)',
          display: 'flex', alignItems: 'center', gap: 10,
          fontSize: 13, fontWeight: 600, color: toast.color,
        }}>
          <CheckCircle2 size={16} />
          {toast.message}
        </div>
      , document.body)}

      <ConfirmModal
        open={!!confirmDelMsg}
        variant="danger"
        title="Apagar mensagem?"
        message="A mensagem será apagada no WhatsApp e ficará riscada aqui. Não dá pra desfazer."
        confirmLabel="Apagar"
        cancelLabel="Cancelar"
        onConfirm={() => { const m = confirmDelMsg; setConfirmDelMsg(null); handleDeleteMessage(m) }}
        onCancel={() => setConfirmDelMsg(null)}
      />

      {transferModal && createPortal(
        <div style={{
          position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.5)',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          zIndex: 9999, backdropFilter: 'blur(4px)', padding: '1.5rem',
        }} onClick={() => !transferring && setTransferModal(null)}>
          <div className="nx-card" style={{ width: '100%', maxWidth: 440, maxHeight: 'calc(100vh - 3rem)', display: 'flex', flexDirection: 'column' }} onClick={e => e.stopPropagation()}>
            <div style={{ padding: '1.25rem 1.5rem', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexShrink: 0 }}>
              <div>
                <div style={{ fontWeight: 700, fontSize: 15, color: 'var(--text-primary)', display: 'flex', alignItems: 'center', gap: 8 }}>
                  <ArrowRightLeft size={16} style={{ color: '#0891B2' }} /> Transferir conversa
                </div>
                <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 3 }}>
                  Pra qual atendente passar essa conversa?
                </div>
              </div>
              <button onClick={() => !transferring && setTransferModal(null)} style={{ background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer' }}><X size={16} /></button>
            </div>
            <div style={{ padding: '1rem 1.5rem', flex: 1, overflowY: 'auto', minHeight: 0 }}>
              {(() => {
                // Transfere pra qualquer usuário cadastrado na empresa (inclusive admin),
                // só não pra você mesmo.
                const others = companyUsers.filter(u => u.email !== session?.user?.email)
                if (!others.length) {
                  return (
                    <div style={{ padding: 24, textAlign: 'center', fontSize: 13, color: 'var(--text-muted)' }}>
                      Não tem outro atendente cadastrado nessa empresa pra receber.
                    </div>
                  )
                }
                return (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {others.map(u => (
                      <label key={u.id} style={{
                        display: 'flex', alignItems: 'center', gap: 10,
                        padding: '10px 12px', borderRadius: 8, cursor: 'pointer',
                        border: `1.5px solid ${transferringTo === u.email ? '#0891B2' : 'var(--border)'}`,
                        background: transferringTo === u.email ? '#ECFEFF' : '#fff',
                        transition: 'all 0.15s',
                      }}>
                        <input type="radio" name="transfer-target" checked={transferringTo === u.email}
                          onChange={() => setTransferringTo(u.email)}
                          style={{ width: 16, height: 16 }} />
                        <div style={{ flex: 1 }}>
                          <div style={{ fontSize: 13, fontWeight: 600, color: '#0F172A' }}>{u.name}</div>
                          <div style={{ fontSize: 11, color: 'var(--text-muted)', fontFamily: 'monospace' }}>{u.email}</div>
                        </div>
                      </label>
                    ))}
                  </div>
                )
              })()}
            </div>
            <div style={{ padding: '1rem 1.5rem', borderTop: '1px solid var(--border)', flexShrink: 0, display: 'flex', gap: 10 }}>
              <button className="nx-btn-ghost" style={{ flex: 1 }} onClick={() => setTransferModal(null)} disabled={transferring}>Cancelar</button>
              <button className="nx-btn-primary" style={{ flex: 1, justifyContent: 'center', background: '#0891B2', borderColor: '#0891B2' }}
                onClick={handleTransfer} disabled={!transferringTo || transferring}>
                {transferring ? 'Transferindo...' : 'Transferir conversa'}
              </button>
            </div>
          </div>
        </div>
      , document.body)}

      {closeModal && createPortal(
        <div style={{
          position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.4)',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          zIndex: 9999, backdropFilter: 'blur(4px)', padding: '1.5rem',
        }}>
          <div className="nx-card" style={{ width: '100%', maxWidth: 400 }}>
            <div style={{ padding: '1.25rem 1.5rem', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <div>
                <div style={{ fontWeight: 700, fontSize: 15, color: 'var(--text-primary)' }}>
                  {closeModal.bulk ? `Finalizar ${selectedIds.length} conversas` : 'Finalizar conversa'}
                </div>
                <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2 }}>
                  {closeModal.bulk ? 'O mesmo motivo será aplicado a todas — qual foi o resultado?' : `${closeModal.phone} — qual foi o resultado?`}
                </div>
              </div>
              <button style={{ background: 'none', border: 'none', color: 'var(--text-muted)', padding: 4, cursor: 'pointer' }}
                onClick={() => setCloseModal(null)}><X size={16} /></button>
            </div>

            <div style={{ padding: '1.25rem 1.5rem', display: 'flex', flexDirection: 'column', gap: 8, maxHeight: '52vh', overflowY: 'auto' }}>
              {manualReasons.map(r => (
                editReason && editReason.value === r.value ? (
                  <div key={r.value} style={{ border: `1.5px solid ${editReason.color}`, borderRadius: 8, padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 10 }}>
                    <input
                      className="nx-input" autoFocus placeholder="Nome do motivo" maxLength={40}
                      value={editReason.label}
                      onChange={e => setEditReason(er => ({ ...er, label: e.target.value }))}
                      onKeyDown={e => { if (e.key === 'Enter') handleUpdateReason(); if (e.key === 'Escape') setEditReason(null) }}
                    />
                    <div style={{ display: 'flex', gap: 7, flexWrap: 'wrap' }}>
                      {REASON_COLORS.map(c => (
                        <button key={c} type="button" onClick={() => setEditReason(er => ({ ...er, color: c }))}
                          style={{ width: 22, height: 22, borderRadius: '50%', background: c, cursor: 'pointer',
                            border: 'none', outline: editReason.color === c ? `2px solid ${c}` : 'none', outlineOffset: 2 }} />
                      ))}
                    </div>
                    <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                      <button className="nx-btn-ghost" style={{ padding: '6px 12px', fontSize: 12 }}
                        onClick={() => setEditReason(null)}>Cancelar</button>
                      <button className="nx-btn-primary" style={{ padding: '6px 14px', fontSize: 12, justifyContent: 'center' }}
                        onClick={handleUpdateReason} disabled={!editReason.label.trim() || savingReason}>
                        {savingReason ? 'Salvando...' : 'Salvar'}
                      </button>
                    </div>
                  </div>
                ) : (
                <label key={r.value} style={{
                  display: 'flex', alignItems: 'center', gap: 12,
                  padding: '12px 16px', borderRadius: 8, cursor: 'pointer',
                  border: `1.5px solid ${reason === r.value ? r.border : 'var(--border)'}`,
                  background: reason === r.value ? r.bg : 'var(--bg-surface)',
                  transition: 'all 0.15s',
                }}>
                  <input type="radio" style={{ display: 'none' }} value={r.value}
                    checked={reason === r.value} onChange={() => setReason(r.value)} />
                  <div style={{
                    width: 12, height: 12, borderRadius: '50%', flexShrink: 0,
                    background: reason === r.value ? r.color : 'var(--border)',
                  }} />
                  <div style={{ flex: 1, fontSize: 13, fontWeight: 600, color: reason === r.value ? r.color : 'var(--text-primary)' }}>
                    {r.label}
                  </div>
                  {r.custom && (
                    <>
                      <button
                        onClick={e => { e.preventDefault(); e.stopPropagation(); setEditReason({ value: r.value, label: r.label, color: r.color }) }}
                        title="Editar nome e cor"
                        style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', padding: 2, display: 'inline-flex', opacity: 0.6 }}
                        onMouseEnter={e => e.currentTarget.style.opacity = '1'}
                        onMouseLeave={e => e.currentTarget.style.opacity = '0.6'}
                      >
                        <Pencil size={13} />
                      </button>
                      <button
                        onClick={e => { e.preventDefault(); e.stopPropagation(); handleDeleteReason(r.value) }}
                        title="Remover este motivo"
                        style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', padding: 2, display: 'inline-flex', opacity: 0.6 }}
                        onMouseEnter={e => e.currentTarget.style.opacity = '1'}
                        onMouseLeave={e => e.currentTarget.style.opacity = '0.6'}
                      >
                        <Trash2 size={13} />
                      </button>
                    </>
                  )}
                </label>
                )
              ))}

              {/* Criar novo motivo */}
              {addingReason ? (
                <div style={{ border: '1.5px dashed var(--border)', borderRadius: 8, padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <input
                    className="nx-input" autoFocus placeholder="Nome do motivo (ex: Orçamento enviado)"
                    value={newReasonLabel} maxLength={40}
                    onChange={e => setNewReasonLabel(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Enter') handleAddReason() }}
                  />
                  <div style={{ display: 'flex', gap: 7, flexWrap: 'wrap' }}>
                    {REASON_COLORS.map(c => (
                      <button key={c} type="button" onClick={() => setNewReasonColor(c)}
                        style={{ width: 22, height: 22, borderRadius: '50%', background: c, cursor: 'pointer',
                          border: 'none', outline: newReasonColor === c ? `2px solid ${c}` : 'none', outlineOffset: 2 }} />
                    ))}
                  </div>
                  <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                    <button className="nx-btn-ghost" style={{ padding: '6px 12px', fontSize: 12 }}
                      onClick={() => { setAddingReason(false); setNewReasonLabel('') }}>Cancelar</button>
                    <button className="nx-btn-primary" style={{ padding: '6px 14px', fontSize: 12, justifyContent: 'center' }}
                      onClick={handleAddReason} disabled={!newReasonLabel.trim() || savingReason}>
                      {savingReason ? 'Salvando...' : 'Adicionar'}
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  onClick={() => setAddingReason(true)}
                  style={{
                    display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6,
                    padding: '10px', borderRadius: 8, border: '1.5px dashed var(--border)',
                    background: 'none', cursor: 'pointer', fontSize: 12.5, fontWeight: 600, color: 'var(--text-muted)',
                  }}
                  onMouseEnter={e => e.currentTarget.style.color = '#2563EB'}
                  onMouseLeave={e => e.currentTarget.style.color = 'var(--text-muted)'}
                >
                  <Plus size={13} /> Nova opção de encerramento
                </button>
              )}

              {dbReasons.length > 0 && !addingReason && !editReason && (
                <button
                  onClick={handleRestoreDefaults}
                  disabled={savingReason}
                  style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: 11.5, color: 'var(--text-muted)', textDecoration: 'underline', textUnderlineOffset: 2, alignSelf: 'center', padding: '2px 6px' }}
                  title="Traz de volta os motivos padrão que foram removidos (não altera os que você editou)"
                >
                  Restaurar motivos padrão
                </button>
              )}
            </div>

            <div style={{ padding: '1rem 1.5rem', borderTop: '1px solid var(--border)', display: 'flex', gap: 10 }}>
              <button className="nx-btn-ghost" style={{ flex: 1 }} onClick={() => setCloseModal(null)}>Cancelar</button>
              <button className="nx-btn-primary" style={{ flex: 1, justifyContent: 'center', opacity: reason ? 1 : 0.5 }}
                onClick={handleClose} disabled={!reason || closing}>
                <CheckCircle2 size={13} /> {closing ? 'Finalizando...' : 'Confirmar'}
              </button>
            </div>
          </div>
        </div>
      , document.body)}
    </div>
  )
}
