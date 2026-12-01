// PDF da proposta gerado no servidor, pedido pela equipe pelo WhatsApp
// (Conversa Bridge Ai): "gera o PDF da Ana" → PDF igual ao do app + link da
// proposta, que volta para a equipe revisar. Nada vai ao cliente daqui.
//
// Autenticação: cabeçalho x-crm-key (mesma chave do crm-read, permissão
// proposals:write) + número de quem pediu na lista da equipe (operator_phones).
// Publicar com --no-verify-jwt: quem chama é o servidor do atendimento.
// O gerador vem de pdfBundle.js (gerado por scripts/proposal-pdf/build.mjs a
// partir do código do app). Requer: SUPABASE_URL e SUPABASE_SERVICE_ROLE_KEY.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { buildServerProposalPdfs, pickProposalOptions } from './pdfBundle.js';
import { handleProposalPdf } from './proposalPdfHandler.ts';

const PDF_BUCKET = 'pdfs';
const MAX_IMAGE_BYTES = 2_000_000;

const toBase64 = (bytes: Uint8Array) => {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(binary);
};

Deno.serve(async (request) => {
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!supabaseUrl || !serviceKey) {
        return new Response(JSON.stringify({ error: 'Serviço indisponível.' }), {
            status: 503, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
        });
    }

    const admin = createClient(supabaseUrl, serviceKey, {
        auth: { persistSession: false, autoRefreshToken: false },
    });

    return handleProposalPdf(request, {
        findKey: async (tokenHash) => {
            const { data, error } = await admin.rpc('crm_read_key_lookup', { p_token_hash: tokenHash });
            if (error) throw error;
            const row = Array.isArray(data) ? data[0] : data;
            return row?.organization_id
                ? { keyId: row.key_id, organizationId: row.organization_id, scopes: Array.isArray(row.scopes) ? row.scopes : [] }
                : null;
        },
        load: async ({ keyId, organizationId, operator, phone, clientId }) => {
            const { data, error } = await admin.rpc('crm_proposal_pdf_load', {
                p_key_id: keyId, p_organization_id: organizationId, p_operator: operator, p_phone: phone, p_client_id: clientId,
            });
            if (error) throw new Error(error.message ?? 'rpc');
            return data;
        },
        pick: (snapshot, names) => pickProposalOptions(snapshot, names),
        build: ({ clientRow, userInfoRow, filmRows, options }) =>
            buildServerProposalPdfs({ clientRow, userInfoRow, filmRows, options }),
        inlineImage: async (url) => {
            const response = await fetch(url, { signal: AbortSignal.timeout(5_000) });
            if (!response.ok) return null;
            const type = response.headers.get('content-type') ?? '';
            if (!/^image\/(png|jpe?g)/i.test(type)) return null;
            const bytes = new Uint8Array(await response.arrayBuffer());
            if (bytes.length > MAX_IMAGE_BYTES) return null;
            return `data:${type.split(';')[0]};base64,${toBase64(bytes)}`;
        },
        upload: async (ownerId, bytes) => {
            const path = `${ownerId}/${crypto.randomUUID()}.pdf`;
            const { error } = await admin.storage.from(PDF_BUCKET).upload(path, bytes, {
                contentType: 'application/pdf', upsert: false,
            });
            if (error) throw error;
            return path;
        },
        remove: async (paths) => {
            if (paths.length) await admin.storage.from(PDF_BUCKET).remove(paths);
        },
        save: async ({ keyId, organizationId, operator, clientId, pdfs, expiresAt }) => {
            const { data, error } = await admin.rpc('crm_proposal_pdf_save', {
                p_key_id: keyId, p_organization_id: organizationId, p_operator: operator,
                p_client_id: clientId, p_pdfs: pdfs, p_expires_at: expiresAt,
            });
            if (error) throw new Error(error.message ?? 'rpc');
            return data;
        },
        logError: (code) => console.error(`proposal-pdf: ${code}`),
    });
});
