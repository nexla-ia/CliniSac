import { useState } from 'react'
import { createPortal } from 'react-dom'
import { supabase } from '../lib/supabase'
import { lerPlanilhaPacientes, semAcento } from '../lib/planilha'
import { normalizePhoneDigits } from '../lib/phoneBR'
import { Upload, X, Download, CheckCircle2, AlertCircle, FileSpreadsheet } from 'lucide-react'

// Importa pacientes de uma planilha (.xlsx/.csv) pra saved_contacts.
// Quem já está cadastrado (mesmo telefone; sem telefone: mesmo CPF ou nome)
// é pulado — a importação nunca altera ficha existente.

const LOTE = 200

async function pacientesExistentes(instancia) {
  const out = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase.from('saved_contacts')
      .select('numero, cpf, nome').eq('instancia', instancia)
      .order('id').range(from, from + 999)
    if (error) throw error
    out.push(...(data || []))
    if (!data || data.length < 1000) return out
  }
}

function baixarModelo() {
  const csv = 'Nome;Telefone;E-mail;CPF;Nascimento;Observações\r\n'
    + 'Maria da Silva;(69) 99999-0000;maria@email.com;000.000.000-00;15/03/1985;Exemplo — apague esta linha\r\n'
  const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' })
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = 'modelo-pacientes.csv'
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 1000)
}

const fmtFone = n => {
  if (!n) return '—'
  const m = n.match(/^55(\d{2})(\d{4,5})(\d{4})$/)
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : '+' + n
}

const fmtData = d => (d ? d.split('-').reverse().join('/') : '—')

