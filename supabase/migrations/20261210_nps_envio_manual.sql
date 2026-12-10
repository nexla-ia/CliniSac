-- ============================================================================
-- NPS: envio manual da pesquisa de satisfação (sem depender da agenda)
-- ----------------------------------------------------------------------------
-- Pedido da Benver: mandar a pesquisa direto pros contatos, escolhendo do
-- sistema, subindo uma planilha de leads, ou de dentro da conversa.
--
-- 1) nps_envios: fila. O app só INSERE (tela NPS e botão na conversa).
-- 2) process_nps_envios (cron, a cada minuto): manda 1 pesquisa por clínica
--    por minuto (mesmo ritmo do disparo, pra proteger o número). Mesma
--    enquete da pós-consulta (Ótima/Boa/Regular/Ruim), gravada como
--    poll_kind 'satisfacao' — entra nas Métricas > NPS.
--    Pula quem já recebeu pesquisa nos últimos 7 dias e clínica sem NPS.
-- 3) apply_satisfaction_poll_vote passa a valer também SEM consulta:
--    Ótima/Boa -> link do Google; Regular/Ruim -> alerta pra recepção.
--
-- Idempotente.
-- ============================================================================

SET search_path TO public;

-- 1) Fila ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.nps_envios (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  instancia        text        NOT NULL,
  numero           text        NOT NULL,          -- só dígitos, com 55 no BR
  nome             text,
  origem           text        NOT NULL DEFAULT 'sistema' CHECK (origem IN ('sistema','planilha','conversa')),
  lote             uuid,
  status           text        NOT NULL DEFAULT 'pendente' CHECK (status IN ('pendente','enviado','pulado','erro')),
  motivo           text,
  created_by_email text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  processado_em    timestamptz
);
CREATE INDEX IF NOT EXISTS idx_nps_envios_fila ON public.nps_envios (instancia, status, created_at);

ALTER TABLE public.nps_envios ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_rw ON public.nps_envios;
CREATE POLICY tenant_rw ON public.nps_envios FOR ALL TO authenticated
  USING (public.auth_can_access_instancia(instancia))
  WITH CHECK (public.auth_can_access_instancia(instancia));
REVOKE ALL ON public.nps_envios FROM anon;
GRANT SELECT, INSERT, DELETE ON public.nps_envios TO authenticated;
GRANT ALL ON public.nps_envios TO service_role;

-- 2) Processa a fila ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.process_nps_envios()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  r            record;
  cnt          integer := 0;
  poll_name    text;
  tmpl         text;
  v_nome       text;
  session_id   text;
  payload      jsonb;
  zeroed_votes jsonb;
  recente      boolean;
