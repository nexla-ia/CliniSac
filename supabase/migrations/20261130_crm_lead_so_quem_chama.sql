-- ============================================================================
-- CRM: lead só de quem chama primeiro e não é paciente; sem "Primeiro contato"
-- ----------------------------------------------------------------------------
-- Reclamação (Benver, base grande de pacientes):
--  • paciente ativo da base, ao receber/mandar a 1ª mensagem pelo CliniSac,
--    virava lead no CRM;
--  • o lead pulava sozinho de "Novo Lead" pra "Primeiro contato" quando a
--    clínica mandava mensagem (gatilho crm_advance_on_reply, de 16/11);
--  • lead removido "voltava".
--
-- Agora:
--  1) Sem avanço automático: o lead fica em "Novo Lead" até a equipe mover.
--  2) O lead só nasce de mensagem DO PACIENTE (não da clínica/IA): a clínica
--     mandar agenda/lembrete pra um paciente não cria lead.
--  3) Não nasce lead pra quem já é paciente: número salvo em Pacientes
--     (saved_contacts) ou com agendamento na clínica.
--  4) Reinstala a trava "lead removido não volta" (crm_block_reinsert): o
--     número que já passou pelo CRM, mesmo removido e em outra grafia
--     (com/sem 9, com/sem 55), não é recriado.
--
-- Leads que JÁ estão no CRM não são mexidos (ver a consulta opcional no fim
-- pra limpar os pacientes da base que entraram antes desta correção).
-- Idempotente.
-- ============================================================================

SET search_path TO public;

-- 1) Desliga o avanço automático Novo Lead -> próxima etapa -----------------
DROP TRIGGER IF EXISTS trg_crm_advance_on_reply ON public.mensagens_geral;

-- 2 e 3) Criação automática do lead ----------------------------------------
CREATE OR REPLACE FUNCTION public.crm_autocreate_on_message()
RETURNS trigger LANGUAGE plpgsql
SET search_path TO 'public'
AS $$
DECLARE
  v_phone   text;
  v_norm    text;
  v_tail    text;
  v_funnel  uuid;
  v_stage   uuid;
  v_origem  text;
  v_nome    text;
BEGIN
  IF NEW.idgrupo IS NOT NULL AND NEW.idgrupo <> '' THEN RETURN NEW; END IF;
  IF NEW.numero IS NULL OR NEW.numero LIKE '%@g.us' THEN RETURN NEW; END IF;

  -- Só mensagem DO PACIENTE cria lead (a da clínica vem como atendente/ia).
  IF lower(COALESCE(NEW.type, 'human')) NOT IN ('cliente', 'human') THEN RETURN NEW; END IF;

  v_phone := regexp_replace(NEW.numero, '[^0-9]', '', 'g');
  IF length(v_phone) < 8 THEN RETURN NEW; END IF;
  v_norm := public.crm_norm_phone(v_phone);
  v_tail := right(v_norm, 8);

  -- Já passou pelo CRM (qualquer etapa, inclusive removido, qualquer grafia)?
  -- Só completa o nome se o lead estiver sem.
  IF EXISTS (
    SELECT 1 FROM public.crm_contacts c
     WHERE c.instancia = NEW.instancia
       AND right(regexp_replace(COALESCE(c.phone, ''), '[^0-9]', '', 'g'), 8) = v_tail
       AND public.crm_norm_phone(c.phone) = v_norm
  ) THEN
    IF NULLIF(btrim(NEW.nome), '') IS NOT NULL THEN
      UPDATE public.crm_contacts c
         SET nome = btrim(NEW.nome)
       WHERE c.instancia = NEW.instancia
         AND right(regexp_replace(COALESCE(c.phone, ''), '[^0-9]', '', 'g'), 8) = v_tail
         AND public.crm_norm_phone(c.phone) = v_norm
         AND NULLIF(btrim(c.nome), '') IS NULL;
    END IF;
    RETURN NEW;
  END IF;

  -- Já é paciente da clínica? (salvo em Pacientes ou com agendamento)
  IF EXISTS (
    SELECT 1 FROM public.saved_contacts s
     WHERE s.instancia = NEW.instancia
       AND s.numero IS NOT NULL
       AND right(regexp_replace(s.numero, '[^0-9]', '', 'g'), 8) = v_tail
       AND public.crm_norm_phone(s.numero) = v_norm
  ) OR EXISTS (
    SELECT 1 FROM public.appointments a
     WHERE a.instancia = NEW.instancia
       AND a.contact_numero IS NOT NULL
       AND right(regexp_replace(a.contact_numero, '[^0-9]', '', 'g'), 8) = v_tail
       AND public.crm_norm_phone(a.contact_numero) = v_norm
  ) THEN
    RETURN NEW;
  END IF;

  SELECT id INTO v_funnel
    FROM public.crm_funnels
   WHERE instancia = NEW.instancia
   ORDER BY posicao ASC, created_at ASC
   LIMIT 1;
  IF v_funnel IS NULL THEN RETURN NEW; END IF;

  SELECT id INTO v_stage
    FROM public.crm_stages
   WHERE funil_id = v_funnel
   ORDER BY posicao ASC
   LIMIT 1;

  v_nome := NULLIF(btrim(NEW.nome), '');
  v_origem := CASE WHEN lower(COALESCE(NEW.aplicativo, 'whatsapp')) = 'instagram'
                   THEN 'Instagram' ELSE 'WhatsApp' END;

  INSERT INTO public.crm_contacts
    (instancia, phone, nome, origem, stage_id, funil_id, temperatura, data_entrada_etapa)
  VALUES
    (NEW.instancia, v_phone, v_nome, v_origem, v_stage, v_funnel, 'frio', now())
  ON CONFLICT (instancia, phone) DO NOTHING;

  RETURN NEW;

