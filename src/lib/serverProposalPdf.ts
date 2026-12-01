// PDF da proposta gerado no servidor (função proposal-pdf), pedido pela equipe
// pelo WhatsApp. Usa o MESMO gerador e o MESMO cálculo de totais do app, então o
// arquivo sai igual ao que o app gera para a mesma opção. Só monta os arquivos e
// os dados de saved_pdfs; quem grava no Storage e no banco é a função.
import type { Client, Film, ProposalDiscount, ProposalOption, SavedPDF, UIMeasurement, UserInfo } from '../../types';
import { generatePDF } from '../../services/pdfGenerator';
import { computeProposalTotals } from './proposalTotals';
import { resolveProposalValidityDays } from './proposalValidity';
import { getDefaultProposalPaymentConfig, proposalPdfFilename } from './proposalPdfFiles';
import { mapRowToClient, mapRowToFilm, mapRowToUserInfo } from './crmRowMappers';

export const SERVER_PDF_TIME_ZONE = 'America/Sao_Paulo';
export const MAX_SERVER_PDF_OPTIONS = 4;
const WHATSAPP_SUFFIX = ' (WhatsApp)';

const norm = (value: unknown) => String(value ?? '').trim().toLowerCase();
const parseNumber = (value: unknown) => parseFloat(String(value ?? '').replace(',', '.'));

// Medidas que entram no PDF: as ativas com largura e altura (mesma regra do app).
export const activeMeasurements = (measurements: unknown): UIMeasurement[] =>
    (Array.isArray(measurements) ? measurements : []).filter((measurement: any) =>
        measurement?.active && parseNumber(measurement.largura) > 0 && parseNumber(measurement.altura) > 0
    ) as UIMeasurement[];

export type PickOptionsResult =
    | { ok: true; options: ProposalOption[] }
    | { ok: false; motivo: 'sem_opcoes' | 'opcao_nao_encontrada' | 'no_maximo_4_opcoes' | 'opcao_sem_medidas'; disponiveis: string[]; nome?: string };

// Opções pedidas pelo nome (com ou sem " (WhatsApp)"); sem nomes, as que a IA
// calculou ("<película> (WhatsApp)").
export const pickProposalOptions = (snapshot: unknown, names?: string[] | null): PickOptionsResult => {
    const all = (Array.isArray(snapshot) ? snapshot : [])
        .filter((option: any) => option && typeof option.name === 'string') as ProposalOption[];
    const disponiveis = all.filter(option => activeMeasurements(option.measurements).length > 0).map(option => option.name);
    const wanted = (names ?? []).map(name => String(name ?? '').trim()).filter(Boolean);

    let chosen: ProposalOption[];
    if (wanted.length) {
        chosen = [];
        for (const name of wanted) {
            const found = all.find(option => norm(option.name) === norm(name))
                ?? all.find(option => norm(option.name) === norm(name + WHATSAPP_SUFFIX))
                ?? all.find(option => norm(option.name).replace(/\s*\(whatsapp\)$/, '') === norm(name));
            if (!found) return { ok: false, motivo: 'opcao_nao_encontrada', disponiveis, nome: name };
            if (!chosen.includes(found)) chosen.push(found);
        }
    } else {
        chosen = all.filter(option => option.name.endsWith(WHATSAPP_SUFFIX));
    }

    if (!chosen.length) return { ok: false, motivo: 'sem_opcoes', disponiveis };
    if (chosen.length > MAX_SERVER_PDF_OPTIONS) return { ok: false, motivo: 'no_maximo_4_opcoes', disponiveis };
    const empty = chosen.find(option => activeMeasurements(option.measurements).length === 0);
    if (empty) return { ok: false, motivo: 'opcao_sem_medidas', disponiveis, nome: empty.name };
    return { ok: true, options: chosen };
};

// Último dia de validade (AAAA-MM-DD no fuso do Brasil).
const brazilDay = (ms: number) => new Date(ms - 3 * 3_600_000).toISOString().slice(0, 10);