BEGIN
  IF NOT pg_try_advisory_xact_lock(778905) THEN
    RETURN 0;
  END IF;

  FOR r IN
    SELECT DISTINCT ON (e.instancia)
      e.id, e.instancia, e.numero, e.nome,
      c.api_instancia, c.name AS company_name, c.followup_question_message,
      COALESCE(NULLIF(c.timezone, ''), '-03:00') AS tz_offset
    FROM public.nps_envios e
    JOIN public.companies c ON c.instance = e.instancia
    WHERE e.status = 'pendente'
    ORDER BY e.instancia, e.created_at
  LOOP
    BEGIN
      IF NOT public.company_module_on(r.instancia, 'nps') THEN
        UPDATE public.nps_envios SET status = 'erro', motivo = 'NPS não está no plano da clínica', processado_em = now()
         WHERE id = r.id;
        CONTINUE;
      END IF;

      -- Mesma pessoa já recebeu pesquisa nos últimos 7 dias? Pula.
      SELECT EXISTS (
        SELECT 1 FROM public.mensagens_geral m
         WHERE m.instancia = r.instancia
           AND m.poll_kind = 'satisfacao'
           AND m.created_at > now() - interval '7 days'
           AND right(regexp_replace(COALESCE(m.numero, ''), '[^0-9]', '', 'g'), 8) = right(r.numero, 8)
           AND public.crm_norm_phone(m.numero) = public.crm_norm_phone(r.numero)
      ) INTO recente;
      IF recente THEN
        UPDATE public.nps_envios SET status = 'pulado', motivo = 'Já recebeu pesquisa nos últimos 7 dias', processado_em = now()
         WHERE id = r.id;
        CONTINUE;
      END IF;

      v_nome := NULLIF(btrim(r.nome), '');
      tmpl := NULLIF(btrim(r.followup_question_message), '');
      IF tmpl IS NOT NULL THEN
        poll_name := tmpl;
        poll_name := replace(poll_name, '{nome}', COALESCE(v_nome, ''));
        poll_name := replace(poll_name, '{Nome}', COALESCE(v_nome, ''));
        poll_name := replace(poll_name, '{NOME}', COALESCE(v_nome, ''));
        poll_name := regexp_replace(poll_name, '\s+([!?,.])', '\1', 'g');  -- "Olá !" quando sem nome
      ELSE
        poll_name := CASE WHEN v_nome IS NOT NULL
          THEN format('Olá %s! 👋 Como foi seu atendimento na %s?', v_nome, r.company_name)
          ELSE format('Olá! 👋 Como foi seu atendimento na %s?', r.company_name) END;
      END IF;

      session_id := r.numero || '@s.whatsapp.net';
      zeroed_votes := jsonb_build_array(
        jsonb_build_object('option', 'Ótima', 'votes', 0),
        jsonb_build_object('option', 'Boa', 'votes', 0),
        jsonb_build_object('option', 'Regular', 'votes', 0),
        jsonb_build_object('option', 'Ruim', 'votes', 0)
      );

      INSERT INTO public.mensagens_geral
        (instancia, numero, mensagem, type, "horaLastMessage", created_at, aplicativo,
         poll_name, poll_options, poll_votes, poll_selectable_count, poll_kind)
      VALUES
        (r.instancia, session_id, '📊 ' || poll_name, 'atendente',
         to_char(now() AT TIME ZONE (r.tz_offset)::interval, 'HH24:MI'), now(), 'whatsapp',
         poll_name, '["Ótima","Boa","Regular","Ruim"]'::jsonb, zeroed_votes, 1, 'satisfacao');

      payload := jsonb_build_object(
        'number', r.numero, 'name', poll_name,
        'selectableCount', 1, 'values', jsonb_build_array('Ótima', 'Boa', 'Regular', 'Ruim'), 'delay', 1200,
        'instancia', r.instancia, 'api_instancia', r.api_instancia,
        'session_id', session_id, 'contact_nome', v_nome,
        'company', r.company_name,
        'sender_name', 'Sistema (Pesquisa de satisfação)', 'sender_email', 'sistema@clinisac');
      PERFORM net.http_post(
        url := 'https://n8n.nexladesenvolvimento.com.br/webhook/templete-pergunta',
        body := payload, headers := '{"Content-Type": "application/json"}'::jsonb);

      UPDATE public.nps_envios SET status = 'enviado', motivo = NULL, processado_em = now() WHERE id = r.id;
      cnt := cnt + 1;
    EXCEPTION WHEN OTHERS THEN
      UPDATE public.nps_envios SET status = 'erro', motivo = left(SQLERRM, 300), processado_em = now() WHERE id = r.id;
    END;
  END LOOP;

  RETURN cnt;
END;
$$;

REVOKE ALL ON FUNCTION public.process_nps_envios() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.process_nps_envios() TO service_role;

DO $$
BEGIN
  PERFORM cron.unschedule('nps-envios');
EXCEPTION WHEN OTHERS THEN NULL;
END $$;

SELECT cron.schedule('nps-envios', '* * * * *', $cron$SELECT public.process_nps_envios();$cron$);