EXCEPTION WHEN OTHERS THEN
  RETURN NEW;  -- nunca derruba a gravação da mensagem
END;
$$;

DROP TRIGGER IF EXISTS crm_autocreate_msg ON public.mensagens_geral;
CREATE TRIGGER crm_autocreate_msg
  AFTER INSERT ON public.mensagens_geral
  FOR EACH ROW EXECUTE FUNCTION public.crm_autocreate_on_message();

-- 4) Trava "lead removido não volta" (vale pra qualquer INSERT: n8n, IA...) --
CREATE OR REPLACE FUNCTION public.crm_block_reinsert()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_norm text := public.crm_norm_phone(NEW.phone);
BEGIN
  IF v_norm = '' THEN
    RETURN NEW;
  END IF;
  IF EXISTS (
    SELECT 1
      FROM public.crm_contacts c
     WHERE c.instancia = NEW.instancia
       AND right(regexp_replace(coalesce(c.phone, ''), '[^0-9]', '', 'g'), 8) = right(v_norm, 8)
       AND public.crm_norm_phone(c.phone) = v_norm
  ) THEN
    RETURN NULL;  -- já passou pelo funil: não recria
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_crm_block_reinsert ON public.crm_contacts;
CREATE TRIGGER trg_crm_block_reinsert
  BEFORE INSERT ON public.crm_contacts
  FOR EACH ROW
  EXECUTE FUNCTION public.crm_block_reinsert();

-- Conferência: os gatilhos ativos no CRM --------------------------------------
SELECT tgrelid::regclass AS tabela, tgname AS gatilho
  FROM pg_trigger
 WHERE NOT tgisinternal
   AND tgname IN ('crm_autocreate_msg', 'trg_crm_block_reinsert', 'trg_crm_advance_on_reply')
 ORDER BY 1, 2;

-- ============================================================================
-- OPCIONAL — limpar os pacientes da base que entraram no CRM antes disto.
-- Rode primeiro só o SELECT pra ver quem sai. Troque 'Benver' pela instância.
-- Só pega lead nas DUAS primeiras etapas do funil (Novo Lead / Primeiro
-- contato): quem a equipe já moveu pra frente fica.
-- ============================================================================
-- SELECT c.id, c.nome, c.phone, st.nome AS etapa
--   FROM public.crm_contacts c
--   JOIN public.crm_stages st ON st.id = c.stage_id
--  WHERE c.instancia = 'Benver'
--    AND c.removido IS NOT TRUE
--    AND st.posicao <= (SELECT min(s2.posicao) + 1 FROM public.crm_stages s2 WHERE s2.funil_id = c.funil_id)
--    AND (EXISTS (SELECT 1 FROM public.saved_contacts s WHERE s.instancia = c.instancia AND s.numero IS NOT NULL
--                   AND public.crm_norm_phone(s.numero) = public.crm_norm_phone(c.phone))
--      OR EXISTS (SELECT 1 FROM public.appointments a WHERE a.instancia = c.instancia AND a.contact_numero IS NOT NULL
--                   AND public.crm_norm_phone(a.contact_numero) = public.crm_norm_phone(c.phone)));
--
-- Pra remover (some do CRM e não volta), rode este UPDATE (mesmas regras):
-- UPDATE public.crm_contacts c
--    SET removido = true, removido_at = now()
--   FROM public.crm_stages st
--  WHERE st.id = c.stage_id
--    AND c.instancia = 'Benver'
--    AND c.removido IS NOT TRUE
--    AND st.posicao <= (SELECT min(s2.posicao) + 1 FROM public.crm_stages s2 WHERE s2.funil_id = c.funil_id)
--    AND (EXISTS (SELECT 1 FROM public.saved_contacts s WHERE s.instancia = c.instancia AND s.numero IS NOT NULL
--                   AND public.crm_norm_phone(s.numero) = public.crm_norm_phone(c.phone))
--      OR EXISTS (SELECT 1 FROM public.appointments a WHERE a.instancia = c.instancia AND a.contact_numero IS NOT NULL
--                   AND public.crm_norm_phone(a.contact_numero) = public.crm_norm_phone(c.phone)));
