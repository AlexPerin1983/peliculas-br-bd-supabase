import type { AutomotiveVehicle, Client, UserInfo, Measurement, Film,FilmPriceOverrides, FilmWarrantyOverrides, ProposalPaymentConfig, ProposalPricingMode, SavedPDF, Totals } from '../types';
import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import { calculatePricingAreaM2 } from '../src/lib/pricingArea';
import { buildPdfAdjustmentDisplay, type PdfDisplayLineItem } from '../src/lib/pdfAdjustmentDisplay';
import { calculateProposalAdjustmentAmounts } from '../src/lib/proposalAdjustments';
import { createDefaultLogo } from './defaultLogo';
import { resolveProposalValidityDays } from '../src/lib/proposalValidity';
import { formatGarantiaMaoDeObra } from '../src/lib/filmWarranty';
import { resolveFilmWarranty } from '../src/lib/filmWarrantyOverrides';
import { DEFAULT_TERMO_RESPONSABILIDADE } from '../src/lib/termoResponsabilidade';
import type { PaymentMethod } from '../types';
import { calculateMeasurementPriceAdjustment, getMeasurementAdjustmentInputs } from '../src/lib/measurementPriceAdjustment';
import { resolveFilmPrices } from '../src/lib/filmPriceOverrides';
import { findFilmByName, getVisibleCustomFields } from '../src/lib/filmCatalog';
import { buildProposalPaymentOptions } from '../src/lib/paymentConditions';
import { buildAutomotiveWarrantyEntries, describeVehicleGlass, describeVehicleNotes, describeVehiclePackage, describeVehiclePartPrices, getVehicleCategoryInfo, getVehicleTotal } from '../src/lib/automotive';
import { formatOptionName } from '../src/lib/optionName';

// Define GeneralDiscount locally since it's not exported from types.ts
interface GeneralDiscount {
    value: string | number;
    type: 'percentage' | 'fixed' | 'none';
    operation?: 'discount' | 'increase';
    discountValue?: string | number;
    discountType?: 'percentage' | 'fixed' | 'none';
    increaseValue?: string | number;
    increaseType?: 'percentage' | 'fixed' | 'none';
    pricingMode?: ProposalPricingMode;
    filmPricingModes?: { [filmName: string]: 'area' | 'linear' };
    filmPriceOverrides?: FilmPriceOverrides;
    hideMeasurements?: boolean;
    incluirTermoResponsabilidade?: boolean;
    validityDays?: number;
    filmWarrantyOverrides?: FilmWarrantyOverrides;
    automotiveVehicles?: AutomotiveVehicle[];
}

const formatNumberBR = (number: number): string => {
    return new Intl.NumberFormat('pt-BR', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2
    }).format(number);
};

const formatAddressForPdf = (client: Client): string => {
    const parts = [
        client.logradouro && client.numero ? `${client.logradouro}, ${client.numero}` : client.logradouro,
        client.bairro,
        client.cidade && client.uf ? `${client.cidade} - ${client.uf}` : client.cidade,
        client.cep
    ];
    return parts.filter(Boolean).join(', ');
};

const calculateSavedItemAdjustments = (pdf: SavedPDF, allFilms: Film[]) => {
    const pricingMode = pdf.generalDiscount?.pricingMode === 'labor_only' ? 'labor_only' : 'complete';
    const filmPricingModes = pdf.generalDiscount?.filmPricingModes || {};
    const filmPriceOverrides = pdf.generalDiscount?.filmPriceOverrides;

    return (pdf.measurements || []).reduce((totals, measurement) => {
        if (measurement.active === false || (pricingMode !== 'labor_only' && filmPricingModes[measurement.pelicula] === 'linear')) {
            return totals;
        }

        const film = findFilmByName(allFilms, measurement.pelicula);
        const prices = resolveFilmPrices(film, filmPriceOverrides, measurement.pelicula);
        const unitPrice = pricingMode === 'labor_only'
            ? prices.maoDeObra
            : prices.preco > 0
                ? prices.preco
                : prices.maoDeObra;
        const basePrice = unitPrice * calculatePricingAreaM2(
            parseFloat(String(measurement.largura).replace(',', '.')) || 0,
            parseFloat(String(measurement.altura).replace(',', '.')) || 0,
            parseInt(String(measurement.quantidade), 10) || 0
        );
        const adjustment = calculateMeasurementPriceAdjustment(basePrice, measurement.discount);
        totals.increase += adjustment.increaseAmount;
        totals.discount += adjustment.discountAmount;
        return totals;
    }, { discount: 0, increase: 0 });
};

const calculatePaymentWithoutInterest = (total: number, installments?: number | null) => {
    if (!installments || installments === 0) return 0;
    return total / installments;
};

const calculatePaymentWithInterest = (total: number, method: PaymentMethod) => {
    const installments = method.parcelas_max;
    if (!installments || installments === 0) return { installmentValue: 0, customerTotal: 0 };

    let rawInstallment = 0;
    if (method.calculation_mode === 'operator_fee') {
        const fee = Number(method.operator_fee_rates?.[String(installments)]) || 0;
        if (fee >= 100) return { installmentValue: 0, customerTotal: 0 };
        rawInstallment = (total / (1 - fee / 100)) / installments;
    } else {
        const monthlyRate = (Number(method.juros) || 0) / 100;
        rawInstallment = monthlyRate === 0
            ? total / installments
            : total * (monthlyRate * Math.pow(1 + monthlyRate, installments)) / (Math.pow(1 + monthlyRate, installments) - 1);
    }

    const installmentValue = Math.ceil((rawInstallment - Number.EPSILON) * 100) / 100;
    return {
        installmentValue,
        customerTotal: Math.round((installmentValue * installments + Number.EPSILON) * 100) / 100,
    };
};

const calculateAdvancePayment = (total: number, percentage?: number | null) => {
    if (!percentage) return 0;
    return (total * percentage) / 100;
};

export const buildPrimaryPaymentSummary = (total: number, paymentConfig: ProposalPaymentConfig): string | null => {
    const method = paymentConfig.paymentMethods?.find(item => item.ativo && item.tipo !== 'observacao');
    if (!method) return paymentConfig.prazoPagamento?.trim() || null;

    switch (method.tipo) {
        case 'pix': {
            const discount = Number(method.porcentagem) || 0;
            const pixTotal = total * (1 - discount / 100);
            return `Pix: R$ ${formatNumberBR(pixTotal)}${discount > 0 ? ` (${discount}% de desconto)` : ''}`;
        }
        case 'boleto':
            return `Boleto: R$ ${formatNumberBR(total)}`;
        case 'parcelado_sem_juros': {
            const selections = buildProposalPaymentOptions(total, [method]);
            const selected = selections.at(-1);
            return selected ? `${selected.installments}x de R$ ${formatNumberBR(selected.installmentValue)} sem juros` : null;
        }
        case 'parcelado_com_juros': {
            // Com todas as formas: o "com juros" só vale depois do "sem juros".
            const selections = buildProposalPaymentOptions(total, paymentConfig.paymentMethods)
                .filter(option => option.methodType === 'parcelado_com_juros');
            const selected = selections.at(-1);
            return selected ? `${selected.installments}x de R$ ${formatNumberBR(selected.installmentValue)} no cartão` : null;
        }
        case 'adiantamento': {
            const percentage = Number(method.porcentagem) || 0;
            return `Entrada de ${percentage}%: R$ ${formatNumberBR(calculateAdvancePayment(total, percentage))}`;
        }
        default:
            return paymentConfig.prazoPagamento?.trim() || null;
    }
};

// allMethods: todas as formas da proposta, para o "com juros" começar depois do "sem juros".
export const buildPdfInstallmentLines = (total: number, method: PaymentMethod, indent = '', allMethods?: PaymentMethod[]): string[] => {
    const options = buildProposalPaymentOptions(total, allMethods ?? [method])
        .filter(option => option.methodType === method.tipo);
    // Sem juros em faixa (1x até Nx) sai numa linha só, com a maior parcela.
    const noInterestRange = method.tipo === 'parcelado_sem_juros'
        && options.every((option, index) => option.installments === index + 1);
    const selected = Array.isArray(method.selectedInstallments) && !noInterestRange
        ? options
        : options.slice(-1);
    return selected.flatMap(option => {
        if (method.tipo === 'parcelado_sem_juros') {
            const last = option.lastInstallmentValue != null ? ` (última R$ ${formatNumberBR(option.lastInstallmentValue)})` : '';
            return [`${indent}• Parcelado s/ Juros: ${option.installments}x de R$ ${formatNumberBR(option.installmentValue)}${last}`];
        }
        if (method.calculation_mode === 'operator_fee') {
            return [
                `${indent}• Cartão parcelado: ${option.installments}x de R$ ${formatNumberBR(option.installmentValue)}`,
                `${indent}  Total no cartão: R$ ${formatNumberBR(option.customerTotal)}`,
            ];
        }
        return [
            `${indent}• Parcelado c/ Juros: ${option.installments}x de R$ ${formatNumberBR(option.installmentValue)} (juros de ${method.juros || 0}% ao mês)`,
            `${indent}  Total parcelado: R$ ${formatNumberBR(option.customerTotal)}`,
        ];
    });
};

