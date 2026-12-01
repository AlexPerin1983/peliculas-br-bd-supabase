-- PDF da proposta gerado no SERVIDOR, pedido pela equipe pelo WhatsApp
-- (Conversa Bridge Ai). Decisão do dono (01/12/2026): a IA gera o PDF e o link
-- no app; o link volta para a equipe revisar e só vai ao cliente depois do "ok".
--
-- Fluxo (função proposal-pdf, com a service_role):
-- 1) crm_proposal_pdf_load: confere chave + permissão proposals:write + número da
--    equipe, acha o cliente DA EMPRESA DA CHAVE e devolve o que o gerador de PDF
--    precisa (cliente, dados da empresa do dono, catálogo, opções da proposta);
-- 2) a função gera os PDFs (mesmo código do app) e sobe no Storage em
--    pdfs/<dono>/<uuid>.pdf;
-- 3) crm_proposal_pdf_save: grava os orçamentos (saved_pdfs, em nome do dono) e
--    cria o link da proposta com as mesmas regras de create_proposal_portal.
-- Nada é enviado ao cliente aqui. Tudo fica em crm_team_actions.
-- Só a service_role chama estas funções.

-- 1) Dados para gerar os PDFs.
CREATE OR REPLACE FUNCTION public.crm_proposal_pdf_load(
    p_key_id uuid, p_organization_id uuid, p_operator text, p_phone text, p_client_id integer
) RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public AS $$
DECLARE
    v_owner uuid;
    v_client_id integer;
    v_client jsonb;
    v_info jsonb;
    v_films jsonb;
    v_snapshot jsonb;
BEGIN
    v_owner := public.crm_team_guard(p_key_id, p_organization_id, 'proposals:write', p_operator);

    SELECT f.client_id INTO v_client_id FROM public.crm_find_client(p_organization_id, p_phone, p_client_id) f LIMIT 1;
    IF v_client_id IS NULL THEN RETURN jsonb_build_object('ok', false, 'motivo', 'cliente_nao_encontrado'); END IF;

    SELECT to_jsonb(c) INTO v_client FROM public.clients c WHERE c.id = v_client_id;
    SELECT to_jsonb(u) INTO v_info FROM public.user_info u WHERE u.user_id = v_owner LIMIT 1;
    SELECT coalesce(jsonb_agg(to_jsonb(f)), '[]'::jsonb) INTO v_films FROM (
        SELECT DISTINCT ON (lower(trim(fl.nome))) fl.*
          FROM public.films fl
         WHERE fl.user_id IN (SELECT public.crm_company_users(p_organization_id))
           AND coalesce(trim(fl.nome), '') <> ''
         ORDER BY lower(trim(fl.nome)), (fl.user_id = v_owner) DESC
    ) f;
    SELECT s.snapshot INTO v_snapshot FROM public.proposal_option_states s WHERE s.client_id = v_client_id;

    RETURN jsonb_build_object(
        'ok', true,
        'owner_id', v_owner,
        'client', v_client,
        'user_info', v_info,
        'films', v_films,
        'snapshot', coalesce(v_snapshot, '[]'::jsonb)
    );
END;
$$;

-- 2) Grava os orçamentos e cria o link.
-- p_pdfs: [{pdf_path, client_name, date, expiration_date, total_preco, total_m2, subtotal,
--           general_discount_amount, general_discount, nome_arquivo, measurements,
--           proposal_option_name, proposal_option_id, payment_config}]
CREATE OR REPLACE FUNCTION public.crm_proposal_pdf_save(
    p_key_id uuid, p_organization_id uuid, p_operator text, p_client_id integer,
    p_pdfs jsonb, p_expires_at timestamptz
) RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public AS $$
DECLARE
    v_owner uuid;
    v_client record;
    v_item jsonb;
    v_pdf_id integer;
    v_pdf_ids integer[] := '{}';
    v_portal public.proposal_portals%ROWTYPE;
