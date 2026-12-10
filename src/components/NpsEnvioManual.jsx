import { useEffect, useMemo, useState } from 'react'
import { useAuth } from '../context/AuthContext'
import { supabase } from '../lib/supabase'
import { fetchConversaContatos } from '../lib/queries'
import { lerPlanilhaContatos, numeroParaEnvio } from '../lib/planilha'
import { Send, Upload, Users, X, CheckCircle2, Clock, AlertCircle, Search } from 'lucide-react'

// Envio manual da pesquisa de satisfação (NPS), sem depender da agenda:
// escolhe contatos do sistema e/ou sobe uma planilha. Os contatos vão pra fila
// nps_envios; o banco manda 1 pesquisa por minuto (protege o número) e as
// respostas seguem o mesmo caminho da pós-consulta.

const labelStyle = {
  display: 'block', fontSize: 11, fontWeight: 500,
  color: 'var(--text-muted)', marginBottom: 5,
  textTransform: 'uppercase', letterSpacing: '0.05em',
}

export default function NpsEnvioManual() {
  const { session } = useAuth()
  const instance = session?.company?.instance

  const [contatos, setContatos] = useState([])        // do sistema: { numero, nome }
  const [loadingContatos, setLoadingContatos] = useState(true)
  const [busca, setBusca] = useState('')
  const [marcados, setMarcados] = useState(() => new Set())  // números marcados (sistema)
  const [planilha, setPlanilha] = useState(null)      // { nomeArquivo, contatos, invalidos, total }
  const [planilhaErr, setPlanilhaErr] = useState('')
  const [lendo, setLendo] = useState(false)
  const [enviando, setEnviando] = useState(false)
  const [msg, setMsg] = useState(null)                // { tipo: 'ok'|'erro', texto }
  const [fila, setFila] = useState([])                // nps_envios recentes
  const [filaErr, setFilaErr] = useState('')

  // Contatos do sistema: pacientes salvos + quem já conversou pelo WhatsApp.
  useEffect(() => {
    if (!instance) return
    let alive = true
    Promise.all([
      supabase.from('saved_contacts').select('numero, nome').eq('instancia', instance),
      fetchConversaContatos(instance),
    ]).then(([{ data: saved }, conversas]) => {
      if (!alive) return
      const byKey = new Map()
      const key = n => (n || '').slice(-8)
      ;(saved || []).forEach(c => {
        const numero = numeroParaEnvio(c.numero)
        if (numero && !byKey.has(key(numero))) byKey.set(key(numero), { numero, nome: c.nome || null })
      })
      ;(conversas || []).forEach(c => {
        if (String(c.numero || '').includes('@g.us')) return
        const numero = numeroParaEnvio(c.numero)
        if (numero && !byKey.has(key(numero))) byKey.set(key(numero), { numero, nome: c.nome || null })
      })
      setContatos([...byKey.values()].sort((a, b) => (a.nome || '~').localeCompare(b.nome || '~')))
      setLoadingContatos(false)
    }).catch(() => setLoadingContatos(false))
    return () => { alive = false }
  }, [instance])

  async function carregarFila() {
    if (!instance) return
    const desde = new Date(Date.now() - 30 * 86400000).toISOString()
    const { data, error } = await supabase.from('nps_envios')
      .select('id,numero,nome,status,motivo,created_at,processado_em,origem')
      .eq('instancia', instance).gte('created_at', desde)
      .order('created_at', { ascending: false }).limit(2000)
    if (error) { setFilaErr(/nps_envios/i.test(error.message) ? 'Falta rodar a migration 20261210_nps_envio_manual no Supabase.' : error.message); return }
    setFilaErr('')
    setFila(data || [])
  }
  useEffect(() => {
    carregarFila()
    const id = setInterval(carregarFila, 20000)
    return () => clearInterval(id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [instance])

  const filtrados = useMemo(() => {
    const q = busca.trim().toLowerCase()
    const qd = busca.replace(/\D/g, '')
    if (!q) return contatos
    return contatos.filter(c => (c.nome || '').toLowerCase().includes(q) || (qd && c.numero.includes(qd)))
  }, [contatos, busca])

  // Junta sistema + planilha sem repetir número.
  const selecionados = useMemo(() => {
    const out = new Map()
    contatos.forEach(c => { if (marcados.has(c.numero)) out.set(c.numero.slice(-8), { ...c, origem: 'sistema' }) })
    ;(planilha?.contatos || []).forEach(c => { if (!out.has(c.numero.slice(-8))) out.set(c.numero.slice(-8), { ...c, origem: 'planilha' }) })
    return [...out.values()]
  }, [contatos, marcados, planilha])

  const todosFiltradosMarcados = filtrados.length > 0 && filtrados.every(c => marcados.has(c.numero))
  function toggleTodosFiltrados() {
    setMarcados(prev => {
      const n = new Set(prev)
      if (todosFiltradosMarcados) filtrados.forEach(c => n.delete(c.numero))
      else filtrados.forEach(c => n.add(c.numero))
      return n
    })
  }
  function toggle(numero) {
    setMarcados(prev => { const n = new Set(prev); n.has(numero) ? n.delete(numero) : n.add(numero); return n })
  }

  async function onPlanilha(e) {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    setPlanilhaErr(''); setLendo(true)
    try {
      const r = await lerPlanilhaContatos(file)
      if (!r.contatos.length) setPlanilhaErr('Nenhum telefone válido encontrado na planilha.')
      setPlanilha({ nomeArquivo: file.name, ...r })
    } catch (err) {
      setPlanilha(null)
      setPlanilhaErr(err?.message || 'Não consegui ler a planilha.')
    }
    setLendo(false)
  }

  async function enviar() {
    if (!selecionados.length || enviando) return
    if (!window.confirm(`Enviar a pesquisa de satisfação para ${selecionados.length} contato(s)?\n\nSai 1 por minuto (pra proteger o número). Quem já recebeu pesquisa nos últimos 7 dias é pulado.`)) return
    setEnviando(true); setMsg(null)
    const lote = (crypto.randomUUID && crypto.randomUUID()) || undefined
    const rows = selecionados.map(c => ({
      instancia: instance, numero: c.numero, nome: c.nome || null, origem: c.origem,
      lote, created_by_email: session?.user?.email || null,
    }))
    let erro = null
    for (let i = 0; i < rows.length && !erro; i += 500) {
      const { error } = await supabase.from('nps_envios').insert(rows.slice(i, i + 500))
      if (error) erro = error
    }
    setEnviando(false)
    if (erro) {
      setMsg({ tipo: 'erro', texto: /nps_envios/i.test(erro.message) ? 'Falta rodar a migration 20261210_nps_envio_manual no Supabase.' : 'Erro: ' + erro.message })
      return
    }
    setMarcados(new Set()); setPlanilha(null)
    setMsg({ tipo: 'ok', texto: `${rows.length} pesquisa(s) na fila. Sai 1 por minuto: termina em cerca de ${tempoTexto(pendentes + rows.length)}.` })
    carregarFila()
  }

  async function cancelarPendentes() {
    if (!window.confirm(`Cancelar as ${pendentes} pesquisa(s) que ainda não saíram?`)) return
    const { error } = await supabase.from('nps_envios').delete().eq('instancia', instance).eq('status', 'pendente')
    if (error) { setMsg({ tipo: 'erro', texto: 'Erro ao cancelar: ' + error.message }); return }
    setMsg({ tipo: 'ok', texto: 'Pesquisas pendentes canceladas.' })
    carregarFila()
  }

  const pendentes = fila.filter(f => f.status === 'pendente').length
  const enviados = fila.filter(f => f.status === 'enviado').length
  const pulados = fila.filter(f => f.status === 'pulado').length
  const erros = fila.filter(f => f.status === 'erro').length

  return (
    <div className="nx-card" style={{ padding: '1.25rem 1.5rem', marginTop: 16 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 4 }}>
        <Send size={16} style={{ color: '#2563EB' }} />
        <div style={{ fontWeight: 700, fontSize: 15, color: 'var(--text-primary)' }}>Enviar pesquisa agora</div>
      </div>
      <div style={{ fontSize: 13, color: 'var(--text-secondary)', lineHeight: 1.5, marginBottom: 16, maxWidth: 680 }}>
        Mande a pesquisa de satisfação direto pros contatos, sem depender da agenda. Escolha do sistema e/ou suba
        uma planilha. As respostas funcionam igual à pós-consulta: <strong>Ótima/Boa</strong> recebe o link do Google,
        <strong> Regular/Ruim</strong> vira alerta pra recepção. Sai <strong>1 por minuto</strong> e quem já recebeu
        pesquisa nos últimos 7 dias é pulado.
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: 16 }}>
        {/* Contatos do sistema */}
        <div>
          <div style={labelStyle}><Users size={11} style={{ verticalAlign: -1 }} /> Contatos do sistema</div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, border: '1px solid var(--border)', borderRadius: 8, padding: '0 10px', marginBottom: 6 }}>
            <Search size={13} style={{ color: 'var(--text-muted)' }} />
            <input value={busca} onChange={e => setBusca(e.target.value)} placeholder="Buscar por nome ou telefone"
              style={{ flex: 1, border: 'none', outline: 'none', padding: '8px 0', fontSize: 13, background: 'transparent', fontFamily: 'inherit' }} />
          </div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5, fontWeight: 600, padding: '4px 2px', cursor: 'pointer' }}>
            <input type="checkbox" checked={todosFiltradosMarcados} onChange={toggleTodosFiltrados} disabled={!filtrados.length} />
            Marcar {busca ? 'todos da busca' : 'todos'} ({filtrados.length})
          </label>
          <div style={{ border: '1px solid var(--border)', borderRadius: 8, maxHeight: 260, overflowY: 'auto' }}>
            {loadingContatos ? (
              <div style={{ padding: 12, fontSize: 12.5, color: 'var(--text-muted)' }}>Carregando contatos...</div>
            ) : filtrados.length === 0 ? (
              <div style={{ padding: 12, fontSize: 12.5, color: 'var(--text-muted)' }}>Nenhum contato.</div>
            ) : filtrados.slice(0, 500).map(c => (
              <label key={c.numero} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '7px 10px', borderBottom: '1px solid var(--border)', fontSize: 12.5, cursor: 'pointer' }}>
                <input type="checkbox" checked={marcados.has(c.numero)} onChange={() => toggle(c.numero)} />
                <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.nome || 'Sem nome'}</span>
                <span style={{ color: 'var(--text-muted)', fontVariantNumeric: 'tabular-nums' }}>{fmtNumero(c.numero)}</span>
              </label>
            ))}
          </div>
          {filtrados.length > 500 && (
            <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 4 }}>Mostrando 500 de {filtrados.length}. "Marcar todos" pega todos.</div>
          )}
        </div>

        {/* Planilha */}
        <div>
          <div style={labelStyle}><Upload size={11} style={{ verticalAlign: -1 }} /> Planilha de contatos</div>
          <label style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 6, border: '1.5px dashed var(--border)', borderRadius: 10, padding: '22px 12px', cursor: 'pointer', textAlign: 'center', background: 'var(--bg-surface)' }}>
            <Upload size={18} style={{ color: '#2563EB' }} />
            <span style={{ fontSize: 13, fontWeight: 600 }}>{lendo ? 'Lendo planilha...' : 'Escolher planilha (.xlsx ou .csv)'}</span>
            <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>Uma coluna de telefone (com DDD) e, se tiver, uma de nome.</span>
            <input type="file" accept=".xlsx,.csv,.txt" onChange={onPlanilha} style={{ display: 'none' }} />
          </label>
          {planilhaErr && <div style={{ fontSize: 12, color: '#DC2626', marginTop: 8 }}>{planilhaErr}</div>}
          {planilha && planilha.contatos.length > 0 && (
            <div style={{ marginTop: 10, border: '1px solid #BFDBFE', background: '#EFF6FF', borderRadius: 8, padding: '10px 12px', fontSize: 12.5 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <strong style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{planilha.nomeArquivo}</strong>
                <button onClick={() => setPlanilha(null)} title="Tirar planilha" style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)' }}><X size={14} /></button>
              </div>
              <div style={{ marginTop: 4, color: '#1E3A8A' }}>
                {planilha.contatos.length} contato(s) válido(s)
                {planilha.invalidos > 0 && <> · <span style={{ color: '#B45309' }}>{planilha.invalidos} linha(s) sem telefone válido</span></>}
              </div>
              <div style={{ marginTop: 6, color: 'var(--text-muted)', fontSize: 11.5 }}>
                Ex.: {planilha.contatos.slice(0, 3).map(c => `${c.nome || 'Sem nome'} (${fmtNumero(c.numero)})`).join(' · ')}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Ação */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', marginTop: 16 }}>
        <button onClick={enviar} disabled={!selecionados.length || enviando} className="nx-btn-primary"
          style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5, padding: '9px 16px', opacity: selecionados.length ? 1 : 0.5 }}>
          <Send size={13} /> {enviando ? 'Colocando na fila...' : `Enviar pesquisa para ${selecionados.length} contato(s)`}
        </button>
        {msg && <span style={{ fontSize: 12.5, fontWeight: 600, color: msg.tipo === 'ok' ? '#16A34A' : '#DC2626' }}>{msg.texto}</span>}
      </div>

      {/* Fila */}
      {(filaErr || fila.length > 0) && (
        <div style={{ marginTop: 18, borderTop: '1px solid var(--border)', paddingTop: 14 }}>
          <div style={labelStyle}>Envios dos últimos 30 dias</div>
          {filaErr ? (
            <div style={{ fontSize: 12.5, color: '#DC2626' }}>{filaErr}</div>
          ) : (
            <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', alignItems: 'center', fontSize: 12.5 }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, color: '#B45309' }}><Clock size={13} /> {pendentes} na fila{pendentes > 0 && ` (~${tempoTexto(pendentes)})`}</span>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, color: '#16A34A' }}><CheckCircle2 size={13} /> {enviados} enviada(s)</span>
              {pulados > 0 && <span style={{ color: 'var(--text-muted)' }} title="Já tinham recebido pesquisa nos últimos 7 dias">{pulados} pulada(s)</span>}
              {erros > 0 && <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, color: '#DC2626' }} title={fila.find(f => f.status === 'erro')?.motivo || ''}><AlertCircle size={13} /> {erros} com erro</span>}
              {pendentes > 0 && (
                <button onClick={cancelarPendentes} style={{ marginLeft: 'auto', fontSize: 12, padding: '5px 12px', borderRadius: 8, border: '1px solid #FECACA', background: '#FEF2F2', color: '#DC2626', cursor: 'pointer', fontWeight: 600 }}>
                  Cancelar pendentes
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

// +55 (69) 98400-0001 / +55 (69) 8400-0001; estrangeiro fica +<dígitos>
function fmtNumero(d) {
  const m = String(d || '').match(/^55(\d{2})(\d{4,5})(\d{4})$/)
  return m ? `+55 (${m[1]}) ${m[2]}-${m[3]}` : `+${d}`
}

function tempoTexto(n) {
  if (n < 60) return `${n} min`
  const h = Math.floor(n / 60), m = n % 60
  return m ? `${h}h${String(m).padStart(2, '0')}` : `${h}h`
}
