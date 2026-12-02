// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { activeMeasurements, buildServerProposalPdfs, pickProposalOptions } from './serverProposalPdf';
import { imageSize, installServerImageShim } from './serverImageShim';

const measurement = (pelicula: string, extra: Record<string, unknown> = {}) => ({
    id: 1, largura: '1,20', altura: '1,00', quantidade: 2, ambiente: 'Sala', tipoAplicacao: 'Janela',
    pelicula, active: true, isNew: false, discount: { value: '0', type: 'percentage' }, ...extra,
});
const snapshot = [
    { id: 10, name: 'Opção 1', measurements: [measurement('Fumê G20')], generalDiscount: { value: '0', type: 'percentage' } },
    { id: 11, name: 'Nano Cerâmica (WhatsApp)', measurements: [measurement('Nano Cerâmica')], generalDiscount: { value: '5', type: 'percentage', discountValue: '5', discountType: 'percentage' } },
    { id: 12, name: 'Fumê G20 (WhatsApp)', measurements: [measurement('Fumê G20')], generalDiscount: { value: '0', type: 'percentage' } },
    { id: 13, name: 'Vazia', measurements: [measurement('Fumê G20', { active: false })], generalDiscount: { value: '0', type: 'percentage' } },
];
const films = [
    { nome: 'Nano Cerâmica', preco: 200, garantia_fabricante: 10, garantia_mao_de_obra: 1 },
    { nome: 'Fumê G20', preco: 120 },
];
// PNG 1x1 (o mesmo da logo padrão do app).
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

describe('pickProposalOptions', () => {
    it('sem nomes, pega as opções que a IA calculou', () => {
        const result = pickProposalOptions(snapshot);
        expect(result.ok && result.options.map(o => o.id)).toEqual([11, 12]);
    });
    it('acha pelo nome com ou sem "(WhatsApp)", sem diferença de maiúsculas', () => {
        const result = pickProposalOptions(snapshot, ['nano cerâmica', 'Opção 1']);
        expect(result.ok && result.options.map(o => o.id)).toEqual([11, 10]);
    });
    it('avisa opção desconhecida, sem medidas ou demais', () => {
        expect(pickProposalOptions(snapshot, ['Blackout'])).toMatchObject({ ok: false, motivo: 'opcao_nao_encontrada', nome: 'Blackout' });
        expect(pickProposalOptions(snapshot, ['Vazia'])).toMatchObject({ ok: false, motivo: 'opcao_sem_medidas' });
        expect(pickProposalOptions([snapshot[0]])).toMatchObject({ ok: false, motivo: 'sem_opcoes', disponiveis: ['Opção 1'] });
        const five = [1, 2, 3, 4, 5].map(i => ({ ...snapshot[0], id: i, name: `P${i} (WhatsApp)` }));
        expect(pickProposalOptions(five)).toMatchObject({ ok: false, motivo: 'no_maximo_4_opcoes' });
    });
    it('só medidas ativas com largura e altura', () => {
        expect(activeMeasurements([measurement('x'), measurement('x', { largura: '0' }), measurement('x', { active: false })])).toHaveLength(1);
    });
});

describe('buildServerProposalPdfs', () => {
    it('gera um PDF por opção com os totais do app e a validade da empresa', async () => {
        installServerImageShim();
        const pick = pickProposalOptions(snapshot);
        if (!pick.ok) throw new Error('opções');
        const now = new Date('2026-12-01T23:30:00-03:00');
        const build = await buildServerProposalPdfs({
            clientRow: { id: 7, nome: 'Ana Souza', telefone: '83999990000', bairro: 'Manaíra' },
            userInfoRow: { nome: 'Películas Brasil', empresa: 'Películas Brasil', logo: PNG, proposal_validity_days: 7, payment_methods: [] },
            filmRows: films,
            options: pick.options,
            now,
        });
        expect(build.pdfs).toHaveLength(2);
        const [nano, fume] = build.pdfs;
        expect(new TextDecoder().decode(nano.bytes.slice(0, 5))).toBe('%PDF-');
        // 2 x 1,2 m² = 2,4 m²; Nano a R$ 200 = 480 com 5% de desconto = 456.
        expect(nano.row.total_m2).toBeCloseTo(2.4);
        expect(nano.row.subtotal).toBeCloseTo(480);
        expect(nano.total).toBeCloseTo(456);
        expect(nano.row.general_discount).toMatchObject({ value: 5, type: 'percentage', operation: 'discount' });
        expect(fume.total).toBeCloseTo(288);
        expect(nano.row.proposal_option_id).toBe(11);
        expect(nano.row.measurements[0]).not.toHaveProperty('isNew');
        // Emitido 01/12 às 23h30 no Brasil (já 02/12 em UTC): nome do arquivo e validade no dia do Brasil.
        expect(nano.row.nome_arquivo).toBe('orcamento_ana_souza_nano_cerâmica_(whatsapp)_01-12-2026.pdf');
        expect(build.portalExpiresAt).toBe('2026-12-08T23:59:59-03:00');
    });
});

describe('imageSize', () => {
    it('lê largura e altura de PNG', () => {
        expect(imageSize(PNG)).toEqual({ width: 1, height: 1 });
        expect(imageSize('https://x/logo.png')).toBeNull();
    });
});
