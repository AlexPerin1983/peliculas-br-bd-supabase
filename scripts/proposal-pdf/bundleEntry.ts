// Entrada do pacote que a função proposal-pdf usa no servidor (Deno). Junta o
// gerador de PDF do app e o cálculo de totais num arquivo só:
//   node scripts/proposal-pdf/build.mjs  →  supabase/functions/proposal-pdf/pdfBundle.js
// Mude o código do app, rode de novo e publique a função junto com o app.
import { installServerImageShim } from '../../src/lib/serverImageShim';

installServerImageShim();

export { buildServerProposalPdfs, pickProposalOptions } from '../../src/lib/serverProposalPdf';

// A função inteira fica em dois arquivos (index.ts + pdfBundle.js), para dar
// para publicar também pelo painel do Supabase.
export { handleProposalPdf } from '../../supabase/functions/proposal-pdf/proposalPdfHandler';