-- 3) Voto da pesquisa: vale com ou sem consulta -------------------------------
CREATE OR REPLACE FUNCTION public.apply_satisfaction_poll_vote()
RETURNS trigger LANGUAGE plpgsql
SET search_path TO 'public'
AS $$
DECLARE
  old_ruim integer;
  new_ruim integer;
  old_bom  integer;
  new_bom  integer;
  v_inst   text;
  v_num    text;
  v_nome   text;
  appt     record;
  comp     record;
  session_id text;
  msg      text;
  tmpl     text;
  payload  jsonb;
BEGIN
  IF NEW.poll_kind IS DISTINCT FROM 'satisfacao' THEN RETURN NEW; END IF;
  IF NEW.poll_votes IS NOT DISTINCT FROM OLD.poll_votes
     AND NEW.poll_options IS NOT DISTINCT FROM OLD.poll_options THEN
    RETURN NEW;
  END IF;

  SELECT
    COALESCE(SUM(CASE WHEN lower(btrim(COALESCE(x->>'option', x->>'optionName', x->>'name',''))) IN ('regular','ruim')
      THEN (CASE WHEN jsonb_typeof(x->'voters')='array' THEN jsonb_array_length(x->'voters') WHEN (x->>'votes') ~ '^\d+$' THEN (x->>'votes')::int ELSE 0 END)
      ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN lower(btrim(COALESCE(x->>'option', x->>'optionName', x->>'name',''))) IN ('ótima','otima','boa')
      THEN (CASE WHEN jsonb_typeof(x->'voters')='array' THEN jsonb_array_length(x->'voters') WHEN (x->>'votes') ~ '^\d+$' THEN (x->>'votes')::int ELSE 0 END)
      ELSE 0 END), 0)
  INTO old_ruim, old_bom
  FROM jsonb_array_elements(COALESCE(OLD.poll_votes,'[]'::jsonb) || COALESCE(OLD.poll_options,'[]'::jsonb)) x;

  SELECT
    COALESCE(SUM(CASE WHEN lower(btrim(COALESCE(x->>'option', x->>'optionName', x->>'name',''))) IN ('regular','ruim')
      THEN (CASE WHEN jsonb_typeof(x->'voters')='array' THEN jsonb_array_length(x->'voters') WHEN (x->>'votes') ~ '^\d+$' THEN (x->>'votes')::int ELSE 0 END)
      ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN lower(btrim(COALESCE(x->>'option', x->>'optionName', x->>'name',''))) IN ('ótima','otima','boa')
      THEN (CASE WHEN jsonb_typeof(x->'voters')='array' THEN jsonb_array_length(x->'voters') WHEN (x->>'votes') ~ '^\d+$' THEN (x->>'votes')::int ELSE 0 END)
      ELSE 0 END), 0)
  INTO new_ruim, new_bom
  FROM jsonb_array_elements(COALESCE(NEW.poll_votes,'[]'::jsonb) || COALESCE(NEW.poll_options,'[]'::jsonb)) x;

  IF NOT ((new_ruim > 0 AND old_ruim = 0) OR (new_bom > 0 AND old_bom = 0)) THEN
    RETURN NEW;
  END IF;

  -- Quem respondeu: pela consulta (pós-consulta) ou pela própria mensagem (envio manual).
  v_inst := NEW.instancia;
  v_num  := regexp_replace(split_part(COALESCE(NEW.numero, ''), '@', 1), '[^0-9]', '', 'g');
  IF NEW.poll_appointment_id IS NOT NULL THEN
    SELECT instancia, contact_numero, contact_nome INTO appt
      FROM public.appointments WHERE id = NEW.poll_appointment_id;
    IF FOUND THEN
      v_inst := appt.instancia;
      v_num  := regexp_replace(COALESCE(appt.contact_numero, ''), '[^0-9]', '', 'g');
      v_nome := NULLIF(btrim(appt.contact_nome), '');
    END IF;
  END IF;
  IF v_num = '' THEN RETURN NEW; END IF;
  IF v_nome IS NULL THEN
    SELECT NULLIF(btrim(e.nome), '') INTO v_nome FROM public.nps_envios e
     WHERE e.instancia = v_inst AND right(e.numero, 8) = right(v_num, 8)
     ORDER BY e.created_at DESC LIMIT 1;
  END IF;
  IF v_nome IS NULL THEN
    SELECT NULLIF(btrim(s.nome), '') INTO v_nome FROM public.saved_contacts s
     WHERE s.instancia = v_inst AND s.numero IS NOT NULL
       AND right(regexp_replace(s.numero, '[^0-9]', '', 'g'), 8) = right(v_num, 8)
     LIMIT 1;
  END IF;

  -- Regular/Ruim → alerta pra recepção
  IF new_ruim > 0 AND old_ruim = 0 THEN
    INSERT INTO public.alerts (instancia, mensagem, numero)
    VALUES (
      v_inst,
      'Paciente ' || COALESCE(v_nome, 'sem nome')
        || ' avaliou o atendimento como regular/ruim na pesquisa de satisfação. Vale ligar antes que vire avaliação negativa no Google.',
      v_num || '@s.whatsapp.net'
    );

  -- Ótima/Boa → manda o link do Google NA HORA (se a clínica configurou)
  ELSIF new_bom > 0 AND old_bom = 0 THEN
    SELECT google_review_url, api_instancia, name AS company_name, followup_review_message
      INTO comp FROM public.companies WHERE instance = v_inst;

    IF comp.google_review_url IS NOT NULL AND comp.google_review_url <> '' THEN
      session_id := v_num || '@s.whatsapp.net';
      tmpl := NULLIF(btrim(comp.followup_review_message), '');
      IF tmpl IS NOT NULL THEN
        msg := tmpl;
        msg := replace(msg, '{nome}', COALESCE(v_nome, 'oi'));
        msg := replace(msg, '{Nome}', COALESCE(v_nome, 'oi'));
        msg := replace(msg, '{NOME}', COALESCE(v_nome, 'oi'));
        msg := replace(msg, '{link}', comp.google_review_url);
        msg := replace(msg, '{Link}', comp.google_review_url);
        msg := replace(msg, '{LINK}', comp.google_review_url);
      ELSE
        msg := format('Que ótimo, %s! 😄 Se puder, deixa sua avaliação — ajuda muito a gente: %s',
                      COALESCE(v_nome, 'oi'), comp.google_review_url);
      END IF;

      INSERT INTO public.mensagens_geral
        (instancia, numero, mensagem, type, "horaLastMessage", created_at, aplicativo)
      VALUES
        (v_inst, session_id, msg, 'atendente', to_char(now(), 'HH24:MI'), now(), 'whatsapp');

      payload := jsonb_build_object(
        'message', msg, 'session_id', session_id, 'phone', v_num,
        'instancia', v_inst, 'api_instancia', comp.api_instancia,
        'company', comp.company_name,
        'sender_name', 'Sistema (Pesquisa de satisfação)', 'sender_email', 'sistema@clinisac');
      BEGIN
        PERFORM net.http_post(
          url := 'https://n8n.nexladesenvolvimento.com.br/webhook/envioNexla',
          body := payload, headers := '{"Content-Type": "application/json"}'::jsonb);
      EXCEPTION WHEN OTHERS THEN
        RAISE NOTICE 'webhook link google fail: %', SQLERRM;
      END;

      -- a pesquisa mensal não repete o pedido pra ele nos próximos 30 dias
      UPDATE public.saved_contacts
         SET last_review_request_at = now()
       WHERE instancia = v_inst AND numero IS NOT NULL
         AND right(regexp_replace(numero, '[^0-9]', '', 'g'), 8) = right(v_num, 8);
    END IF;
  END IF;

  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_satisfaction_poll_vote ON public.mensagens_geral;
CREATE TRIGGER trg_satisfaction_poll_vote
  AFTER UPDATE OF poll_votes, poll_options ON public.mensagens_geral
  FOR EACH ROW
  WHEN (NEW.poll_kind = 'satisfacao')
  EXECUTE FUNCTION public.apply_satisfaction_poll_vote();

-- Conferência
SELECT jobname, schedule FROM cron.job WHERE jobname = 'nps-envios';
