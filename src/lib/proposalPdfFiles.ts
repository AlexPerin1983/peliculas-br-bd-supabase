// Peças do PDF da proposta que não dependem do navegador: usadas pelo app
// (usePdfActions / useProposalPaymentOverrides) e pelo PDF gerado no servidor
// (função proposal-pdf), para os dois saírem iguais.
import type { ProposalPaymentConfig, UserInfo } from '../../types';

export const clonePaymentMethods = (methods: ProposalPaymentConfig['paymentMethods'] = []) =>
    methods.map(method => ({
        ...method,
        operator_fee_rates: method.operator_fee_rates ? { ...method.operator_fee_rates } : undefined,
        selectedInstallments: method.selectedInstallments ? [...method.selectedInstallments] : undefined,
    }));

// Condições de pagamento padrão da empresa (sem ajuste feito para a opção).
export const getDefaultProposalPaymentConfig = (userInfo: UserInfo | null): ProposalPaymentConfig => ({
    paymentMethods: clonePaymentMethods(userInfo?.payment_methods),
    prazoPagamento: userInfo?.prazoPagamento || ''
});

export const sanitizeForFilename = (name: string): string => {
    if (!name) return name;

    const corruptedPatterns = [
        { pattern: /Op[?�]{1,4}o/gi, replacement: 'Opcao' },
        { pattern: /Op\?+o/gi, replacement: 'Opcao' },
        { pattern: /Op[\x00-\x1F]+o/gi, replacement: 'Opcao' },
        { pattern: /ção/gi, replacement: 'cao' },
        { pattern: /ã/gi, replacement: 'a' },
        { pattern: /[?�]+/g, replacement: '' }
    ];

    let sanitized = name;
    for (const { pattern, replacement } of corruptedPatterns) {
        sanitized = sanitized.replace(pattern, replacement);
    }

    return sanitized.replace(/[<>:"/\\|?*]/g, '');
};

// Nome do arquivo como o app grava (data do dia no formato brasileiro).
export const proposalPdfFilename = (clientName: string, optionName: string, issueDate: Date) =>
    `orcamento_${sanitizeForFilename(clientName).replace(/\s+/g, '_').toLowerCase()}_${sanitizeForFilename(optionName).replace(/\s+/g, '_').toLowerCase()}_${issueDate.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' }).replace(/\//g, '-')}.pdf`;