// Função auxiliar para calcular totais de um único PDF salvo
const calculateTotalsFromSavedPDF = (pdf: SavedPDF, allFilms: Film[]): Totals => {
    // Acessando as propriedades diretamente do objeto SavedPDF
    const totalM2 = pdf.totalM2 || 0;
    const subtotal = pdf.subtotal || 0;
    // Corrigindo o acesso à propriedade totalItemDiscount
    const savedItemAdjustments = calculateSavedItemAdjustments(pdf, allFilms);
    const totalItemDiscount = (pdf as any).totalItemDiscount ?? savedItemAdjustments.discount;
    const totalItemIncrease = (pdf as any).totalItemIncrease ?? savedItemAdjustments.increase;
    const generalDiscountAmount = pdf.generalDiscountAmount || 0;
    const finalTotal = pdf.totalPreco;
    const hasExplicitAdjustment = pdf.generalDiscount?.discountValue !== undefined
        || pdf.generalDiscount?.discountType !== undefined
        || pdf.generalDiscount?.increaseValue !== undefined
        || pdf.generalDiscount?.increaseType !== undefined;
    const adjustmentBase = Math.max(0, subtotal - totalItemDiscount + totalItemIncrease);
    const calculatedAdjustments = hasExplicitAdjustment && adjustmentBase > 0
        ? calculateProposalAdjustmentAmounts({
            value: String(pdf.generalDiscount?.value ?? ''),
            type: pdf.generalDiscount?.type === 'fixed' ? 'fixed' : 'percentage',
            operation: pdf.generalDiscount?.operation === 'increase' ? 'increase' : 'discount',
            discountValue: pdf.generalDiscount?.discountValue !== undefined ? String(pdf.generalDiscount.discountValue) : undefined,
            discountType: pdf.generalDiscount?.discountType === 'fixed' ? 'fixed' : pdf.generalDiscount?.discountType === 'percentage' ? 'percentage' : undefined,
            increaseValue: pdf.generalDiscount?.increaseValue !== undefined ? String(pdf.generalDiscount.increaseValue) : undefined,
            increaseType: pdf.generalDiscount?.increaseType === 'percentage' ? 'percentage' : pdf.generalDiscount?.increaseType === 'fixed' ? 'fixed' : undefined,
            pricingMode: pdf.generalDiscount?.pricingMode === 'labor_only' ? 'labor_only' : 'complete',
        }, adjustmentBase)
        : null;
    const generalIncreaseAmount = calculatedAdjustments?.generalIncreaseAmount ?? (
        pdf.generalDiscount?.operation === 'increase' ? generalDiscountAmount : 0
    );
    const generalFinalDiscountAmount = (calculatedAdjustments?.generalFinalDiscountAmount ?? (
        pdf.generalDiscount?.operation === 'discount' ? generalDiscountAmount : 0
    )) + (pdf.followUpDiscountAmount || 0);

    // Se subtotal não estiver disponível, calcula a partir do finalTotal e ajustes
    const calculatedSubtotal = subtotal || (
        finalTotal
        - generalIncreaseAmount
        + generalFinalDiscountAmount
        + totalItemDiscount
        - totalItemIncrease
    );

    // Recalcula priceAfterItemDiscounts para garantir consistência
    const priceAfterItemDiscounts = calculatedSubtotal - totalItemDiscount + totalItemIncrease;

    return {
        totalM2,
        subtotal: calculatedSubtotal,
        totalItemDiscount,
        totalItemIncrease,
        priceAfterItemDiscounts,
        generalDiscountAmount: generalFinalDiscountAmount > 0 ? generalFinalDiscountAmount : generalIncreaseAmount,
        generalIncreaseAmount,
        generalFinalDiscountAmount,
        finalTotal,
        totalQuantity: 0,
        totalLinearMeters: pdf.totalLinearMeters || 0,
        linearMeterCost: pdf.linearMeterCost || 0,
        totalMaterial: 0,
        totalLabor: 0,
        operationalExpenses: 0,
        expensesByCategory: [],
        estimatedMaterialCost: 0,
        estimatedTotalCost: 0,
        estimatedProfit: finalTotal,
        estimatedMarginPercentage: finalTotal > 0 ? 100 : 0,
        pricingMode: pdf.generalDiscount?.pricingMode === 'labor_only' ? 'labor_only' : 'complete'
    };
};

// Opções de quem gera fora do navegador (servidor): o fuso da data impressa.
// No app fica o fuso do aparelho, como sempre foi.
export interface PdfRenderOptions {
    timeZone?: string;
}

export const generatePDF = async (client: Client, userInfo: UserInfo, measurements: Measurement[], allFilms: Film[], generalDiscount: GeneralDiscount, totals: Totals, proposalOptionName: string, paymentConfig?: ProposalPaymentConfig, renderOptions: PdfRenderOptions = {}): Promise<Blob> => {
    const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });

    await renderPdfContent(doc, client, userInfo, [{ measurements, generalDiscount, totals, proposalOptionName, paymentConfig }], allFilms, true, false, renderOptions);

    return doc.output('blob');
};

// Regenera o PDF de um orçamento salvo a partir dos dados persistidos no banco.
// Usado quando o arquivo original já foi removido do Storage pela limpeza de
// orçamentos vencidos: os valores e medidas são reconstruídos de forma fiel; o
// cabeçalho usa os dados atuais da empresa (logo/contato).
export const regeneratePDFFromSaved = async (client: Client, userInfo: UserInfo, pdf: SavedPDF, allFilms: Film[]): Promise<Blob> => {
    const generalDiscount: GeneralDiscount = {
        value: pdf.generalDiscount?.value ?? '',
        type: pdf.generalDiscount?.type || 'none',
        operation: pdf.generalDiscount?.operation === 'increase' ? 'increase' : 'discount',
        discountValue: pdf.generalDiscount?.discountValue,
        discountType: pdf.generalDiscount?.discountType,
        increaseValue: pdf.generalDiscount?.increaseValue,
        increaseType: pdf.generalDiscount?.increaseType,
        pricingMode: pdf.generalDiscount?.pricingMode === 'labor_only' ? 'labor_only' : 'complete',
        filmPricingModes: pdf.generalDiscount?.filmPricingModes,
        filmPriceOverrides: pdf.generalDiscount?.filmPriceOverrides,
        hideMeasurements: pdf.generalDiscount?.hideMeasurements,
        incluirTermoResponsabilidade: pdf.generalDiscount?.incluirTermoResponsabilidade,
        validityDays: pdf.generalDiscount?.validityDays,
        filmWarrantyOverrides: pdf.generalDiscount?.filmWarrantyOverrides,
        automotiveVehicles: pdf.generalDiscount?.automotiveVehicles,
    };

    const totals = calculateTotalsFromSavedPDF(pdf, allFilms);

    return generatePDF(
        client,
        userInfo,
        pdf.measurements || [],
        allFilms,
        generalDiscount,
        totals,
        pdf.proposalOptionName || 'Opção',
        pdf.paymentConfig
    );
};

export const generateCombinedPDF = async (client: Client, userInfo: UserInfo, savedPdfs: SavedPDF[], allFilms: Film[]): Promise<Blob> => {
    const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });

    const optionsData = savedPdfs.map(pdf => ({
        measurements: pdf.measurements || [],
        generalDiscount: {
            value: pdf.generalDiscount?.value || '',
            type: pdf.generalDiscount?.type || 'none',
            operation: pdf.generalDiscount?.operation === 'increase' ? 'increase' : 'discount',
            discountValue: pdf.generalDiscount?.discountValue,
            discountType: pdf.generalDiscount?.discountType,
            increaseValue: pdf.generalDiscount?.increaseValue,
            increaseType: pdf.generalDiscount?.increaseType,
            pricingMode: pdf.generalDiscount?.pricingMode === 'labor_only' ? 'labor_only' : 'complete',
            filmPricingModes: pdf.generalDiscount?.filmPricingModes,
            filmPriceOverrides: pdf.generalDiscount?.filmPriceOverrides,
            hideMeasurements: pdf.generalDiscount?.hideMeasurements,
            incluirTermoResponsabilidade: pdf.generalDiscount?.incluirTermoResponsabilidade,
            validityDays: pdf.generalDiscount?.validityDays,
            filmWarrantyOverrides: pdf.generalDiscount?.filmWarrantyOverrides,
            automotiveVehicles: pdf.generalDiscount?.automotiveVehicles,
        } as GeneralDiscount,
        totals: calculateTotalsFromSavedPDF(pdf, allFilms),
        paymentConfig: undefined as ProposalPaymentConfig | undefined,
        proposalOptionName: pdf.proposalOptionName || 'Opção',
    }));

    await renderPdfContent(doc, client, userInfo, optionsData, allFilms, true, true);

    return doc.output('blob');
};