export interface ServerProposalPdf {
    optionName: string;
    optionId: number;
    bytes: Uint8Array;
    total: number;
    // Colunas de saved_pdfs (sem user_id, client_id e pdf_path, que a função põe).
    row: {
        client_name: string;
        date: string;
        expiration_date: string;
        total_preco: number;
        total_m2: number;
        subtotal: number;
        general_discount_amount: number;
        general_discount: SavedPDF['generalDiscount'];
        nome_arquivo: string;
        measurements: unknown[];
        status: 'pending';
        proposal_option_name: string;
        proposal_option_id: number;
        payment_config: unknown;
    };
}

export interface ServerProposalBuild {
    client: Client;
    pdfs: ServerProposalPdf[];
    // Fim do último dia de validade (23:59:59 no Brasil), para o link.
    portalExpiresAt: string;
}

export const buildServerProposalPdfs = async (input: {
    clientRow: Record<string, unknown>;
    userInfoRow: Record<string, unknown> | null;
    filmRows: Record<string, unknown>[];
    options: ProposalOption[];
    now?: Date;
}): Promise<ServerProposalBuild> => {
    const now = input.now ?? new Date();
    const client = mapRowToClient(input.clientRow);
    const userInfo: UserInfo = mapRowToUserInfo(input.userInfoRow ?? {});
    const films: Film[] = input.filmRows.map(mapRowToFilm);
    const paymentConfig = getDefaultProposalPaymentConfig(userInfo);
    let lastDay = brazilDay(now.getTime());
    const pdfs: ServerProposalPdf[] = [];

    for (const option of input.options) {
        const measurements = activeMeasurements(option.measurements);
        const generalDiscount: ProposalDiscount = option.generalDiscount ?? { value: '0', type: 'percentage' } as ProposalDiscount;
        const totals = computeProposalTotals({ measurements, films, generalDiscount });
        const blob = await generatePDF(client, userInfo, measurements, films, generalDiscount, totals, option.name, paymentConfig, { timeZone: SERVER_PDF_TIME_ZONE });
        const bytes = new Uint8Array(await blob.arrayBuffer());

        const validityDays = resolveProposalValidityDays(generalDiscount.validityDays, userInfo.proposalValidityDays);
        const expiration = new Date(now.getTime() + validityDays * 86_400_000);
        const day = brazilDay(expiration.getTime());
        if (day > lastDay) lastDay = day;

        pdfs.push({
            optionName: option.name,
            optionId: option.id,
            bytes,
            total: totals.finalTotal,
            row: {
                client_name: client.nome,
                date: now.toISOString(),
                expiration_date: expiration.toISOString(),
                total_preco: totals.finalTotal,
                total_m2: totals.totalM2,
                subtotal: totals.subtotal,
                general_discount_amount: totals.generalDiscountAmount,
                general_discount: {
                    ...generalDiscount,
                    value: parseNumber(generalDiscount.value) || 0,
                    type: generalDiscount.value ? generalDiscount.type : 'none',
                    operation: generalDiscount.operation === 'increase' ? 'increase' : 'discount',
                    expenseSnapshot: {
                        operationalExpenses: totals.operationalExpenses,
                        estimatedMaterialCost: totals.estimatedMaterialCost,
                        estimatedTotalCost: totals.estimatedTotalCost,
                        estimatedProfit: totals.estimatedProfit,
                        estimatedMarginPercentage: totals.estimatedMarginPercentage,
                        expensesByCategory: totals.expensesByCategory || [],
                    },
                } as SavedPDF['generalDiscount'],
                nome_arquivo: proposalPdfFilename(client.nome, option.name, now),
                measurements: measurements.map(({ isNew, ...rest }: any) => rest),
                status: 'pending',
                proposal_option_name: option.name,
                proposal_option_id: option.id,
                payment_config: paymentConfig,
            },
        });
    }

    return { client, pdfs, portalExpiresAt: `${lastDay}T23:59:59-03:00` };
};
