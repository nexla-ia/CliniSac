import { useState, useEffect, useMemo, useRef } from 'react'
import { createPortal } from 'react-dom'
import { useNavigate } from 'react-router-dom'
import { useAuth } from '../../context/AuthContext'
import { supabase } from '../../lib/supabase'
import { findOwnerOfNumero, duplicateMessage, saveWithOptionalNumero, DUPLICATE } from '../../lib/savedContacts'
import { fetchDistinctNumeros } from '../../lib/queries'
import ConfirmModal from '../../components/ConfirmModal'
import ImportarPacientes from '../../components/ImportarPacientes'
import {
  Users, Search, Pencil, Trash2, X, Plus, Phone, Copy, Check, MessageSquare,
  Mail, ShieldCheck, Sparkles, Upload,
} from 'lucide-react'
import { TagFilter, TagList, useContactTags, buildTagFilter } from '../../components/Tags'
import './Company.css'

function fmtCpf(v) {
  const d = (v || '').replace(/\D/g, '').slice(0, 11)
  return d
    .replace(/(\d{3})(\d)/, '$1.$2')
    .replace(/(\d{3})(\d)/, '$1.$2')
    .replace(/(\d{3})(\d{1,2})$/, '$1-$2')
}

function calcAge(d) {
  if (!d) return null
  const dt = new Date(`${d}T12:00:00`)
  if (isNaN(dt.getTime())) return null
  const now = new Date()
  let age = now.getFullYear() - dt.getFullYear()
  const m = now.getMonth() - dt.getMonth()
  if (m < 0 || (m === 0 && now.getDate() < dt.getDate())) age--
  return age
}

// Todos os pacientes da clínica (o Supabase devolve no máximo 1000 por vez).
async function fetchAllPatients(instance) {
  const out = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase.from('saved_contacts').select('*')
      .eq('instancia', instance).order('nome', { ascending: true }).order('id').range(from, from + 999)
    if (error) return { data: out.length ? out : null, error }
    out.push(...(data || []))
    if (!data || data.length < 1000) return { data: out, error: null }
  }
}

const labelStyle = {
  display: 'block', fontSize: 11, fontWeight: 500,
  color: 'var(--text-muted)', marginBottom: 5,
  textTransform: 'uppercase', letterSpacing: '0.05em',
}

