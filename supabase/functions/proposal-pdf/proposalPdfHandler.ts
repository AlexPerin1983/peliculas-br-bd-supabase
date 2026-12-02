// Gera o PDF da proposta no servidor, a pedido da equipe pelo WhatsApp
// (Conversa Bridge Ai). Separado do Deno.serve para ser testado no Vitest com um
// banco de mentira: quem chama passa as funções que leem e gravam.
//
// Segurança (as mesmas regras do crm-read):
// - chave x-crm-key da empresa com a permissão proposals:write;
// - o número de quem pediu precisa ser da equipe (o banco confere);
// - o cliente só é achado dentro da empresa da chave;
// - NADA vai ao cliente: devolve o link para a equipe revisar;
// - nada de chave, telefone ou resposta nos registros (console).
import { CRM_KEY_HEADER, isPlausibleCrmKey, sha256Hex } from '../crm-read/crmReadLogic.ts';
import { proposalPortalUrl } from '../crm-read/crmTeamLogic.ts';

export interface PdfKeyRecord { keyId: string; organizationId: string; scopes: string[] }

export interface LoadedProposalData {
    ok: boolean;
    motivo?: string;
    owner_id?: string;
    client?: Record<string, unknown>;
    user_info?: Record<string, unknown> | null;
    films?: Record<string, unknown>[];
    snapshot?: unknown;
}

export interface BuiltPdf {
    optionName: string;
    total: number;
    bytes: Uint8Array;
    row: Record<string, unknown>;
}

export interface ProposalPdfDeps {
    findKey: (tokenHash: string) => Promise<PdfKeyRecord | null>;
    load: (args: { keyId: string; organizationId: string; operator: string; phone: string | null; clientId: number | null }) => Promise<LoadedProposalData>;
    // Escolhe as opções (ou explica por que não dá).
    pick: (snapshot: unknown, names: string[] | null) =>
        | { ok: true; options: unknown[] }
        | { ok: false; motivo: string; disponiveis: string[]; nome?: string };
    build: (input: { clientRow: Record<string, unknown>; userInfoRow: Record<string, unknown> | null; filmRows: Record<string, unknown>[]; options: unknown[] }) =>
        Promise<{ pdfs: BuiltPdf[]; portalExpiresAt: string }>;
    // Logo/assinatura guardadas como endereço: baixa e devolve em data URL (ou null).
    inlineImage?: (url: string) => Promise<string | null>;
    upload: (ownerId: string, bytes: Uint8Array) => Promise<string>;
    remove: (paths: string[]) => Promise<void>;
    save: (args: { keyId: string; organizationId: string; operator: string; clientId: number; pdfs: Record<string, unknown>[]; expiresAt: string }) =>
        Promise<Record<string, any>>;
    logError?: (code: string) => void;
}

const MAX_BODY_BYTES = 4_096;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
    status,
    headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
    },
});

const UNAUTHORIZED = () => json({ error: 'Chave de acesso ausente ou inválida.' }, 401);
const FORBIDDEN = () => json({ error: 'Esta chave não pode fazer esta ação.' }, 403);

const MOTIVOS: Record<string, string> = {
    cliente_nao_encontrado: 'Não achei esse cliente no app.',
    sem_opcoes: 'Esse cliente ainda não tem opções calculadas. Peça para calcular a proposta primeiro.',
    opcao_nao_encontrada: 'Não achei essa opção na proposta do cliente.',
    opcao_sem_medidas: 'Essa opção está sem medidas ativas.',
    no_maximo_4_opcoes: 'No máximo 4 opções por link.',
    empresa_sem_dados: 'Os dados da empresa (nome, logo, formas de pagamento) não estão preenchidos no app.',
};

const teamError = (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error ?? '');
    if (message.includes('CRM:operador')) {
        return json({ sucesso: false, motivo: 'operador_nao_autorizado', mensagem: 'Este número não é da equipe. Ação recusada.' }, 403);
    }
    if (message.includes('CRM:permissao')) return FORBIDDEN();
    if (message.includes('CRM:limite')) return json({ error: 'Limite de ações por hora atingido. Tente mais tarde.' }, 429);
    return null;
};

const isRemote = (value: unknown): value is string => typeof value === 'string' && /^https:\/\//i.test(value);

