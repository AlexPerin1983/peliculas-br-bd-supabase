import { useMemo } from 'react';
import { Totals } from '../../types';
import { computeProposalTotals, type ProposalTotalsInput } from '../lib/proposalTotals';

export function useProposalTotals({
    measurements,
    films,
    generalDiscount
}: ProposalTotalsInput) {
    return useMemo<Totals>(() => computeProposalTotals({ measurements, films, generalDiscount }), [measurements, films, generalDiscount]);
}