interface PdfWarrantyOption {
    measurements: Pick<Measurement, 'pelicula'>[];
    generalDiscount?: Pick<GeneralDiscount, 'filmWarrantyOverrides'>;
    totals: Pick<Totals, 'pricingMode'>;
    proposalOptionName: string;
}

// Seção "Garantias": uma entrada por película. Se a mesma película tem garantias
// diferentes entre as opções (ex.: garantia maior por um preço maior), cada
// garantia sai separada com o nome das opções.
export const buildPdfWarrantyEntries = (optionsData: PdfWarrantyOption[], allFilms: Film[]): { title: string; lines: string[] }[] => {
    const filmNames = Array.from(new Set(optionsData.flatMap(opt => opt.measurements.map(m => m.pelicula))));
    const entries: { title: string; lines: string[] }[] = [];

    for (const filmName of filmNames) {
        const film = findFilmByName(allFilms, filmName);
        const variants: { fabricante?: number; maoDeObra: string; optionNames: string[]; hasCompletePricing: boolean }[] = [];

        for (const opt of optionsData) {
            if (!opt.measurements.some(m => m.pelicula === filmName)) continue;
            const warranty = resolveFilmWarranty(film, opt.generalDiscount?.filmWarrantyOverrides, filmName);
            if (!warranty.garantiaFabricante && !warranty.garantiaMaoDeObra) continue;
            const maoDeObra = formatGarantiaMaoDeObra(warranty.garantiaMaoDeObra, warranty.garantiaMaoDeObraUnidade);
            const isComplete = opt.totals.pricingMode !== 'labor_only';
            const same = variants.find(v => v.fabricante === warranty.garantiaFabricante && v.maoDeObra === maoDeObra);
            if (same) {
                same.optionNames.push(opt.proposalOptionName);
                same.hasCompletePricing = same.hasCompletePricing || isComplete;
            } else {
                variants.push({ fabricante: warranty.garantiaFabricante, maoDeObra, optionNames: [opt.proposalOptionName], hasCompletePricing: isComplete });
            }
        }

        for (const variant of variants) {
            const lines: string[] = [];
            if (variant.hasCompletePricing) lines.push(`  - Garantia Fabricante: ${variant.fabricante || 'N/A'} anos`);
            lines.push(`  - Garantia Mão de Obra: ${variant.maoDeObra}`);
            entries.push({
                title: variants.length > 1 ? `${filmName} (${variant.optionNames.join(', ')})` : filmName,
                lines,
            });
        }
    }

    return entries;
};

