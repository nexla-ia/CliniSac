-- ============================================================================
-- NPS pós-consulta e avaliação no Google só pra quem tem o módulo NPS
-- ----------------------------------------------------------------------------
-- As rotinas automáticas (cron) não olhavam o plano: o cadeado do Plano Base
-- só escondia a TELA de NPS, mas a enquete pós-consulta (1h depois do
-- "Concluído") e o pedido mensal de avaliação no Google saíam mesmo assim.
--
-- Agora as duas conferem public.company_module_on(instancia, 'nps'):
--   Plano Base  -> não envia (a não ser que o ADM libere o NPS à parte);
--   Completo / Business / Trial -> envia normalmente.
-- Lembrete, confirmação de presença e recall continuam pra todos os planos.
--
-- Corpo das funções = versão de 20261105_trava_dedupe_mensagem_igual, só com
-- o filtro novo. Recria company_module_on (20261118) pra garantir que existe.
-- Idempotente.
-- ============================================================================

SET search_path TO public;

create or replace function public.company_module_on(p_instancia text, p_key text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(
    (select case
       when c.modules ? p_key and jsonb_typeof(c.modules -> p_key) = 'boolean'
         then (c.modules ->> p_key)::boolean
       when c.plan in ('Base', 'Starter')
         then p_key not in ('financeiro', 'nps', 'disparo')
       else true
     end
     from public.companies c
     where c.instance = p_instancia
     limit 1),
    false)
$$;

revoke all on function public.company_module_on(text, text) from public, anon;
grant execute on function public.company_module_on(text, text) to service_role;

CREATE OR REPLACE FUNCTION public.process_appointment_followups()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  r          record;
  cnt        integer := 0;
  poll_name  text;
  tmpl       text;
  session_id text;
  payload    jsonb;
  zeroed_votes jsonb;
  ja_mandou  boolean;
BEGIN
  IF NOT pg_try_advisory_xact_lock(778901) THEN
    RETURN 0;
  END IF;

  FOR r IN
    SELECT
      a.id, a.contact_numero, a.contact_nome, a.starts_at, a.duration_minutes, a.instancia,
      c.api_instancia, c.name AS company_name, c.followup_question_message,
      COALESCE(NULLIF(c.timezone, ''), '-03:00') AS tz_offset,
      p.name AS prof_name
    FROM public.appointments a
    JOIN public.companies c ON c.instance = a.instancia
    LEFT JOIN public.professionals p ON p.id = a.professional_id
    WHERE a.status = 'concluido'
      AND public.company_module_on(a.instancia, 'nps')   -- NPS só pra quem tem o módulo (Plano Completo)
      AND a.followup_sent_at IS NULL
      AND a.contact_numero IS NOT NULL AND a.contact_numero <> ''
      AND a.starts_at + make_interval(mins => COALESCE(a.duration_minutes, 30)) <= now() - interval '1 hour'
      AND a.starts_at > now() - interval '3 days'
  LOOP
    BEGIN
      -- Trava extra: idem reminders -- se já tem um follow-up recém-criado
      -- pra esse agendamento, não manda de novo. Marca como enviado e sai.
      SELECT EXISTS (
        SELECT 1 FROM public.mensagens_geral
         WHERE poll_appointment_id = r.id
           AND poll_kind = 'satisfacao'
           AND created_at > now() - interval '2 minutes'
      ) INTO ja_mandou;

      IF ja_mandou THEN
        RAISE NOTICE 'process_appointment_followups: follow-up duplicado evitado pra appt %', r.id;
        UPDATE public.appointments SET followup_sent_at = now() WHERE id = r.id;
        CONTINUE;
      END IF;

      tmpl := NULLIF(btrim(r.followup_question_message), '');
      IF tmpl IS NOT NULL THEN
        poll_name := tmpl;
        poll_name := replace(poll_name, '{nome}', COALESCE(r.contact_nome, ''));
        poll_name := replace(poll_name, '{Nome}', COALESCE(r.contact_nome, ''));
        poll_name := replace(poll_name, '{NOME}', COALESCE(r.contact_nome, ''));
      ELSE
        poll_name := format(
          'Olá %s! 👋 Como foi sua consulta%s?',
          r.contact_nome,
          CASE WHEN r.prof_name IS NOT NULL AND r.prof_name <> '' THEN ' com ' || r.prof_name ELSE '' END);
      END IF;

      session_id := r.contact_numero || '@s.whatsapp.net';
      zeroed_votes := jsonb_build_array(
        jsonb_build_object('option', 'Ótima', 'votes', 0),
        jsonb_build_object('option', 'Boa', 'votes', 0),
        jsonb_build_object('option', 'Regular', 'votes', 0),
        jsonb_build_object('option', 'Ruim', 'votes', 0)
      );

      INSERT INTO public.mensagens_geral
        (instancia, numero, mensagem, type, "horaLastMessage", created_at, aplicativo,
         poll_name, poll_options, poll_votes, poll_selectable_count, poll_appointment_id, poll_kind)
      VALUES
        (r.instancia, session_id, '📊 ' || poll_name, 'atendente',
         to_char(now() AT TIME ZONE (r.tz_offset)::interval, 'HH24:MI'), now(), 'whatsapp',
         poll_name, '["Ótima","Boa","Regular","Ruim"]'::jsonb, zeroed_votes, 1, r.id, 'satisfacao');

      payload := jsonb_build_object(
        'number', r.contact_numero, 'name', poll_name,
        'selectableCount', 1, 'values', jsonb_build_array('Ótima', 'Boa', 'Regular', 'Ruim'), 'delay', 1200,
        'instancia', r.instancia, 'api_instancia', r.api_instancia,
        'session_id', session_id, 'appointment_id', r.id, 'contact_nome', r.contact_nome,
        'company', r.company_name,
        'sender_name', 'Sistema (Follow-up pós-consulta)', 'sender_email', 'sistema@clinisac');
      BEGIN
        PERFORM net.http_post(
          url := 'https://n8n.nexladesenvolvimento.com.br/webhook/templete-pergunta',
          body := payload, headers := '{"Content-Type": "application/json"}'::jsonb);
      EXCEPTION WHEN OTHERS THEN
        RAISE NOTICE 'webhook follow-up fail appt %: %', r.id, SQLERRM;
      END;

      UPDATE public.appointments SET followup_sent_at = now() WHERE id = r.id;
      cnt := cnt + 1;
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'process_appointment_followups falhou pra appt %: %', r.id, SQLERRM;
    END;
  END LOOP;

  RETURN cnt;
END;
$$;

CREATE OR REPLACE FUNCTION public.process_monthly_review_requests()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  r       record;
  cnt     integer := 0;
  msg     text;
  tmpl    text;
  session_id text;
  payload jsonb;
  ja_mandou boolean;
BEGIN
  IF NOT pg_try_advisory_xact_lock(778902) THEN
    RETURN 0;
  END IF;

  FOR r IN
    SELECT DISTINCT ON (sc.id)
      sc.id, sc.numero, sc.nome, sc.instancia, sc.last_review_request_at,
      c.api_instancia, c.name AS company_name, c.google_review_url, c.followup_review_message,
      COALESCE(NULLIF(c.timezone, ''), '-03:00') AS tz_offset
    FROM public.saved_contacts sc
    JOIN public.companies c ON c.instance = sc.instancia
    JOIN public.appointments a ON a.instancia = sc.instancia
      AND regexp_replace(a.contact_numero, '\D', '', 'g') = regexp_replace(sc.numero, '\D', '', 'g')
    WHERE c.google_review_url IS NOT NULL AND c.google_review_url <> ''
      AND public.company_module_on(c.instance, 'nps')   -- idem: avaliação Google faz parte do NPS
      AND a.status = 'concluido'
      AND a.starts_at > now() - interval '12 months'
      AND (sc.last_review_request_at IS NULL OR sc.last_review_request_at < now() - interval '30 days')
      AND sc.numero IS NOT NULL AND sc.numero <> ''
  LOOP
    BEGIN
      SELECT EXISTS (
        SELECT 1 FROM public.mensagens_geral
         WHERE instancia = r.instancia
           AND numero = r.numero || '@s.whatsapp.net'
           AND created_at > now() - interval '2 minutes'
      ) INTO ja_mandou;

      IF ja_mandou THEN
        RAISE NOTICE 'process_monthly_review_requests: pesquisa duplicada evitada pro contato %', r.id;
        UPDATE public.saved_contacts SET last_review_request_at = now() WHERE id = r.id;
        CONTINUE;
      END IF;

      tmpl := NULLIF(btrim(r.followup_review_message), '');
      IF tmpl IS NOT NULL THEN
        msg := tmpl;
        msg := replace(msg, '{nome}', COALESCE(NULLIF(btrim(r.nome), ''), 'tudo bem'));
        msg := replace(msg, '{Nome}', COALESCE(NULLIF(btrim(r.nome), ''), 'tudo bem'));
        msg := replace(msg, '{NOME}', COALESCE(NULLIF(btrim(r.nome), ''), 'tudo bem'));
        msg := replace(msg, '{link}', r.google_review_url);
        msg := replace(msg, '{Link}', r.google_review_url);
        msg := replace(msg, '{LINK}', r.google_review_url);
      ELSE
        msg := format(
          'Olá %s! 👋 Esperamos que esteja tudo bem. Se puder, deixa sua avaliação sobre o atendimento — ajuda muito a gente: %s',
          COALESCE(NULLIF(btrim(r.nome), ''), 'tudo bem'), r.google_review_url);
      END IF;

      session_id := r.numero || '@s.whatsapp.net';

      INSERT INTO public.mensagens_geral
        (instancia, numero, mensagem, type, "horaLastMessage", created_at, aplicativo)
      VALUES
        (r.instancia, session_id, msg, 'atendente',
         to_char(now() AT TIME ZONE (r.tz_offset)::interval, 'HH24:MI'), now(), 'whatsapp');

      payload := jsonb_build_object(
        'message', msg, 'session_id', session_id, 'phone', r.numero,
        'instancia', r.instancia, 'api_instancia', r.api_instancia,
        'company', r.company_name,
        'sender_name', 'Sistema (Pesquisa de satisfação)', 'sender_email', 'sistema@clinisac');
      BEGIN
        PERFORM net.http_post(
          url := 'https://n8n.nexladesenvolvimento.com.br/webhook/envioNexla',
          body := payload, headers := '{"Content-Type": "application/json"}'::jsonb);
      EXCEPTION WHEN OTHERS THEN
        RAISE NOTICE 'webhook pesquisa mensal fail contato %: %', r.id, SQLERRM;
      END;

      UPDATE public.saved_contacts SET last_review_request_at = now() WHERE id = r.id;
      cnt := cnt + 1;
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'process_monthly_review_requests falhou pro contato %: %', r.id, SQLERRM;
    END;
  END LOOP;

  RETURN cnt;
END;
$$;

-- Conferência: quais clínicas recebem NPS automático hoje
SELECT c.name, c.plan, public.company_module_on(c.instance, 'nps') AS nps_automatico
  FROM public.companies c
 WHERE c.instance IS NOT NULL
 ORDER BY 3 DESC, 1;