export const handleProposalPdf = async (request: Request, deps: ProposalPdfDeps): Promise<Response> => {
    const logError = deps.logError ?? (() => {});
    if (request.method !== 'POST') return json({ error: 'Use POST.' }, 405);

    const key = request.headers.get(CRM_KEY_HEADER);
    if (!isPlausibleCrmKey(key)) return UNAUTHORIZED();

    let record: PdfKeyRecord | null;
    try {
        record = await deps.findKey(await sha256Hex(key));
    } catch {
        logError('key_lookup_failed');
        return json({ error: 'Serviço indisponível.' }, 503);
    }
    if (!record) return UNAUTHORIZED();
    if (!record.scopes.includes('proposals:write')) return FORBIDDEN();

    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) return json({ error: 'Pedido grande demais.' }, 413);
    let body: Record<string, unknown>;
    try {
        body = raw ? JSON.parse(raw) : {};
    } catch {
        return json({ error: 'JSON inválido.' }, 400);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'JSON inválido.' }, 400);
    // A empresa vem só da chave.
    if ('company_id' in body || 'organization_id' in body) return json({ error: 'Campo não permitido.' }, 400);

    const operator = typeof body.operador === 'string' ? body.operador.trim() : '';
    const phone = typeof body.telefone === 'string' && body.telefone.trim() ? body.telefone.trim() : null;
    const clientId = Number.isInteger(body.cliente_id) && Number(body.cliente_id) > 0 ? Number(body.cliente_id) : null;
    const names = Array.isArray(body.opcoes)
        ? body.opcoes.filter((name): name is string => typeof name === 'string' && name.trim() !== '').map(name => name.trim().slice(0, 80))
        : null;
    if (!operator) return json({ error: 'Informe o operador.' }, 400);
    if (!phone && !clientId) return json({ error: 'Informe o telefone ou o número do cliente.' }, 400);
    if (names && names.length > 4) return json({ sucesso: false, motivo: 'no_maximo_4_opcoes', mensagem: MOTIVOS.no_maximo_4_opcoes });

    const base = { keyId: record.keyId, organizationId: record.organizationId, operator };

    let loaded: LoadedProposalData;
    try {
        loaded = await deps.load({ ...base, phone, clientId });
    } catch (error) {
        const mapped = teamError(error);
        if (mapped) return mapped;
        logError('load_failed');
        return json({ error: 'Serviço indisponível.' }, 503);
    }
    if (!loaded.ok || !loaded.client || !loaded.owner_id) {
        const motivo = loaded.motivo ?? 'cliente_nao_encontrado';
        return json({ sucesso: false, motivo, mensagem: MOTIVOS[motivo] ?? 'Não foi possível gerar.' });
    }

    // Sem os dados da empresa o PDF sairia com os dados de exemplo do app.
    if (!loaded.user_info) {
        return json({ sucesso: false, motivo: 'empresa_sem_dados', mensagem: MOTIVOS.empresa_sem_dados });
    }

    const picked = deps.pick(loaded.snapshot, names && names.length ? names : null);
    if (!picked.ok) {
        return json({ sucesso: false, motivo: picked.motivo, mensagem: MOTIVOS[picked.motivo] ?? 'Não foi possível gerar.', opcao: picked.nome, disponiveis: picked.disponiveis });
    }

    const userInfoRow: Record<string, unknown> = { ...loaded.user_info };
    if (deps.inlineImage) {
        for (const field of ['logo', 'assinatura'] as const) {
            if (isRemote(userInfoRow[field])) {
                userInfoRow[field] = await deps.inlineImage(userInfoRow[field] as string).catch(() => null);
            }
        }
    }

    let built: { pdfs: BuiltPdf[]; portalExpiresAt: string };
    try {
        built = await deps.build({ clientRow: loaded.client, userInfoRow, filmRows: loaded.films ?? [], options: picked.options });
    } catch {
        logError('build_failed');
        return json({ error: 'Não consegui gerar o PDF.' }, 500);
    }

    const paths: string[] = [];
    try {
        for (const pdf of built.pdfs) paths.push(await deps.upload(loaded.owner_id, pdf.bytes));
        const saved = await deps.save({
            ...base,
            clientId: Number(loaded.client.id),
            pdfs: built.pdfs.map((pdf, index) => ({ ...pdf.row, pdf_path: paths[index] })),
            expiresAt: built.portalExpiresAt,
        });
        if (!saved?.ok) {
            await deps.remove(paths).catch(() => logError('cleanup_failed'));
            const motivo = String(saved?.motivo ?? 'cliente_nao_encontrado');
            return json({ sucesso: false, motivo, mensagem: MOTIVOS[motivo] ?? 'Não foi possível gerar.' });
        }
        const accessKey = typeof saved.portal_share_code === 'string' && saved.portal_share_code ? saved.portal_share_code : String(saved.portal_token);
        return json({
            sucesso: true,
            cliente_id: saved.client_id,
            cliente: saved.client_name,
            link: proposalPortalUrl(accessKey, String(saved.client_name ?? '')),
            portal_id: saved.portal_id,
            expira_em: saved.expires_at,
            opcoes: built.pdfs.map(pdf => ({ nome: pdf.optionName, total: Math.round(pdf.total * 100) / 100 })),
        });
    } catch (error) {
        await deps.remove(paths).catch(() => logError('cleanup_failed'));
        const mapped = teamError(error);
        if (mapped) return mapped;
        logError('save_failed');
        return json({ error: 'Não consegui salvar o PDF.' }, 503);
    }
};