export default function CompanyContacts() {
  const { session } = useAuth()
  const instance = session?.company?.instance
  const navigate = useNavigate()

  const [patients, setPatients] = useState([])
  const [insurancePlans, setInsurancePlans] = useState([])
  const [chatPhones, setChatPhones] = useState([]) // números das conversas que não estão salvos
  const [loading, setLoading] = useState(true)
  const [search, setSearch] = useState('')
  const [tagFilter, setTagFilter] = useState([])
  const { tagsOf, assignments: tagAssignments } = useContactTags(instance)
  const [newModal, setNewModal] = useState(null)
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState('')
  const [dupOwner, setDupOwner] = useState(null) // paciente que já tem o número digitado
  const [copiedId, setCopiedId] = useState(null)
  const [confirmDelete, setConfirmDelete] = useState(null)
  const [deletingNow, setDeletingNow] = useState(false)
  const [phoneFocus, setPhoneFocus] = useState(false)
  const [importOpen, setImportOpen] = useState(false)
  const importingRef = useRef(false) // importação em lote: ignora o realtime e recarrega no fim
  importingRef.current = importOpen

  useEffect(() => {
    if (!instance) return
    setLoading(true)
    Promise.all([
      fetchAllPatients(instance),
      supabase.from('insurance_plans').select('id, name').eq('instancia', instance).eq('active', true).order('name'),
      fetchDistinctNumeros(instance),
    ]).then(([{ data: pat }, { data: plans }, msgs]) => {
      if (pat) setPatients(pat)
      if (plans) setInsurancePlans(plans)
      if (msgs) {
        const savedSet = new Set((pat || []).map(p => p.numero))
        const uniques = [...new Set(msgs.map(m =>
          m.numero?.replace(/@.*/, '').replace(/\D/g, '')
        ).filter(Boolean))]
        const unsaved = uniques.filter(n => !savedSet.has(n) && !uniques.includes(n + '@g.us'))
        setChatPhones(unsaved.slice(0, 200))
      }
      setLoading(false)
    })

    const ch = supabase.channel(`patients-${instance}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'saved_contacts', filter: `instancia=eq.${instance}` },
        (p) => {
          if (importingRef.current) return
          if (p.eventType === 'DELETE') {
            setPatients(prev => prev.filter(c => c.id !== p.old.id))
          } else if (p.new) {
            setPatients(prev => {
              const exists = prev.find(c => c.id === p.new.id)
              if (exists) return prev.map(c => c.id === p.new.id ? p.new : c).sort((a, b) => a.nome.localeCompare(b.nome))
              return [...prev, p.new].sort((a, b) => a.nome.localeCompare(b.nome))
            })
          }
        })
      .subscribe()
    return () => supabase.removeChannel(ch)
  }, [instance])

  async function reloadPatients() {
    const { data } = await fetchAllPatients(instance)
    if (data) setPatients(data)
  }

  function openNew() {
    setNewModal({ nome: '', numero: '' })
    setErr('')
    setDupOwner(null)
  }

  async function handleCreate() {
    if (!newModal.nome?.trim()) { setErr('Nome é obrigatório'); return }
    setSaving(true)
    setDupOwner(null)
    const numero = newModal.numero?.toString().replace(/\D/g, '') || ''
    // Número que já é de outro paciente: avisa de quem é (com atalho pra ficha)
    // em vez do erro cru do banco.
    const owner = await findOwnerOfNumero(instance, numero)
    if (owner) { setSaving(false); setErr(duplicateMessage(owner)); setDupOwner(owner); return }
    const { data, error } = await saveWithOptionalNumero(numero, num =>
      supabase.from('saved_contacts').insert({
        numero: num,
        instancia: instance,
        nome: newModal.nome.trim(),
        created_by_email: session?.user?.email,
      }).select().single())
    setSaving(false)
    if (error?.code === DUPLICATE) { setErr(duplicateMessage(null)); return }
    if (error) { setErr('Erro: ' + error.message); return }
    setNewModal(null)
    if (data?.id) navigate(`/painel/contatos/${data.id}`)
  }

  function handleDelete(patient) {
    setConfirmDelete(patient)
  }
  async function confirmDeleteAction() {
    if (!confirmDelete) return
    setDeletingNow(true)
    await supabase.from('saved_contacts').delete().eq('id', confirmDelete.id)
    setDeletingNow(false)
    setConfirmDelete(null)
  }

  function copyNumber(id, num) {
    navigator.clipboard.writeText(num).then(() => {
      setCopiedId(id)
      setTimeout(() => setCopiedId(null), 1800)
    })
  }

  const tagMatch = buildTagFilter(tagFilter, tagAssignments)
  const filtered = patients.filter(c => {
    const s = search.trim().toLowerCase()
    const digits = search.replace(/\D/g, '')
    const matchesSearch = !s || (
      (c.nome || '').toLowerCase().includes(s) ||
      (c.email || '').toLowerCase().includes(s) ||
      (digits.length > 0 && (c.numero || '').replace(/\D/g, '').includes(digits)) ||
      (digits.length > 0 && (c.cpf || '').replace(/\D/g, '').includes(digits))
    )
    return matchesSearch && tagMatch(c.numero || '')
  })

  // Sugestão de números das conversas conforme o digitado
  const phoneSuggestions = useMemo(() => {
    const q = (newModal?.numero || '').replace(/\D/g, '')
    if (!q || q.length < 3) return []
    return chatPhones.filter(p => p.includes(q)).slice(0, 6)
  }, [newModal?.numero, chatPhones])

  return (
    <div style={{ padding: '1.5rem' }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', marginBottom: '1.5rem', gap: 16, flexWrap: 'wrap' }}>
        <div>
          <div style={{ fontFamily: 'var(--font-display)', fontWeight: 700, fontSize: '1.3rem', color: 'var(--text-primary)', marginBottom: 4 }}>
            Pacientes
          </div>
          <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>
            {loading ? 'Carregando...' : `${patients.length} paciente${patients.length === 1 ? '' : 's'} cadastrado${patients.length === 1 ? '' : 's'}`}
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button className="nx-btn-ghost" onClick={() => setImportOpen(true)} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <Upload size={14} /> Importar planilha
          </button>
          <button className="nx-btn-primary" onClick={openNew} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <Plus size={14} /> Novo paciente
          </button>
        </div>
      </div>

      <div className="nx-card" style={{ padding: '12px 16px', marginBottom: 16, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <Search size={15} style={{ color: 'var(--text-muted)' }} />
        <input
          style={{ flex: '1 1 240px', minWidth: 200, border: 'none', outline: 'none', background: 'transparent', fontSize: 13, color: 'var(--text-primary)' }}
          placeholder="Buscar por nome, telefone, CPF ou e-mail..."
          value={search}
          onChange={e => setSearch(e.target.value)}
        />
        <TagFilter instancia={instance} value={tagFilter} onChange={setTagFilter} />
      </div>

      {!loading && filtered.length === 0 && (
        <div className="nx-card" style={{ padding: '3rem', textAlign: 'center', color: 'var(--text-muted)', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10 }}>
          <Users size={28} style={{ opacity: 0.2 }} />
          <div style={{ fontSize: 14 }}>
            {search ? 'Nenhum paciente encontrado.' : 'Nenhum paciente cadastrado. Cadastre o primeiro ou use o botão direito numa conversa para salvar rápido.'}
          </div>
        </div>
      )}

      {filtered.length > 0 && (
        <div className="nx-card" style={{ padding: 0, overflow: 'hidden' }}>
          <div className="table-scroll">
          <table className="data-table" style={{ width: '100%' }}>
            <thead>
              <tr>
                <th>Paciente</th>
                <th>Contato</th>
                <th>Convênio</th>
                <th>Notas</th>
                <th style={{ textAlign: 'right' }}>Ação</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map(c => {
                const plan = insurancePlans.find(p => p.id === c.insurance_plan_id)
                const age = calcAge(c.birth_date)
                return (
                  <tr key={c.id}>
                    <td className="td-name" onClick={() => navigate(`/painel/contatos/${c.id}`)} style={{ cursor: 'pointer' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                        <div style={{
                          width: 34, height: 34, borderRadius: '50%',
                          background: c.photo ? 'transparent' : '#EFF6FF',
                          border: c.photo ? 'none' : '1px solid #BFDBFE',
                          display: 'flex', alignItems: 'center', justifyContent: 'center',
                          fontSize: 12, fontWeight: 700, color: '#2563EB', flexShrink: 0,
                          overflow: 'hidden',
                        }}>
                          {c.photo
                            ? <img src={c.photo} alt={c.nome} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                            : c.nome?.charAt(0).toUpperCase()}
                        </div>
                        <div>
                          <div style={{ fontWeight: 600, color: '#2563EB' }}>{c.nome}</div>
                          <div style={{ fontSize: 11, color: 'var(--text-muted)', display: 'flex', gap: 8 }}>
                            {c.cpf && <span>CPF {fmtCpf(c.cpf)}</span>}
                            {age != null && <span>{age} anos</span>}
                          </div>
                          {(() => {
                            const myTags = tagsOf(c.numero || '')
                            return myTags.length > 0 ? (
                              <div style={{ marginTop: 4 }}>
                                <TagList tags={myTags} size="xs" max={4} />
                              </div>
                            ) : null
                          })()}
                        </div>
                      </div>
                    </td>
                    <td style={{ fontSize: 12 }}>
                      {c.numero && (
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontFamily: 'monospace' }}>
                          <Phone size={11} style={{ color: '#6B7280' }} />
                          {c.numero}
                          <button onClick={() => copyNumber(c.id, c.numero)}
                            title="Copiar número"
                            style={{
                              display: 'inline-flex', alignItems: 'center', gap: 3,
                              background: copiedId === c.id ? '#F0FDF4' : 'transparent',
                              border: `1px solid ${copiedId === c.id ? '#BBF7D0' : 'var(--border)'}`,
                              color: copiedId === c.id ? '#16A34A' : '#6B7280',
                              borderRadius: 5, padding: '1px 6px', fontSize: 10, fontWeight: 600, cursor: 'pointer',
                            }}>
                            {copiedId === c.id ? <Check size={9} /> : <Copy size={9} />}
                          </button>
                        </div>
                      )}
                      {c.email && (
                        <div style={{ display: 'flex', alignItems: 'center', gap: 5, color: 'var(--text-muted)', marginTop: 3, fontSize: 11 }}>
                          <Mail size={10} /> {c.email}
                        </div>
                      )}
                    </td>
                    <td style={{ fontSize: 12 }}>
                      {plan ? (
                        <div>
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: '#2563EB', background: '#EFF6FF', border: '1px solid #BFDBFE', padding: '2px 8px', borderRadius: 12, fontSize: 11, fontWeight: 600 }}>
                            <ShieldCheck size={10} /> {plan.name}
                          </span>
                          {c.insurance_card && (
                            <div style={{ fontSize: 10, color: 'var(--text-muted)', marginTop: 2, fontFamily: 'monospace' }}>
                              {c.insurance_card}
                            </div>
                          )}
                        </div>
                      ) : (
                        <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>Particular</span>
                      )}
                    </td>
                    <td style={{ fontSize: 12, color: 'var(--text-muted)', maxWidth: 200, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {c.notes || '—'}
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      <div style={{ display: 'inline-flex', gap: 6 }}>
                        {c.numero && (
                          <button className="table-action"
                            style={{ background: '#16A34A', color: '#fff', border: 'none' }}
                            onClick={() => navigate(`/painel/conversas?contact=${c.numero}`)}>
                            <MessageSquare size={11} /> Conversar
                          </button>
                        )}
                        <button className="table-action" onClick={() => navigate(`/painel/contatos/${c.id}`)}>
                          <Pencil size={11} /> Abrir ficha
                        </button>
                        <button className="table-action danger" onClick={() => handleDelete(c)}>
                          <Trash2 size={11} /> Excluir
                        </button>
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
          </div>
        </div>
      )}

      {importOpen && (
        <ImportarPacientes
          instancia={instance}
          userEmail={session?.user?.email}
          onClose={() => { setImportOpen(false); reloadPatients() }}
          onDone={reloadPatients}
        />
      )}

      <ConfirmModal
        open={!!confirmDelete}
        variant="delete"
        title="Excluir paciente"
        message={`Tem certeza que deseja excluir o paciente "${confirmDelete?.nome || ''}"? Essa ação não pode ser desfeita.`}
        confirmLabel="Excluir paciente"
        loading={deletingNow}
        onConfirm={confirmDeleteAction}
        onCancel={() => setConfirmDelete(null)}
      />

      {/* Modal "Novo paciente" — só nome + telefone, depois redireciona pra ficha */}
      {newModal && createPortal(
        <div style={{
          position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.4)',
          display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 9999,
          backdropFilter: 'blur(4px)', padding: '1.5rem',
        }}>
          <div className="nx-card" style={{ width: '100%', maxWidth: 460 }}>
            <div style={{ padding: '1.25rem 1.5rem', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <div>
                <div style={{ fontWeight: 700, fontSize: 15 }}>Novo paciente</div>
                <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2 }}>Cadastre o básico — depois você completa a ficha.</div>
              </div>
              <button style={{ background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer' }} onClick={() => setNewModal(null)}>
                <X size={16} />
              </button>
            </div>

            <div style={{ padding: '1.25rem 1.5rem', display: 'flex', flexDirection: 'column', gap: 14 }}>
              <div>
                <label style={labelStyle}>Nome completo</label>
                <input className="nx-input" autoFocus placeholder="Ex: Maria Silva Santos"
                  value={newModal.nome} onChange={e => setNewModal(p => ({ ...p, nome: e.target.value }))} />
              </div>
              <div style={{ position: 'relative' }}>
                <label style={labelStyle}>Telefone (WhatsApp)</label>
                <input className="nx-input" placeholder="Ex: 5561991234567"
                  value={newModal.numero}
                  onChange={e => setNewModal(p => ({ ...p, numero: e.target.value }))}
                  onFocus={() => setPhoneFocus(true)}
                  onBlur={() => setTimeout(() => setPhoneFocus(false), 180)}
                />
                {phoneFocus && phoneSuggestions.length > 0 && (
                  <div style={{
                    position: 'absolute', top: '100%', left: 0, right: 0, zIndex: 5,
                    background: 'white', border: '1px solid var(--border)',
                    borderRadius: 10, marginTop: 4, padding: 4,
                    boxShadow: '0 12px 28px -10px rgba(15,14,27,0.18)',
                    maxHeight: 220, overflowY: 'auto',
                  }}>
                    <div style={{ padding: '6px 10px 4px', fontSize: 10, fontWeight: 800, color: '#6B7280', textTransform: 'uppercase', letterSpacing: '0.06em', display: 'flex', alignItems: 'center', gap: 5 }}>
                      <Sparkles size={10} /> Já conversou com a clínica
                    </div>
                    {phoneSuggestions.map(p => (
                      <button key={p}
                        onClick={() => setNewModal(prev => ({ ...prev, numero: p }))}
                        style={{
                          width: '100%', textAlign: 'left',
                          padding: '7px 10px', borderRadius: 7,
                          background: 'transparent', border: 'none',
                          fontFamily: 'monospace', fontSize: 13, color: '#0F0E1B',
                          cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 6,
                          fontWeight: 500,
                        }}
                        onMouseEnter={e => e.currentTarget.style.background = '#F5F3FF'}
                        onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
                      >
                        <Phone size={11} style={{ color: '#7C3AED' }} /> {p}
                      </button>
                    ))}
                  </div>
                )}
              </div>
              <div style={{ fontSize: 11, color: 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: 5 }}>
                <Sparkles size={12} style={{ color: '#7C3AED' }} />
                Comece a digitar o número — a gente sugere quem já conversou e ainda não foi cadastrado.
              </div>
            </div>

            <div style={{ padding: '1rem 1.5rem', borderTop: '1px solid var(--border)' }}>
              {err && (
                <div style={{ background: '#FEF2F2', border: '1px solid #FECACA', borderRadius: 8, padding: '8px 12px', fontSize: 12, color: '#DC2626', marginBottom: 12, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                  <span style={{ flex: 1, minWidth: 160 }}>{err}</span>
                  {dupOwner && (
                    <button type="button" onClick={() => { setNewModal(null); navigate(`/painel/contatos/${dupOwner.id}`) }}
                      style={{ background: '#fff', border: '1px solid #FECACA', color: '#DC2626', borderRadius: 6, padding: '4px 10px', fontSize: 11.5, fontWeight: 700, cursor: 'pointer' }}>
                      Abrir ficha
                    </button>
                  )}
                </div>
              )}
              <div style={{ display: 'flex', gap: 10 }}>
                <button className="nx-btn-ghost" style={{ flex: 1 }} onClick={() => setNewModal(null)}>Cancelar</button>
                <button className="nx-btn-primary" style={{ flex: 1, justifyContent: 'center' }} onClick={handleCreate} disabled={saving}>
                  {saving ? 'Criando...' : 'Continuar para ficha'}
                </button>
              </div>
            </div>
          </div>
        </div>
      , document.body)}
    </div>
  )
}
