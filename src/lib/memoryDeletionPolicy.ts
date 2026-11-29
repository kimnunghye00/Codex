import type { MemoryDeletion } from '../types';
export type MemoryAction = 'delete' | 'approve' | 'cancel' | 'restore';
export function planMemoryAction(ownerUid: string, members: string[], actor: string, prior: Pick<MemoryDeletion,'status'|'requestedBy'> | undefined, action: MemoryAction) {
  if (members.length !== 2 || members[0] === members[1] || !members.includes(actor)) throw Error('memory-membership-required');
  const known = members.includes(ownerUid);
  const status = prior?.status ?? 'active';
  if (action === 'delete' && status === 'active') return {status: known && ownerUid === actor ? 'trashed' as const : 'pending' as const, requestedBy:actor};
  if (action === 'approve' && status === 'pending' && prior && prior.requestedBy !== actor && members.includes(prior.requestedBy) && (!known || ownerUid === actor)) return {status:'trashed' as const,requestedBy:prior.requestedBy};
  if (action === 'cancel' && status === 'pending' || action === 'restore' && status === 'trashed') return {status:'active' as const,requestedBy:''};
  throw Error('memory-action-not-allowed');
}
