// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { handleProposalPdf, type ProposalPdfDeps } from '../../supabase/functions/proposal-pdf/proposalPdfHandler';
import { buildServerProposalPdfs, pickProposalOptions } from './serverProposalPdf';
import { installServerImageShim } from './serverImageShim';

installServerImageShim();

const KEY = 'pbr_ro_' + 'a'.repeat(43);
const OWNER = '11111111-2222-3333-4444-555555555555';
const snapshot = [
    { id: 11, name: 'Nano Cerâmica (WhatsApp)', measurements: [{ id: 1, largura: '1,20', altura: '1,00', quantidade: 2, ambiente: 'Sala', pelicula: 'Nano Cerâmica', active: true }], generalDiscount: { value: '5', type: 'percentage' } },
];

const deps = (over: Partial<ProposalPdfDeps> = {}) => {
    const saved: any[] = [];
    const removed: string[][] = [];
    const base: ProposalPdfDeps = {
        findKey: async () => ({ keyId: 'k1', organizationId: 'o1', scopes: ['proposals:read', 'proposals:write'] }),
        load: async () => ({
            ok: true, owner_id: OWNER, client: { id: 7, nome: 'Ana Souza' },
            user_info: { nome: 'Películas Brasil', logo: 'https://exemplo.com/logo.png' },
            films: [{ nome: 'Nano Cerâmica', preco: 200 }], snapshot,
        }),
        pick: pickProposalOptions as ProposalPdfDeps['pick'],
        build: input => buildServerProposalPdfs({ ...input, options: input.options as any, now: new Date('2026-12-01T12:00:00-03:00') }),
        inlineImage: async () => null,
        upload: async (owner) => `${owner}/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.pdf`,
        remove: async paths => { removed.push(paths); },
        save: async args => {
            saved.push(args);
            return { ok: true, client_id: 7, client_name: 'Ana Souza', portal_id: 'p1', portal_token: 'tok', portal_share_code: 'Code_1', expires_at: args.expiresAt };
        },
        ...over,
    };
    return { deps: base, saved, removed };
};

const post = (body: unknown, key: string | null = KEY) => new Request('https://x/proposal-pdf', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(key ? { 'x-crm-key': key } : {}) },
    body: JSON.stringify(body),
});

describe('handleProposalPdf', () => {
    it('gera, salva e devolve o link para a equipe revisar', async () => {
        const { deps: d, saved } = deps();
        const inline = vi.fn(async () => null);
        const response = await handleProposalPdf(post({ operador: '5583999990000', telefone: '83988887777' }), { ...d, inlineImage: inline });
        const body = await response.json();
        expect(response.status).toBe(200);
        expect(body).toMatchObject({
            sucesso: true, cliente: 'Ana Souza', link: 'https://app.filmstec.shop/p/ana/Code_1',
            opcoes: [{ nome: 'Nano Cerâmica (WhatsApp)', total: 456 }],
        });
        expect(inline).toHaveBeenCalledWith('https://exemplo.com/logo.png');
        expect(saved[0]).toMatchObject({ keyId: 'k1', organizationId: 'o1', clientId: 7 });
        expect(saved[0].pdfs[0]).toMatchObject({ pdf_path: `${OWNER}/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.pdf`, total_preco: 456 });
    });

    it('recusa sem chave, sem permissão de escrita ou com empresa no pedido', async () => {
        expect((await handleProposalPdf(post({ operador: '1', telefone: '2' }, null), deps().deps)).status).toBe(401);
        const readOnly = deps({ findKey: async () => ({ keyId: 'k', organizationId: 'o', scopes: ['proposals:read'] }) });
        expect((await handleProposalPdf(post({ operador: '1', telefone: '2' }), readOnly.deps)).status).toBe(403);
        expect((await handleProposalPdf(post({ operador: '1', telefone: '2', organization_id: 'x' }), deps().deps)).status).toBe(400);
        expect((await handleProposalPdf(post({ telefone: '2' }), deps().deps)).status).toBe(400);
    });

    it('número fora da equipe e limite por hora', async () => {
        const op = deps({ load: async () => { throw new Error('CRM:operador'); } });
        const response = await handleProposalPdf(post({ operador: '1', telefone: '2' }), op.deps);
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ motivo: 'operador_nao_autorizado' });
        const limit = deps({ load: async () => { throw new Error('CRM:limite'); } });
        expect((await handleProposalPdf(post({ operador: '1', telefone: '2' }), limit.deps)).status).toBe(429);
    });

    it('explica quando não há opções ou a opção não existe', async () => {
        const noCompany = deps({ load: async () => ({ ok: true, owner_id: OWNER, client: { id: 7, nome: 'Ana' }, user_info: null, films: [], snapshot }) });
        expect(await (await handleProposalPdf(post({ operador: '1', telefone: '2' }), noCompany.deps)).json()).toMatchObject({ sucesso: false, motivo: 'empresa_sem_dados' });
        const empty = deps({ load: async () => ({ ok: true, owner_id: OWNER, client: { id: 7, nome: 'Ana' }, user_info: { nome: 'PB' }, films: [], snapshot: [] }) });
        expect(await (await handleProposalPdf(post({ operador: '1', telefone: '2' }), empty.deps)).json()).toMatchObject({ sucesso: false, motivo: 'sem_opcoes' });
        const missing = await handleProposalPdf(post({ operador: '1', telefone: '2', opcoes: ['Blackout'] }), deps().deps);
        expect(await missing.json()).toMatchObject({ sucesso: false, motivo: 'opcao_nao_encontrada', opcao: 'Blackout', disponiveis: ['Nano Cerâmica (WhatsApp)'] });
    });

    it('apaga os arquivos enviados se não conseguir salvar', async () => {
        const failing = deps({ save: async () => { throw new Error('db'); } });
        const response = await handleProposalPdf(post({ operador: '1', cliente_id: 7 }), failing.deps);
        expect(response.status).toBe(503);
        expect(failing.removed).toEqual([[`${OWNER}/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.pdf`]]);
    });
});
