// Linha do banco → objeto do app (cliente, empresa, película). Um lugar só para
// o app (services/supabaseDb) e o PDF gerado no servidor lerem os dados iguais.
import type { Client, Film, UserInfo } from '../../types';
import { mockUserInfo } from '../../services/mockData';

export const mapRowToClient = (row: any): Client => ({
    id: row.id,
    nome: row.nome || '',
    telefone: row.telefone || '',
    email: row.email || '',
    cpfCnpj: row.cpf_cnpj || '',
    cep: row.cep || '',
    logradouro: row.logradouro || '',
    numero: row.numero || '',
    complemento: row.complemento || '',
    bairro: row.bairro || '',
    cidade: row.cidade || '',
    uf: row.uf || '',
    responsavel: row.responsavel || '',
    cargo: row.cargo || '',
    infoAdicional: row.info_adicional || '',
    lastUpdated: row.last_updated,
    pinned: row.pinned || false,
    pinnedAt: row.pinned_at ? new Date(row.pinned_at).getTime() : undefined
});

// Dados da empresa (user_info do dono). Campos vazios caem no padrão do app.
export const mapRowToUserInfo = (data: any): UserInfo => {
    const userInfo: UserInfo = {
        id: 'info',
        nome: data.nome ?? '',
        empresa: data.empresa ?? '',
        telefone: data.telefone ?? '',
        email: data.email ?? '',
        endereco: data.endereco ?? '',
        cpfCnpj: data.cpf_cnpj ?? '',
        site: data.site ?? '',
        logo: data.logo,
        assinatura: data.assinatura,
        cores: data.cores || mockUserInfo.cores,
        payment_methods: data.payment_methods || mockUserInfo.payment_methods,
        proposalValidityDays: data.proposal_validity_days,
        prazoPagamento: data.prazo_pagamento,
        hideMeasurementsInPdf: data.hide_measurements_in_pdf ?? false,
        termoResponsabilidade: data.termo_responsabilidade ?? undefined,
        incluirTermoResponsabilidadePadrao: data.incluir_termo_responsabilidade_padrao ?? true,
        workingHours: data.working_hours,
        employees: data.employees,
        aiConfig: data.ai_config || mockUserInfo.aiConfig,
        lastSelectedClientId: data.last_selected_client_id,
        socialLinks: data.social_links,
        automotivo: data.automotivo ?? undefined,
        isFallback: false
    };

    return { ...mockUserInfo, ...userInfo, isFallback: false };
};

export const mapRowToFilm = (row: any): Film => ({
    nome: row.nome,
    preco: row.preco,
    precoMetroLinear: row.preco_metro_linear,
    precoVendaMetroLinear: row.preco_venda_metro_linear,
    maoDeObra: row.mao_de_obra,
    garantiaFabricante: row.garantia_fabricante,
    garantiaMaoDeObra: row.garantia_mao_de_obra,
    garantiaMaoDeObraUnidade: row.garantia_mao_de_obra_unidade || undefined,
    uv: row.uv,
    ir: row.ir,
    vtl: row.vtl,
    espessura: row.espessura,
    tser: row.tser,
    imagens: row.imagens,
    pinned: row.pinned,
    pinnedAt: row.pinned_at ? new Date(row.pinned_at).getTime() : undefined,
    customFields: row.custom_fields
});