BEGIN
    v_owner := public.crm_team_guard(p_key_id, p_organization_id, 'proposals:write', p_operator);

    SELECT * INTO v_client FROM public.crm_find_client(p_organization_id, NULL, p_client_id) LIMIT 1;
    IF v_client.client_id IS NULL THEN RETURN jsonb_build_object('ok', false, 'motivo', 'cliente_nao_encontrado'); END IF;

    IF jsonb_typeof(p_pdfs) <> 'array' OR jsonb_array_length(p_pdfs) NOT BETWEEN 1 AND 4 THEN
        RAISE EXCEPTION 'CRM:pdfs';
    END IF;
    IF p_expires_at IS NULL OR p_expires_at <= now() OR p_expires_at > now() + interval '400 days' THEN
        RAISE EXCEPTION 'CRM:validade';
    END IF;

    FOR v_item IN SELECT value FROM jsonb_array_elements(p_pdfs) LOOP
        -- Só arquivos da pasta do dono desta empresa.
        IF coalesce(v_item->>'pdf_path', '') !~ ('^' || v_owner::text || '/[0-9a-f-]{36}\.pdf$') THEN
            RAISE EXCEPTION 'CRM:arquivo';
        END IF;

        INSERT INTO public.saved_pdfs (
            user_id, client_id, client_name, date, expiration_date, total_preco, total_m2, subtotal,
            general_discount_amount, general_discount, pdf_path, nome_arquivo, measurements, status,
            proposal_option_name, proposal_option_id, payment_config
        ) VALUES (
            v_owner, v_client.client_id, coalesce(v_item->>'client_name', v_client.client_name),
            v_item->>'date', v_item->>'expiration_date',
            (v_item->>'total_preco')::numeric, (v_item->>'total_m2')::numeric, (v_item->>'subtotal')::numeric,
            (v_item->>'general_discount_amount')::numeric, v_item->'general_discount',
            v_item->>'pdf_path', v_item->>'nome_arquivo', v_item->'measurements', 'pending',
            v_item->>'proposal_option_name',
            -- Como a sincronização do app: só guarda o número da opção se couber em integer.
            CASE WHEN (v_item->>'proposal_option_id') ~ '^[0-9]{1,10}$'
                  AND (v_item->>'proposal_option_id')::bigint <= 2147483647
                 THEN (v_item->>'proposal_option_id')::integer END,
            v_item->'payment_config'
        ) RETURNING id INTO v_pdf_id;
        v_pdf_ids := v_pdf_ids || v_pdf_id;
    END LOOP;

    -- Link: mesmas regras de create_proposal_portal (condição especial quando há desconto).
    INSERT INTO public.proposal_portals (organization_id, client_id, created_by, expires_at)
    VALUES (p_organization_id, v_client.client_id, v_owner, p_expires_at)
    RETURNING * INTO v_portal;

    INSERT INTO public.proposal_portal_items (
        portal_id, saved_pdf_id, position,
        condition_original_value, condition_final_value, condition_discount_amount,
        condition_discount_percent, condition_expires_at, condition_updated_at
    )
    SELECT
        v_portal.id,
        pdf.id,
        selected.ordinality::integer - 1,
        CASE WHEN discount.has_discount THEN discount.original_value END,
        CASE WHEN discount.has_discount THEN COALESCE(pdf.total_preco, 0) END,
        CASE WHEN discount.has_discount THEN discount.discount_amount END,
        CASE WHEN discount.has_discount AND discount.original_value > 0
            THEN round((discount.discount_amount / discount.original_value) * 100, 2)
        END,
        CASE WHEN discount.has_discount THEN p_expires_at END,
        CASE WHEN discount.has_discount THEN now() END
    FROM unnest(v_pdf_ids) WITH ORDINALITY AS selected(pdf_id, ordinality)
    JOIN public.saved_pdfs pdf ON pdf.id = selected.pdf_id
    CROSS JOIN LATERAL (
        SELECT
            COALESCE(pdf.general_discount_amount, 0) > 0
                AND COALESCE(pdf.general_discount->>'operation', 'discount') = 'discount' AS has_discount,
            GREATEST(
                COALESCE(pdf.subtotal, 0),
                COALESCE(pdf.total_preco, 0) + COALESCE(pdf.general_discount_amount, 0),
                COALESCE(pdf.total_preco, 0)
            )::numeric AS original_value,
            GREATEST(
                0,
                GREATEST(
                    COALESCE(pdf.subtotal, 0),
                    COALESCE(pdf.total_preco, 0) + COALESCE(pdf.general_discount_amount, 0),
                    COALESCE(pdf.total_preco, 0)
                ) - COALESCE(pdf.total_preco, 0)
            )::numeric AS discount_amount
    ) discount;

    INSERT INTO public.crm_team_actions (key_id, organization_id, action, operator_phone, client_id, reference)
    VALUES (p_key_id, p_organization_id, 'proposta_pdf', public.crm_phone_key(p_operator), v_client.client_id, v_portal.id::text);

    RETURN jsonb_build_object(
        'ok', true,
        'client_id', v_client.client_id,
        'client_name', v_client.client_name,
        'portal_id', v_portal.id,
        'portal_token', v_portal.token,
        'portal_share_code', v_portal.share_code,
        'expires_at', v_portal.expires_at,
        'pdf_ids', to_jsonb(v_pdf_ids)
    );
END;
$$;

DO $$
DECLARE fn text;
BEGIN
    FOREACH fn IN ARRAY ARRAY[
        'public.crm_proposal_pdf_load(uuid, uuid, text, text, integer)',
        'public.crm_proposal_pdf_save(uuid, uuid, text, integer, jsonb, timestamptz)'
    ] LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', fn);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', fn);
    END LOOP;
END;
$$;

-- Conferência depois de aplicar (as duas: anon = false, logado = false):
-- SELECT p.oid::regprocedure, has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
--        has_function_privilege('authenticated', p.oid, 'EXECUTE') AS logado
--   FROM pg_proc p WHERE p.proname LIKE 'crm\_proposal\_pdf\_%' AND p.pronamespace = 'public'::regnamespace;