export default function ImportarPacientes({ instancia, userEmail, onClose, onDone }) {
  const [lendo, setLendo] = useState(false)
  const [erro, setErro] = useState('')
  const [arquivo, setArquivo] = useState('')
  const [prev, setPrev] = useState(null) // { novos, jaExistem, semNome, telInvalido, repetidos, total, colunas }
  const [salvando, setSalvando] = useState(false)
  const [feitos, setFeitos] = useState(0)
  const [fim, setFim] = useState(null) // { ok, falhas, primeiroErro }

  async function escolher(e) {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    setErro(''); setPrev(null); setFim(null); setArquivo(file.name); setLendo(true)
    try {
      const [r, existentes] = await Promise.all([lerPlanilhaPacientes(file), pacientesExistentes(instancia)])
      const fones = new Set(existentes.map(p => normalizePhoneDigits(p.numero)).filter(Boolean))
      const cpfs = new Set(existentes.map(p => (p.cpf || '').replace(/\D/g, '')).filter(Boolean))
      const nomes = new Set(existentes.map(p => semAcento(p.nome)))
      const novos = [], jaExistem = []
      for (const p of r.pacientes) {
        const existe = p.numero
          ? fones.has(normalizePhoneDigits(p.numero))
          : (p.cpf && cpfs.has(p.cpf)) || nomes.has(semAcento(p.nome))
        ;(existe ? jaExistem : novos).push(p)
      }
      if (!r.pacientes.length && !r.semNome) setErro('A planilha está vazia.')
      setPrev({ ...r, novos, jaExistem })
    } catch (err) {
      setErro(err?.message || 'Não consegui ler a planilha.')
    }
    setLendo(false)
  }

  async function importar() {
    if (!prev?.novos.length) return
    setSalvando(true); setFeitos(0)
    const rows = prev.novos.map(p => ({ ...p, instancia, created_by_email: userEmail || null }))
    let ok = 0, falhas = 0, primeiroErro = ''
    for (let i = 0; i < rows.length; i += LOTE) {
      const lote = rows.slice(i, i + LOTE)
      const { error } = await supabase.from('saved_contacts').insert(lote)
      if (!error) ok += lote.length
      else {
        // Um registro ruim derruba o lote inteiro: tenta um por um pra salvar o resto.
        for (const row of lote) {
          const { error: e1 } = await supabase.from('saved_contacts').insert(row)
          if (e1) { falhas++; if (!primeiroErro) primeiroErro = `${row.nome}: ${e1.code === '23505' ? 'número já cadastrado' : e1.message}` }
          else ok++
        }
      }
      setFeitos(Math.min(i + LOTE, rows.length))
    }
    setSalvando(false)
    setFim({ ok, falhas, primeiroErro })
    if (ok) onDone?.()
  }

  const amostra = prev?.novos.slice(0, 6) || []
  const temCol = k => prev?.colunas?.[k]

  return createPortal(
    <div style={{
      position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.4)', zIndex: 9999,
      display: 'flex', alignItems: 'center', justifyContent: 'center', backdropFilter: 'blur(4px)', padding: '1.5rem',
    }}>
      <div className="nx-card" style={{ width: '100%', maxWidth: 680, maxHeight: '92vh', display: 'flex', flexDirection: 'column' }}>
        <div style={{ padding: '1.25rem 1.5rem', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <div>
            <div style={{ fontWeight: 700, fontSize: 15 }}>Importar pacientes de planilha</div>
            <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2 }}>Excel (.xlsx) ou .csv — quem já está cadastrado é pulado.</div>
          </div>
          <button disabled={salvando} style={{ background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer' }} onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div style={{ padding: '1.25rem 1.5rem', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 14 }}>
          {!fim && (
            <>
              <div style={{ fontSize: 12.5, color: 'var(--text-secondary, #475569)', lineHeight: 1.55 }}>
                Na <b>1ª linha</b> da planilha, coloque os títulos das colunas. <b>Nome</b> é obrigatório;
                {' '}<b>Telefone</b>, <b>E-mail</b>, <b>CPF</b>, <b>Nascimento</b> e <b>Observações</b> entram se existirem.
                {' '}A ordem das colunas não importa.
                <button type="button" onClick={baixarModelo}
                  style={{ marginLeft: 8, background: 'none', border: 'none', color: '#2563EB', fontWeight: 600, cursor: 'pointer', padding: 0, display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12.5 }}>
                  <Download size={12} /> Baixar modelo
                </button>
              </div>

              <label style={{
                border: '2px dashed #BFDBFE', borderRadius: 12, padding: '1.25rem', background: '#F8FAFF',
                display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 10, cursor: salvando ? 'default' : 'pointer',
                fontSize: 13, color: '#1E40AF', fontWeight: 600,
              }}>
                {lendo ? 'Lendo planilha...' : arquivo
                  ? <><FileSpreadsheet size={18} /> {arquivo} <span style={{ fontWeight: 400, color: 'var(--text-muted)' }}>(trocar)</span></>
                  : <><Upload size={18} /> Escolher planilha</>}
                <input type="file" accept=".xlsx,.csv,text/csv" onChange={escolher} disabled={salvando || lendo} style={{ display: 'none' }} />
              </label>
            </>
          )}

          {erro && (
            <div style={{ background: '#FEF2F2', border: '1px solid #FECACA', borderRadius: 8, padding: '8px 12px', fontSize: 12.5, color: '#DC2626', display: 'flex', gap: 8, alignItems: 'center' }}>
              <AlertCircle size={14} /> {erro}
            </div>
          )}

          {prev && !fim && (
            <>
              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                Colunas reconhecidas:{' '}
                {['nome', 'telefone', 'email', 'cpf', 'nascimento', 'observacoes'].filter(temCol).map(k => (
                  <span key={k} style={{ display: 'inline-block', background: '#EFF6FF', color: '#1D4ED8', border: '1px solid #BFDBFE', borderRadius: 10, padding: '1px 8px', margin: '2px 4px 2px 0', fontSize: 11, fontWeight: 600 }}>
                    {prev.colunas[k]}
                  </span>
                ))}
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', gap: 8 }}>
                <Resumo n={prev.novos.length} label="novos pra importar" cor="#16A34A" />
                <Resumo n={prev.jaExistem.length} label="já cadastrados (pula)" cor="#64748B" />
                {prev.repetidos > 0 && <Resumo n={prev.repetidos} label="repetidos na planilha" cor="#64748B" />}
                {prev.semNome > 0 && <Resumo n={prev.semNome} label="linhas sem nome (pula)" cor="#D97706" />}
                {prev.telInvalido > 0 && <Resumo n={prev.telInvalido} label="telefone inválido (salva sem tel.)" cor="#D97706" />}
              </div>

              {amostra.length > 0 && (
                <div style={{ border: '1px solid var(--border)', borderRadius: 10, overflow: 'auto' }}>
                  <table className="data-table" style={{ width: '100%', fontSize: 12 }}>
                    <thead>
                      <tr>
                        <th>Nome</th><th>Telefone</th>
                        {temCol('email') && <th>E-mail</th>}
                        {temCol('cpf') && <th>CPF</th>}
                        {temCol('nascimento') && <th>Nascimento</th>}
                      </tr>
                    </thead>
                    <tbody>
                      {amostra.map((p, i) => (
                        <tr key={i}>
                          <td>{p.nome}</td>
                          <td style={{ fontFamily: 'monospace' }}>{fmtFone(p.numero)}</td>
                          {temCol('email') && <td>{p.email || '—'}</td>}
                          {temCol('cpf') && <td style={{ fontFamily: 'monospace' }}>{p.cpf || '—'}</td>}
                          {temCol('nascimento') && <td>{fmtData(p.birth_date)}</td>}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {prev.novos.length > amostra.length && (
                    <div style={{ padding: '6px 12px', fontSize: 11.5, color: 'var(--text-muted)', borderTop: '1px solid var(--border)' }}>
                      ... e mais {prev.novos.length - amostra.length}
                    </div>
                  )}
                </div>
              )}
            </>
          )}

          {fim && (
            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8, padding: '1rem 0', textAlign: 'center' }}>
              <CheckCircle2 size={34} style={{ color: '#16A34A' }} />
              <div style={{ fontWeight: 700, fontSize: 15 }}>{fim.ok} paciente{fim.ok === 1 ? '' : 's'} importado{fim.ok === 1 ? '' : 's'}</div>
              {fim.falhas > 0 && (
                <div style={{ fontSize: 12.5, color: '#DC2626' }}>
                  {fim.falhas} não entraram. Ex.: {fim.primeiroErro}
                </div>
              )}
            </div>
          )}
        </div>

        <div style={{ padding: '1rem 1.5rem', borderTop: '1px solid var(--border)', display: 'flex', gap: 10 }}>
          {fim ? (
            <button className="nx-btn-primary" style={{ flex: 1, justifyContent: 'center' }} onClick={onClose}>Fechar</button>
          ) : (
            <>
              <button className="nx-btn-ghost" style={{ flex: 1 }} onClick={onClose} disabled={salvando}>Cancelar</button>
              <button className="nx-btn-primary" style={{ flex: 1, justifyContent: 'center' }}
                onClick={importar} disabled={salvando || lendo || !prev?.novos.length}>
                {salvando
                  ? `Importando... ${feitos}/${prev.novos.length}`
                  : `Importar ${prev?.novos.length || 0} paciente${prev?.novos.length === 1 ? '' : 's'}`}
              </button>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  )
}

function Resumo({ n, label, cor }) {
  return (
    <div style={{ border: '1px solid var(--border)', borderRadius: 10, padding: '8px 12px' }}>
      <div style={{ fontSize: 20, fontWeight: 800, color: cor, lineHeight: 1.1 }}>{n}</div>
      <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2 }}>{label}</div>
    </div>
  )
}