// Função de renderização unificada
const renderPdfContent = async (
    doc: any,
    client: Client,
    userInfo: UserInfo,
    optionsData: { measurements: Measurement[], generalDiscount: GeneralDiscount, totals: Totals, proposalOptionName: string, paymentConfig?: ProposalPaymentConfig }[],
    allFilms: Film[],
    includeCover: boolean,
    isCombined: boolean = false,
    renderOptions: PdfRenderOptions = {}
) => {
    // Opções antigas se chamam "Opcao 1": no PDF sai "Opção 1".
    optionsData = optionsData.map(option => ({ ...option, proposalOptionName: formatOptionName(option.proposalOptionName) }));
    try {
        const pageWidth = doc.internal.pageSize.width;
        const pageHeight = doc.internal.pageSize.height;
        const margin = 15;

        // Usa a logo da empresa ou, enquanto não houver uma, um selo padrão
        // gerado com as iniciais da empresa nas cores da marca.
        const logoSource = userInfo.logo
            || createDefaultLogo(userInfo.empresa || userInfo.nome || 'P', userInfo.cores?.primaria || '#155eef')
            || '';

        const hexToRgb = (hex: string) => {
            const result = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
            return result ? [parseInt(result[1], 16), parseInt(result[2], 16), parseInt(result[3], 16)] : [0, 0, 0];
        };

        // Retorna preto ou branco, o que tiver melhor contraste sobre o fundo informado.
        // Usa luminância relativa (WCAG) para garantir legibilidade independente da cor da marca.
        const getContrastingTextColor = (bg: number[]): number[] => {
            const toLinear = (v: number) => {
                const s = v / 255;
                return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
            };
            const luminance = 0.2126 * toLinear(bg[0]) + 0.7152 * toLinear(bg[1]) + 0.0722 * toLinear(bg[2]);
            return luminance > 0.4 ? [33, 37, 41] : [255, 255, 255];
        };

        const bodyText = [33, 37, 41];

        const safeText = (text: any, x: number, y: number, options = {}) => {
            if (typeof text !== 'string') text = String(text || '');
            doc.text(text, x, y, options);
        };

        const addLogo = async (x: number, y: number, maxWidth: number, maxHeight: number) => {
            if (logoSource) {
                try {
                    const img = new Image();
                    img.src = logoSource;
                    await new Promise(resolve => {
                        img.onload = resolve;
                        img.onerror = resolve; // Continue even if logo fails
                    });

                    let imgWidth = img.width;
                    let imgHeight = img.height;
                    let ratio = imgWidth / imgHeight;

                    if (imgWidth > maxWidth) {
                        imgWidth = maxWidth;
                        imgHeight = imgWidth / ratio;
                    }
                    if (imgHeight > maxHeight) {
                        imgHeight = maxHeight;
                        imgWidth = imgHeight * ratio;
                    }

                    doc.addImage(logoSource, 'PNG', x, y, imgWidth, imgHeight);
                } catch (error) {
                    console.error("Erro ao adicionar logo:", error);
                }
            }
        };

        // Renderiza um glifo do Font Awesome Brands (ja carregado pelo app via
        // CDN) num canvas e devolve como PNG para embutir no PDF. Retorna null
        // se a fonte nao estiver disponivel (o chamador usa o fallback em texto).
        const renderBrandIcon = async (
            glyph: string,
            color: [number, number, number]
        ): Promise<{ dataUrl: string; aspect: number } | null> => {
            try {
                if (typeof document === 'undefined' || !document.fonts) return null;
                const fontSpec = '400 96px "Font Awesome 6 Brands"';
                await document.fonts.load(fontSpec, glyph);
                if (!document.fonts.check(fontSpec, glyph)) return null;

                const probe = document.createElement('canvas').getContext('2d');
                if (!probe) return null;
                probe.font = fontSpec;
                const width = Math.ceil(probe.measureText(glyph).width);
                if (width <= 0) return null;

                const canvas = document.createElement('canvas');
                canvas.width = width + 8;
                canvas.height = 112;
                const ctx = canvas.getContext('2d');
                if (!ctx) return null;
                ctx.font = fontSpec;
                ctx.fillStyle = `rgb(${color[0]},${color[1]},${color[2]})`;
                ctx.textBaseline = 'middle';
                ctx.fillText(glyph, 4, canvas.height / 2 + 4);
                return { dataUrl: canvas.toDataURL('image/png'), aspect: canvas.width / canvas.height };
            } catch (error) {
                console.warn('Nao foi possivel renderizar icone de rede social:', error);
                return null;
            }
        };

        let pageCounter = 1;
        const addFooter = () => {
            const footerY = pageHeight - 15;
            doc.setDrawColor(...hexToRgb('#dddddd'));
            doc.setLineWidth(0.2);
            doc.line(margin, footerY, pageWidth - margin, footerY);

            doc.setTextColor(...bodyText);
            doc.setFontSize(8);

            safeText(userInfo.empresa || '', margin, footerY + 7);
            safeText(`Página ${pageCounter}`, pageWidth - margin, footerY + 7, { align: 'right' });
        };

        const addPageHeader = async () => {
            const headerStartY = 12;
            const userPrimaryColor = hexToRgb(userInfo.cores?.primaria || '#333333');

            // Logo and Name
            let logoBottomY = 0;
            if (logoSource) {
                try {
                    const img = new Image();
                    img.src = logoSource;
                    await new Promise(resolve => {
                        img.onload = resolve;
                        img.onerror = resolve;
                    });
                    const logoHeight = 8;
                    const ratio = img.width / img.height;
                    const logoWidth = logoHeight * ratio;
                    doc.addImage(logoSource, 'PNG', margin, headerStartY, logoWidth, logoHeight);
                    doc.setFont("helvetica", 'bold');
                    doc.setFontSize(10);
                    doc.setTextColor(...bodyText);
                    safeText(userInfo.nome, margin + logoWidth + 4, headerStartY + logoHeight / 2 + 2);
                    logoBottomY = headerStartY + logoHeight;
                } catch (e) {
                    logoBottomY = headerStartY + 8;
                }
            } else {
                doc.setFont("helvetica", 'bold');
                doc.setFontSize(10);
                doc.setTextColor(...bodyText);
                safeText(userInfo.nome, margin, headerStartY + 4);
                logoBottomY = headerStartY + 8;
            }

            // Right-aligned contact info
            doc.setFont("helvetica", 'normal');
            doc.setFontSize(8);
            const rightAlignX = pageWidth - margin;
            safeText(`Tel: ${userInfo.telefone || 'N/A'}`, rightAlignX, headerStartY + 1, { align: 'right' });
            safeText(`Email: ${userInfo.email || 'N/A'}`, rightAlignX, headerStartY + 5, { align: 'right' });
            safeText(`Site: ${userInfo.site || 'N/A'}`, rightAlignX, headerStartY + 9, { align: 'right' });

            const lineY = Math.max(logoBottomY, headerStartY + 12) + 2;
            doc.setDrawColor(...userPrimaryColor);
            doc.setLineWidth(0.5);
            doc.line(margin, lineY, pageWidth - margin, lineY);
        };

        let yPos = 0;
        const addNewPage = async () => {
            doc.addPage();
            pageCounter++;
            await addPageHeader();
            yPos = 35; // Start content below the header
            addFooter();
        };

        const addSectionTitle = async (title: string) => {
            if (yPos > pageHeight - 40) await addNewPage();
            const userSecondaryColor = hexToRgb(userInfo.cores?.secundaria || '#937e44');
            doc.setDrawColor(...userSecondaryColor);
            doc.setLineWidth(0.5);
            doc.line(margin, yPos, pageWidth - margin, yPos);
            yPos += 10;
            doc.setTextColor(...userSecondaryColor);
            doc.setFont("helvetica", 'bold');
            doc.setFontSize(14);
            safeText(title, margin, yPos);
            yPos += 15;
            doc.setTextColor(...bodyText);
            doc.setFont("helvetica", 'normal');
            doc.setFontSize(10);
        };

        // --- COVER PAGE ---
        if (includeCover) {
            const primaryColor = hexToRgb(userInfo.cores?.primaria || '#0052FF');
            const secondaryColor = hexToRgb(userInfo.cores?.secundaria || '#2D3748');
            const textDark = [50, 50, 50];

            // Background shapes
            doc.setFillColor(...secondaryColor);
            doc.path([
                { op: 'm', c: [0, 0] },
                { op: 'l', c: [pageWidth, 0] },
                { op: 'l', c: [pageWidth, 60] },
                { op: 'l', c: [0, 100] },
                { op: 'h' }
            ]).fill();

            // Accent color shape overlay
            doc.setFillColor(...primaryColor);
            doc.path([
                { op: 'm', c: [0, 0] },
                { op: 'l', c: [pageWidth - 60, 0] },
                { op: 'l', c: [0, 90] },
                { op: 'h' }
            ]).fill();

            // Logo and company info (top-left, on shapes)
            // Este texto fica sobre a forma da cor primária; escolhe preto/branco conforme o contraste.
            const companyTextColor = getContrastingTextColor(primaryColor);
            await addLogo(margin, margin, 68, 25.5);
            doc.setTextColor(...companyTextColor);
            doc.setFont("helvetica", "bold");
            doc.setFontSize(12);
            safeText(userInfo.empresa, margin, margin + 30);
            doc.setFont("helvetica", "normal");
            doc.setFontSize(9);
            safeText(userInfo.telefone, margin, margin + 35);
            safeText(userInfo.email, margin, margin + 39);


            // Date & Proposal Number (top-right)
            // Este texto fica sobre a forma da cor secundária; escolhe preto/branco conforme o contraste.
            const headerTextColor = getContrastingTextColor(secondaryColor);
            // Dia de emissão no fuso pedido (servidor) ou no do aparelho (app).
            const issuedParts = new Intl.DateTimeFormat('pt-BR', { timeZone: renderOptions.timeZone, day: '2-digit', month: '2-digit', year: 'numeric' })
                .formatToParts(new Date());
            const issuedPart = (type: string) => issuedParts.find(part => part.type === type)?.value ?? '';
            const proposalId = `ORC-${issuedPart('year')}${issuedPart('month')}-${client.id || '00'}`;
            doc.setFontSize(9);
            doc.setTextColor(...headerTextColor);
            doc.setFont("helvetica", 'normal');
            safeText(`Data: ${issuedPart('day')}/${issuedPart('month')}/${issuedPart('year')}`, pageWidth - margin, margin + 5, { align: 'right' });
            safeText(`Orçamento Nº: ${proposalId}`, pageWidth - margin, margin + 10, { align: 'right' });

            // Main Title (bottom right on white area)
            yPos = pageHeight / 2 + 30;
            doc.setFontSize(14);
            doc.setFont("helvetica", 'normal');
            doc.setTextColor(...textDark);
            safeText("PROPOSTA DE ORÇAMENTO", pageWidth - margin, yPos, { align: 'right' });

            yPos += 20;
            doc.setFontSize(48);
            doc.setFont("helvetica", 'bold');
            doc.setTextColor(...primaryColor);
            safeText("ORÇAMENTO", pageWidth - margin, yPos, { align: 'right' });

            // Divider Line
            const lineY = pageHeight - 80;
            doc.setDrawColor(...primaryColor);
            doc.setLineWidth(1);
            doc.line(margin, lineY, pageWidth - margin, lineY);


            // Client and User Info (bottom of page)
            yPos = lineY + 10;
            doc.setFontSize(10);
            doc.setTextColor(...textDark);
            doc.setFont("helvetica", 'bold');
            safeText("Preparado para:", margin, yPos);
            safeText("Preparado por:", pageWidth / 2 + 10, yPos);

            yPos += 7;
            doc.setFont("helvetica", 'normal');
            doc.setFontSize(9);

            // --- SE??O DO CLIENTE REESTRUTURADA ---
            let clientYPos = yPos;
            const clientInfoLineHeight = 4.5;
            const maxClientInfoWidth = (pageWidth / 2) - margin - 10;

            // Nome do cliente (sempre exibido, quebrando linha para nao
            // invadir a coluna "Preparado por:" quando for longo)
            const clientNameLines = doc.splitTextToSize(String(client.nome || ''), maxClientInfoWidth);
            for (const line of clientNameLines) {
                safeText(line, margin, clientYPos);
                clientYPos += clientInfoLineHeight;
            }

            // CPF/CNPJ (se existir)
            if (client.cpfCnpj) {
                doc.setFontSize(8);
                doc.setTextColor(80, 80, 80);
                safeText(`CNPJ/CPF: ${client.cpfCnpj}`, margin, clientYPos);
                clientYPos += clientInfoLineHeight;
            }

            // Linhas extras do cliente, com quebra na coluna e sem passar do fim da folha.
            const clientInfoBottom = pageHeight - 8;
            const addClientDetailText = (text: string) => {
                doc.setFontSize(8);
                doc.setTextColor(80, 80, 80);
                for (const line of doc.splitTextToSize(text, maxClientInfoWidth) as string[]) {
                    if (clientYPos > clientInfoBottom) return;
                    safeText(line, margin, clientYPos);
                    clientYPos += clientInfoLineHeight;
                }
            };

            // Responsável e cargo (se existirem)
            const clientResponsavel = client.responsavel?.trim();
            const clientCargo = client.cargo?.trim();
            if (clientResponsavel) {
                addClientDetailText(`Responsável: ${clientResponsavel}${clientCargo ? ` (${clientCargo})` : ''}`);
            } else if (clientCargo) {
                addClientDetailText(`Cargo: ${clientCargo}`);
            }

            // Telefone (se existir)
            if (client.telefone) {
                doc.setFontSize(8);
                doc.setTextColor(80, 80, 80);
                safeText(`Tel: ${client.telefone}`, margin, clientYPos);
                clientYPos += clientInfoLineHeight;
            }

            // Email (se existir)
            if (client.email) {
                doc.setFontSize(8);
                doc.setTextColor(80, 80, 80);
                safeText(`Email: ${client.email}`, margin, clientYPos);
                clientYPos += clientInfoLineHeight;
            }

            // Endereço (formatado, com quebra de linha se necessário)
            const clientAddress = formatAddressForPdf(client);
            if (clientAddress) {
                doc.setFontSize(8);
                doc.setTextColor(80, 80, 80);
                const clientAddressLines = doc.splitTextToSize(clientAddress, maxClientInfoWidth);
                for (const line of clientAddressLines) {
                    safeText(line, margin, clientYPos);
                    clientYPos += clientInfoLineHeight;
                }
            }

            // Outras informações (Unidade, Processo...), uma por linha como foi digitado
            for (const infoLine of (client.infoAdicional || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean)) {
                addClientDetailText(infoLine);
            }
            // --- FIM DA SE??O DO CLIENTE ---

            // Informações do usuário/empresa (lado direito), com quebra de
            // linha limitada à coluna para nao estourar a margem da pagina.
            const companyX = pageWidth / 2 + 10;
            const maxCompanyInfoWidth = pageWidth - margin - companyX;
            let companyYPos = yPos;

            doc.setFontSize(9);
            doc.setTextColor(...textDark);
            for (const line of doc.splitTextToSize(String(userInfo.nome || ''), maxCompanyInfoWidth)) {
                safeText(line, companyX, companyYPos);
                companyYPos += clientInfoLineHeight;
            }
            for (const line of doc.splitTextToSize(String(userInfo.empresa || ''), maxCompanyInfoWidth)) {
                safeText(line, companyX, companyYPos);
                companyYPos += clientInfoLineHeight;
            }

            // Endereço da empresa
            if (userInfo.endereco) {
                doc.setFontSize(8);
                doc.setTextColor(80, 80, 80);
                for (const line of doc.splitTextToSize(String(userInfo.endereco), maxCompanyInfoWidth)) {
                    safeText(line, companyX, companyYPos);
                    companyYPos += clientInfoLineHeight;
                }
            }

            // --- REDES SOCIAIS - ÍCONES NO RODAPÉ DA CAPA ---
            const socialLinks = userInfo.socialLinks;
            // Glifos do Font Awesome 6 Brands (mesma fonte usada na interface).
            const activeSocialLinks: { type: string; url: string; symbol: string; glyph: string }[] = [];

            if (socialLinks) {
                if (socialLinks.instagram) activeSocialLinks.push({ type: 'instagram', url: socialLinks.instagram, symbol: 'in', glyph: '\uf16d' });
                if (socialLinks.facebook) activeSocialLinks.push({ type: 'facebook', url: socialLinks.facebook, symbol: 'fb', glyph: '\uf09a' });
                if (socialLinks.youtube) activeSocialLinks.push({ type: 'youtube', url: socialLinks.youtube, symbol: 'yt', glyph: '\uf167' });
                if (socialLinks.tiktok) activeSocialLinks.push({ type: 'tiktok', url: socialLinks.tiktok, symbol: 'tk', glyph: '\ue07b' });
                if (socialLinks.googleReviews) activeSocialLinks.push({ type: 'google', url: socialLinks.googleReviews, symbol: 'g', glyph: '\uf1a0' });
            }

            if (activeSocialLinks.length > 0) {
                // Posição: rodapé da capa, alinhado à direita
                const socialY = pageHeight - 10;
                const iconHeight = 4.6; // mm
                const iconGap = 3;

                // Renderiza os icones reais; quem falhar usa a sigla em texto.
                const renderedIcons = await Promise.all(
                    activeSocialLinks.map(social => renderBrandIcon(social.glyph, primaryColor))
                );

                doc.setTextColor(...primaryColor);
                doc.setFontSize(7);
                doc.setFont("helvetica", 'normal');

                let currentX = pageWidth - margin;

                // Desenhar da direita para esquerda
                for (let i = activeSocialLinks.length - 1; i >= 0; i--) {
                    const social = activeSocialLinks[i];
                    const icon = renderedIcons[i];

                    if (icon) {
                        const iconWidth = iconHeight * icon.aspect;
                        currentX -= iconWidth;
                        doc.addImage(icon.dataUrl, 'PNG', currentX, socialY - iconHeight + 1, iconWidth, iconHeight);
                        // Área clicável maior para facilitar o toque no celular
                        doc.link(currentX - 1.5, socialY - iconHeight - 1.5, iconWidth + 3, iconHeight + 5, { url: social.url });
                    } else {
                        const symbolWidth = doc.getTextWidth(social.symbol);
                        currentX -= symbolWidth;
                        doc.text(social.symbol, currentX, socialY);
                        doc.link(currentX - 2, socialY - 5, symbolWidth + 4, 10, { url: social.url });
                    }

                    if (i > 0) currentX -= iconGap;
                }
            }
            // --- FIM REDES SOCIAIS ---

            // Add first content page
            await addNewPage();
        } else {
            // If no cover, start on page 1 with header/footer
            await addPageHeader();
            yPos = 35;
            addFooter();
        }
        // --- END OF COVER PAGE ---


        // --- CONTENT PAGES ---
        await addSectionTitle(isCombined ? "Opções de Proposta" : "Orçamento Detalhado");

        const colors = {
            primary: hexToRgb(userInfo.cores?.primaria || '#0056b3'),
            secondary: hexToRgb(userInfo.cores?.secundaria || '#17a2b8'),
            text: bodyText,
            white: [255, 255, 255]
        };

        let grandTotalCombined = 0;
        let totalM2Combined = 0;
        let totalItemDiscountCombined = 0;
        let totalGeneralDiscountCombined = 0;
        let subtotalCombined = 0;

        for (const optionData of optionsData) {
            const { measurements, generalDiscount: optionGeneralDiscount, totals: optionTotals, proposalOptionName } = optionData;
            const optionPricingMode = optionTotals.pricingMode === 'labor_only' ? 'labor_only' : 'complete';
            const pdfDisplay = buildPdfAdjustmentDisplay({
                measurements,
                films: allFilms,
                pricingMode: optionPricingMode,
                generalAdjustment: optionGeneralDiscount,
                totals: optionTotals
            });
            const displayLineItemsByMeasurement = new Map<Measurement, PdfDisplayLineItem>();
            pdfDisplay.lineItems.forEach(item => {
                displayLineItemsByMeasurement.set(item.measurement, item);
            });

            // 1. Group measurements by film for this option
            const measurementsByFilm: { [key: string]: Measurement[] } = {};
            measurements.forEach(m => {
                if (!measurementsByFilm[m.pelicula]) {
                    measurementsByFilm[m.pelicula] = [];
                }
                measurementsByFilm[m.pelicula].push(m);
            });

            // 2. Render details for this option
            for (const filmName of Object.keys(measurementsByFilm)) {
                const filmMeasurements = measurementsByFilm[filmName];

                if (yPos > pageHeight - 60) await addNewPage();

                doc.setTextColor(...colors.secondary);
                doc.setFont("helvetica", 'bold');
                doc.setFontSize(12);
                safeText(`${proposalOptionName} - ${filmName}`, margin, yPos);
                yPos += 8;

                doc.setFont("helvetica", 'normal');
                doc.setFontSize(8);
                doc.setTextColor(...bodyText);
                safeText(
                    optionPricingMode === 'labor_only' ? 'Modalidade: Somente mão de obra' : 'Modalidade: Serviço completo',
                    margin,
                    yPos
                );
                yPos += 6;

                const filmGroupTotals = optionTotals.groupedTotals?.[filmName];
                const isLinearFilm = optionPricingMode !== 'labor_only'
                    && optionGeneralDiscount?.filmPricingModes?.[filmName] === 'linear';
                // Anti-cópia: oculta dimensões/m² (e a linha de metros lineares) no PDF.
                // Override por orçamento; senão cai no padrão global do UserInfo.
                const hideMeasures = optionGeneralDiscount?.hideMeasurements ?? userInfo.hideMeasurementsInPdf ?? false;
                const showMeasures = !hideMeasures;
                if (isLinearFilm && filmGroupTotals && showMeasures) {
                    safeText(
                        `Cobrança por metro linear: ${formatNumberBR(filmGroupTotals.totalLinearMeters)} m x R$ ${formatNumberBR(filmGroupTotals.unitSalePriceLinearMeter)}/m = R$ ${formatNumberBR(filmGroupTotals.linearSaleSubtotal)}`,
                        margin,
                        yPos
                    );
                    yPos += 6;
                }

                const headRow: string[] = ['Item', 'Ambiente'];
                if (showMeasures) headRow.push('Dimensões');
                headRow.push('Qtd');
                if (showMeasures) headRow.push('M²');
                if (!isLinearFilm) headRow.push('Preço Unit.', 'Desconto', 'Preço Final');
                const head = [headRow];
                const body = filmMeasurements.map((m, i) => {
                    const displayLineItem = displayLineItemsByMeasurement.get(m);
                    const m2 = displayLineItem?.m2 ?? calculatePricingAreaM2(
                        parseFloat(String(m.largura).replace(',', '.')) || 0,
                        parseFloat(String(m.altura).replace(',', '.')) || 0,
                        parseInt(String(m.quantidade), 10) || 0
                    );
                    const basePrice = displayLineItem?.displayBasePrice ?? 0;

                    let itemDiscountAmount = 0;
                    let discountDisplay = '-';

                    if (m.discount) {
                        const discountInput = getMeasurementAdjustmentInputs(m.discount).discount;
                        const discountValue = parseFloat(String(discountInput.value).replace(',', '.')) || 0;
                        const discountType = discountInput.type;

                        if (discountType === 'percentage' && discountValue > 0) {
                            itemDiscountAmount = basePrice * (discountValue / 100);
                            discountDisplay = `${formatNumberBR(discountValue).replace(',', '.')}%`;
                        } else if (discountType === 'fixed' && discountValue > 0) {
                            itemDiscountAmount = discountValue;
                            discountDisplay = `R$ ${formatNumberBR(discountValue)}`;
                        }
                    }
                    const finalItemPrice = displayLineItem?.displayFinalItemPrice ?? Math.max(0, basePrice - itemDiscountAmount);

                    const row: (string | number)[] = [i + 1, m.ambiente];
                    if (showMeasures) row.push(`${m.largura}x${m.altura}`);
                    row.push(m.quantidade);
                    if (showMeasures) row.push(formatNumberBR(m2).replace('R$', '').trim());

                    if (!isLinearFilm) {
                        row.push(
                            `R$ ${formatNumberBR(basePrice)}`,
                            discountDisplay,
                            `R$ ${formatNumberBR(finalItemPrice)}`
                        );
                    }

                    return row;
                });

                // Índices dependem de quais colunas existem (medidas ocultas mudam o layout).
                const qtdIndex = showMeasures ? 3 : 2;
                const columnStyles: { [key: number]: { cellWidth?: number; halign?: 'right' } } = {
                    0: { cellWidth: 10 },
                    [qtdIndex]: { cellWidth: 10 },
                };
                if (!isLinearFilm) {
                    const n = headRow.length;
                    columnStyles[n - 3] = { halign: 'right' };
                    columnStyles[n - 2] = { halign: 'right' };
                    columnStyles[n - 1] = { halign: 'right' };
                }

                autoTable(doc, {
                    head,
                    body,
                    startY: yPos,
                    theme: 'grid',
                    headStyles: { fillColor: colors.primary, textColor: colors.white },
                    styles: { fontSize: 8 },
                    columnStyles,
                    // Alinha tambem o CABECALHO das colunas de preco a direita (combina com os valores).
                    didParseCell: (data) => {
                        if (data.section === 'head' && columnStyles[data.column.index]?.halign === 'right') {
                            data.cell.styles.halign = 'right';
                        }
                    },
                });

                yPos = (doc as any).lastAutoTable.finalY + 10;
            }

            // 2b. Carros do automotivo (preço fechado por carro)
            const optionVehicles = optionGeneralDiscount?.automotiveVehicles || [];
            if (optionVehicles.length > 0) {
                if (yPos > pageHeight - 60) await addNewPage();

                doc.setTextColor(...colors.secondary);
                doc.setFont("helvetica", 'bold');
                doc.setFontSize(12);
                safeText(`${proposalOptionName} - Automotivo`, margin, yPos);
                yPos += 8;

                autoTable(doc, {
                    head: [['Item', 'Carro', 'Película e vidros', 'Preço']],
                    body: optionVehicles.map((vehicle, index) => {
                        const glass = describeVehicleGlass(vehicle);
                        return [
                            index + 1,
                            `${vehicle.modelo || getVehicleCategoryInfo(vehicle.categoria).label}\n${getVehicleCategoryInfo(vehicle.categoria).label}`,
                            [`${vehicle.pelicula} · ${describeVehiclePackage(vehicle)}`, glass, describeVehiclePartPrices(vehicle), describeVehicleNotes(vehicle)].filter(Boolean).join('\n'),
                            `R$ ${formatNumberBR(getVehicleTotal(vehicle))}`,
                        ];
                    }),
                    startY: yPos,
                    theme: 'grid',
                    headStyles: { fillColor: colors.primary, textColor: colors.white },
                    styles: { fontSize: 8 },
                    columnStyles: { 0: { cellWidth: 10 }, 1: { cellWidth: 45 }, 3: { cellWidth: 28, halign: 'right' } },
                    didParseCell: (data) => {
                        if (data.section === 'head' && data.column.index === 3) {
                            data.cell.styles.halign = 'right';
                        }
                    },
                });

                yPos = (doc as any).lastAutoTable.finalY + 10;
            }

            // 3. Render Totals for this specific option
            if (yPos > pageHeight - 88) await addNewPage();

            doc.setFont("helvetica", 'bold');
            doc.setFontSize(11);
            doc.setTextColor(...colors.primary);
            safeText(`Total da Opção: ${proposalOptionName}`, margin, yPos);

            doc.setFont("helvetica", 'normal');
            doc.setFontSize(10);
            doc.setTextColor(...bodyText);

            const summaryYStart = yPos + 7;
            const summaryXAlign = pageWidth - margin;
            const finalDiscountAmount = optionTotals.generalFinalDiscountAmount ?? (
                optionGeneralDiscount?.operation === 'discount' ? optionTotals.generalDiscountAmount : 0
            );
            const shouldShowGeneralAdjustment = finalDiscountAmount > 0;
            let summaryLineY = summaryYStart;

            safeText(`Subtotal:`, margin, summaryLineY);
            safeText(`R$ ${formatNumberBR(pdfDisplay.summarySubtotal)}`, summaryXAlign, summaryLineY, { align: 'right' });

            summaryLineY += 7;
            safeText(`Descontos nos Itens:`, margin, summaryLineY);
            safeText(`- R$ ${formatNumberBR(pdfDisplay.summaryItemDiscount)}`, summaryXAlign, summaryLineY, { align: 'right' });

            if (shouldShowGeneralAdjustment) {
                summaryLineY += 7;
                const isGeneralIncrease = false;
                safeText(`${isGeneralIncrease ? 'Acréscimo Geral' : 'Desconto Geral'}:`, margin, summaryLineY);
                safeText(`${isGeneralIncrease ? '+' : '-'} R$ ${formatNumberBR(optionTotals.generalDiscountAmount)}`, summaryXAlign, summaryLineY, { align: 'right' });
            }

            doc.setDrawColor(...colors.primary);
            doc.setLineWidth(0.2);
            const dividerY = summaryLineY + 4;
            doc.line(margin, dividerY, pageWidth - margin, dividerY);

            doc.setFont("helvetica", 'bold');
            doc.setFontSize(12);
            doc.setTextColor(...colors.primary);
            const finalTotalY = dividerY + 8;
            safeText(`Valor Final da Opção:`, margin, finalTotalY);
            safeText(`R$ ${formatNumberBR(pdfDisplay.summaryFinalTotal)}`, summaryXAlign, finalTotalY, { align: 'right' });

            yPos = finalTotalY + 10;
            doc.setTextColor(...bodyText);

            const optionPaymentConfig = optionData.paymentConfig || {
                paymentMethods: userInfo.payment_methods || [],
                prazoPagamento: userInfo.prazoPagamento || ''
            };
            const primaryPaymentSummary = buildPrimaryPaymentSummary(optionTotals.finalTotal, optionPaymentConfig);
            const commercialSummaryLines = [
                primaryPaymentSummary ? `Pagamento: ${primaryPaymentSummary}` : null,
                `Validade: ${resolveProposalValidityDays(optionData.generalDiscount?.validityDays, userInfo.proposalValidityDays)} dias a partir da emissão`
            ].filter((line): line is string => Boolean(line));
            const wrappedCommercialLines = commercialSummaryLines.flatMap(line =>
                doc.splitTextToSize(line, pageWidth - (margin * 2) - 8)
            );
            const commercialCardHeight = 10 + (wrappedCommercialLines.length * 5.5);

            doc.setFillColor(246, 249, 252);
            doc.setDrawColor(...colors.primary);
            doc.setLineWidth(0.25);
            doc.roundedRect(margin, yPos, pageWidth - (margin * 2), commercialCardHeight, 2, 2, 'FD');
            doc.setFont('helvetica', 'bold');
            doc.setFontSize(7);
            doc.setTextColor(...colors.primary);
            safeText('RESUMO COMERCIAL', margin + 4, yPos + 5);

            doc.setFont('helvetica', 'normal');
            doc.setFontSize(9);
            doc.setTextColor(...bodyText);
            let commercialLineY = yPos + 10;
            wrappedCommercialLines.forEach(line => {
                safeText(line, margin + 4, commercialLineY);
                commercialLineY += 5.5;
            });
            yPos += commercialCardHeight + 8;

            // 4. Acumular totais combinados (Ainda precisamos disso para o cálculo de pagamento, mas não para o display)
            grandTotalCombined += optionTotals.finalTotal;
            totalM2Combined += optionTotals.totalM2;
            totalItemDiscountCombined += optionTotals.totalItemDiscount;
            totalGeneralDiscountCombined += finalDiscountAmount;
            subtotalCombined += optionTotals.subtotal;

            if (isCombined && optionsData.indexOf(optionData) < optionsData.length - 1) {
                // Adicionar uma quebra de página entre opções se for combinado
                await addNewPage();
                doc.setFont("helvetica", 'bold');
                doc.setFontSize(14);
                doc.setTextColor(...colors.secondary);
                safeText("Continuação das Opções de Proposta", margin, yPos);
                yPos += 15;
            }
        }

        // --- Total Geral Combinado (MODIFICADO) ---
        if (isCombined) {
            // Substituindo o bloco de soma por uma nota de esclarecimento
            if (yPos > pageHeight - 60) await addNewPage();

            doc.setFont("helvetica", 'bold');
            doc.setFontSize(12);
            doc.setTextColor(...colors.primary);
            safeText("Opções de Proposta para Avaliação", margin, yPos);
            yPos += 6;

            doc.setFont("helvetica", 'normal');
            doc.setFontSize(10);
            doc.setTextColor(...bodyText);
            safeText("Os valores acima representam opções separadas para sua escolha, e não um total somado.", margin, yPos);
            yPos += 15;
        }

        // --- Garantias e Especificações (Baseado em todas as opções) ---

        // Películas dos carros também entram nas especificações (quando existem no catálogo).
        const optionsWithVehicleFilms = optionsData.map(opt => ({
            ...opt,
            measurements: [
                ...opt.measurements,
                ...(opt.generalDiscount?.automotiveVehicles || []).map(vehicle => ({ pelicula: vehicle.pelicula })),
            ],
        }));
        const allFilmsUsed = optionsWithVehicleFilms.flatMap(opt => opt.measurements.map(m => m.pelicula));
        const hasCompletePricingOption = optionsData.some(opt => opt.totals.pricingMode !== 'labor_only');
        const uniqueFilmNames = Array.from(new Set(allFilmsUsed));

        // Medidas usam a garantia do catálogo; carros, a das linhas automotivas (Configurações).
        // Sem nenhuma garantia preenchida, a seção não sai (antes saía só o título).
        const catalogWarrantyEntries = buildPdfWarrantyEntries(optionsData, allFilms);
        const warrantyEntries = [
            ...catalogWarrantyEntries,
            ...buildAutomotiveWarrantyEntries(
                optionsData.flatMap(opt => (opt.generalDiscount?.automotiveVehicles || []).map(vehicle => vehicle.pelicula)),
                userInfo.automotivo,
            ).filter(entry => !catalogWarrantyEntries.some(catalogEntry => catalogEntry.title === entry.title)),
        ];

        if (warrantyEntries.length > 0) await addSectionTitle("Garantias");
        for (const entry of warrantyEntries) {
            if (yPos > pageHeight - 30) await addNewPage();
            doc.setFont("helvetica", 'bold');
            safeText(entry.title, margin, yPos);
            yPos += 6;
            doc.setFont("helvetica", 'normal');
            entry.lines.forEach((line, index) => {
                safeText(line, margin, yPos);
                yPos += index === entry.lines.length - 1 ? 8 : 6;
            });
        }

        const filmsWithTechData = hasCompletePricingOption
            ? uniqueFilmNames
                .map(filmName => findFilmByName(allFilms, filmName))
                // Nome antigo e nome atual da mesma película não repetem a ficha.
                .filter((film, index, all): film is Film => !!film && all.indexOf(film) === index && (
                    (typeof film.uv === 'number' && film.uv > 0) ||
                    (typeof film.ir === 'number' && film.ir > 0) ||
                    (typeof film.vtl === 'number' && film.vtl > 0) ||
                    (typeof film.tser === 'number' && film.tser > 0) ||
                    (typeof film.espessura === 'number' && film.espessura > 0) ||
                    getVisibleCustomFields(film).length > 0
                ))
            : [];

        if (filmsWithTechData.length > 0) {
            await addSectionTitle("Especificações Técnicas");

            for (const film of filmsWithTechData) {
                const techData: { label: string; value: string | number | undefined; unit: string }[] = [
                    { label: 'Proteção UV', value: film.uv, unit: '%' },
                    { label: 'Rejeição de Infravermelho (IR)', value: film.ir, unit: '%' },
                    { label: 'Transmissão de Luz Visível (VTL)', value: film.vtl, unit: '%' },
                    { label: 'Rejeição Total de Energia Solar (TSER)', value: film.tser, unit: '%' },
                    { label: 'Espessura', value: film.espessura, unit: 'mc' },
                ].filter(item => typeof item.value === 'number' && item.value > 0);

                if (film.customFields) {
                    Object.entries(film.customFields)
                        .filter(([key]) => !key.startsWith('__'))
                        .forEach(([key, value]) => {
                            techData.push({ label: key, value: value, unit: '' });
                        });
                }

                if (techData.length > 0) {
                    if (yPos > pageHeight - 30 - (techData.length * 5)) await addNewPage();

                    doc.setFont("helvetica", 'bold');
                    doc.setFontSize(11);
                    doc.setTextColor(...colors.secondary);
                    safeText(film.nome, margin, yPos);
                    yPos += 6;

                    doc.setFont("helvetica", 'normal');
                    doc.setFontSize(9);
                    doc.setTextColor(...bodyText);

                    techData.forEach(item => {
                        safeText(`  • ${item.label}: ${item.value}${item.unit}`, margin, yPos);
                        yPos += 5;
                    });
                    yPos += 5;
                }
            }
        }

        // --- Payment and Conditions Section ---
        const LINE_HEIGHT = 7;
        const SECTION_TITLE_HEIGHT = 25;
        const SPACING_AFTER_PAYMENTS = 7;
        const SIGNATURE_HEIGHT = 35;
        const PAGE_BOTTOM_MARGIN = 25;
        const basePaymentConfig: ProposalPaymentConfig = {
            paymentMethods: userInfo.payment_methods || [],
            prazoPagamento: userInfo.prazoPagamento || ''
        };

        // Função para gerar linhas de pagamento para um valor
        const generatePaymentForTotal = (total: number, paymentMethods: ProposalPaymentConfig['paymentMethods']): string[] => {
            const lines: string[] = [];
            paymentMethods?.filter(m => m.ativo).forEach(method => {
                switch (method.tipo) {
                    case 'pix':
                        lines.push(`  • Pix: R$ ${formatNumberBR(total * (1 - (Number(method.porcentagem) || 0) / 100))}${method.porcentagem ? ` (${method.porcentagem}% de desconto)` : ''}`);
                        break;
                    case 'boleto':
                        lines.push(`  • Boleto Bancário: R$ ${formatNumberBR(total)}`);
                        break;
                    case 'parcelado_sem_juros':
                        lines.push(...buildPdfInstallmentLines(total, method, '  ', paymentMethods));
                        break;
                    case 'parcelado_com_juros':
                        lines.push(...buildPdfInstallmentLines(total, method, '  ', paymentMethods));
                        break;
                    case 'adiantamento':
                        const va = calculateAdvancePayment(total, method.porcentagem);
                        lines.push(`  • Adiantamento (${method.porcentagem}%): R$ ${formatNumberBR(va)}`);
                        break;
                }
            });
            return lines;
        };

        const paymentLines: string[] = [];

        if (isCombined && optionsData.length > 1) {
            // PDF Combinado: mostrar formas de pagamento para cada opção
            optionsData.forEach((opt, idx) => {
                const optionPaymentConfig = opt.paymentConfig || basePaymentConfig;
                if (idx > 0) paymentLines.push('');
                paymentLines.push(`Opção: ${opt.proposalOptionName}`);
                paymentLines.push(`Valor Total: R$ ${formatNumberBR(opt.totals.finalTotal)}`);
                paymentLines.push(...generatePaymentForTotal(opt.totals.finalTotal, optionPaymentConfig.paymentMethods));
            });
            // Chave Pix uma vez no final
            const combinedPaymentConfig = optionsData[0]?.paymentConfig || basePaymentConfig;
            const pix = combinedPaymentConfig.paymentMethods?.find(m => m.ativo && m.tipo === 'pix');
            if (pix) {
                paymentLines.push('');
                if (pix.chave_pix) {
                    let tipo = '';
                    if (pix.tipo_chave_pix === 'cpf') tipo = 'CPF';
                    else if (pix.tipo_chave_pix === 'cnpj') tipo = 'CNPJ';
                    else if (pix.tipo_chave_pix === 'telefone') tipo = 'Telefone';
                    else if (pix.tipo_chave_pix === 'email') tipo = 'Email';
                    else if (pix.tipo_chave_pix === 'aleatoria') tipo = 'Chave Aleatória';
                    paymentLines.push(`Chave Pix: ${pix.chave_pix}${tipo ? ` (${tipo})` : ''}`);
                }
                if (pix.nome_responsavel_pix) paymentLines.push(`Nome: ${pix.nome_responsavel_pix}`);
            }
            const obs = combinedPaymentConfig.paymentMethods?.find(m => m.ativo && m.tipo === 'observacao');
            if (obs?.texto) paymentLines.push(`• Observação: ${obs.texto}`);
        } else {
            // PDF único
            const finalTotalForPayment = optionsData[0].totals.finalTotal;
            const singlePaymentConfig = optionsData[0].paymentConfig || basePaymentConfig;
            singlePaymentConfig.paymentMethods?.filter(m => m.ativo).forEach(method => {
                switch (method.tipo) {
                    case 'pix':
                        paymentLines.push(`• Pix: R$ ${formatNumberBR(finalTotalForPayment * (1 - (Number(method.porcentagem) || 0) / 100))}${method.porcentagem ? ` (${method.porcentagem}% de desconto)` : ''}`);
                        if (method.chave_pix) {
                            let tipoChaveDisplay = '';
                            switch (method.tipo_chave_pix) {
                                case 'cpf': tipoChaveDisplay = 'CPF'; break;
                                case 'cnpj': tipoChaveDisplay = 'CNPJ'; break;
                                case 'telefone': tipoChaveDisplay = 'Telefone'; break;
                                case 'email': tipoChaveDisplay = 'Email'; break;
                                case 'aleatoria': tipoChaveDisplay = 'Chave Aleatória'; break;
                                default: break;
                            }
                            paymentLines.push(`  Chave: ${method.chave_pix}${tipoChaveDisplay ? ` (${tipoChaveDisplay})` : ''}`);
                        }
                        if (method.nome_responsavel_pix) paymentLines.push(`  Nome: ${method.nome_responsavel_pix}`);
                        break;
                    case 'boleto':
                        paymentLines.push(`• Boleto Bancário: R$ ${formatNumberBR(finalTotalForPayment)}`);
                        break;
                    case 'parcelado_sem_juros':
                        paymentLines.push(...buildPdfInstallmentLines(finalTotalForPayment, method, '', singlePaymentConfig.paymentMethods));
                        break;
                    case 'parcelado_com_juros':
                        paymentLines.push(...buildPdfInstallmentLines(finalTotalForPayment, method, '', singlePaymentConfig.paymentMethods));
                        break;
                    case 'adiantamento':
                        const valorAdiantamento = calculateAdvancePayment(finalTotalForPayment, method.porcentagem);
                        paymentLines.push(`• Adiantamento (${method.porcentagem}%): R$ ${formatNumberBR(valorAdiantamento)}`);
                        break;
                    case 'observacao':
                        if (method.texto) paymentLines.push(`• Observação: ${method.texto}`);
                        break;
                }
            });
        }

        // Com várias opções no mesmo PDF, vale a menor validade entre elas.
        const validityDays = Math.min(...optionsData.map(option => resolveProposalValidityDays(option.generalDiscount?.validityDays, userInfo.proposalValidityDays)));
        const conditions: string[] = [];
        const resolvedPrazoPagamento = (optionsData[0]?.paymentConfig || basePaymentConfig).prazoPagamento;
        if (resolvedPrazoPagamento) {
            conditions.push(`Prazo de Pagamento: ${resolvedPrazoPagamento}`);
        }
        conditions.push(
            "Prazo de Instalação: A ser definido em comum acordo.",
            `Validade da Proposta: ${validityDays} dias a partir da data de emissão.`,
            "Observações: Quaisquer alterações no projeto podem resultar em ajustes no orçamento."
        );

        // Textos longos (ex.: prazo de pagamento) quebram dentro da margem em vez de sair da folha.
        const WRAPPED_LINE_HEIGHT = 4.5;
        const wrapLines = (lines: string[], fontSize: number): string[][] => {
            doc.setFontSize(fontSize);
            return lines.map(line => doc.splitTextToSize(line, pageWidth - margin * 2) as string[]);
        };
        const wrappedHeight = (blocks: string[][]) =>
            blocks.reduce((height, block) => height + LINE_HEIGHT + (block.length - 1) * WRAPPED_LINE_HEIGHT, 0);
        const drawWrapped = (blocks: string[][]) => {
            for (const block of blocks) {
                block.forEach((part, index) => {
                    safeText(part, margin, yPos);
                    yPos += index === block.length - 1 ? LINE_HEIGHT : WRAPPED_LINE_HEIGHT;
                });
            }
        };
        const wrappedPaymentLines = wrapLines(paymentLines, 10);
        const wrappedConditions = wrapLines(conditions, 9);

        const estimatedHeight = SECTION_TITLE_HEIGHT + wrappedHeight(wrappedPaymentLines) + SPACING_AFTER_PAYMENTS + wrappedHeight(wrappedConditions) + SIGNATURE_HEIGHT;

        if (yPos + estimatedHeight > pageHeight - PAGE_BOTTOM_MARGIN) {
            await addNewPage();
        }

        await addSectionTitle("Condições de Pagamento e Informações");

        drawWrapped(wrappedPaymentLines);

        yPos += SPACING_AFTER_PAYMENTS;

        doc.setFontSize(9);
        doc.setTextColor(100, 100, 100);
        drawWrapped(wrappedConditions);

        // --- Termo de Responsabilidade (integridade dos vidros) ---
        // Texto editável nas Configurações (undefined = usa o padrão do app). A inclusão
        // pode ser sobrescrita por orçamento (generalDiscount) ou pelo padrão global do UserInfo.
        const termoText = userInfo.termoResponsabilidade === undefined
            ? DEFAULT_TERMO_RESPONSABILIDADE
            : userInfo.termoResponsabilidade.trim();
        const termoOverride = optionsData
            .find(opt => opt.generalDiscount?.incluirTermoResponsabilidade !== undefined)
            ?.generalDiscount?.incluirTermoResponsabilidade;
        const incluirTermo = termoOverride ?? userInfo.incluirTermoResponsabilidadePadrao ?? true;

        if (incluirTermo && termoText) {
            const TERMO_LINE_HEIGHT = 4.2;
            doc.setFontSize(8);
            const termoLines: string[] = [];
            for (const paragraph of termoText.split(/\n+/).map(p => p.trim()).filter(Boolean)) {
                termoLines.push(...(doc.splitTextToSize(paragraph, pageWidth - margin * 2) as string[]), '');
            }

            if (yPos + SECTION_TITLE_HEIGHT + termoLines.length * TERMO_LINE_HEIGHT > pageHeight - PAGE_BOTTOM_MARGIN) {
                await addNewPage();
            }

            await addSectionTitle("Termo de Responsabilidade");
            doc.setFont("helvetica", 'normal');
            doc.setFontSize(8);
            doc.setTextColor(100, 100, 100);
            for (const line of termoLines) {
                if (yPos > pageHeight - PAGE_BOTTOM_MARGIN) await addNewPage();
                if (line) safeText(line, margin, yPos);
                yPos += TERMO_LINE_HEIGHT;
            }
        }

        // --- Signature Section ---
        if (userInfo.assinatura) {
            const signatureImageHeight = 15;
            const PAGE_BOTTOM_MARGIN_WITH_FOOTER = 25;

            if (yPos + SIGNATURE_HEIGHT > pageHeight - PAGE_BOTTOM_MARGIN_WITH_FOOTER) {
                await addNewPage();
                yPos = pageHeight - 80;
            } else {
                yPos = Math.max(yPos + 20, pageHeight - 100);
            }

            try {
                const img = new Image();
                img.src = userInfo.assinatura;
                await new Promise(resolve => {
                    img.onload = resolve;
                    img.onerror = resolve;
                });

                const ratio = img.width / img.height;
                const signatureImageWidth = signatureImageHeight * ratio;
                const signatureX = (pageWidth / 2) - (signatureImageWidth / 2);

                doc.addImage(userInfo.assinatura, 'PNG', signatureX, yPos, signatureImageWidth, signatureImageHeight);

                const lineY = yPos + signatureImageHeight + 2;
                const lineXStart = (pageWidth / 2) - 40;
                doc.setDrawColor(...bodyText);
                doc.setLineWidth(0.2);
                doc.line(lineXStart, lineY, lineXStart + 80, lineY);

                const nameY = lineY + 5;
                doc.setFont("helvetica", 'normal');
                doc.setFontSize(10);
                doc.setTextColor(...bodyText);
                safeText(userInfo.nome, pageWidth / 2, nameY, { align: 'center' });

                const cpfCnpjY = nameY + 5;
                doc.setFontSize(8);
                doc.setTextColor(100, 100, 100);
                safeText(userInfo.cpfCnpj, pageWidth / 2, cpfCnpjY, { align: 'center' });

            } catch (error) {
                console.error("Erro ao adicionar assinatura:", error);
            }
        }
    } catch (error) {
        console.error("Erro ao renderizar PDF:", error);
        alert("Ocorreu um erro ao gerar o PDF. Verifique o console para mais detalhes.");
        throw error;
    }
};
