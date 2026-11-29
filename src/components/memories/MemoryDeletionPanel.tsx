import { useEffect, useState } from 'react';
import { changeMemoryDeletion, subscribeCoupleMemories } from '../../lib/coupleMemories';
import type { Memory } from '../../types';
import type { MemoryAction } from '../../lib/memoryDeletionPolicy';

export function MemoryDeletionPanel({coupleId,uid,focusId}:{coupleId:string;uid:string;focusId?:number}) {
  const [items,setItems] = useState<Memory[]>([]);
  const [open,setOpen] = useState<boolean | undefined>();
  const [busy,setBusy] = useState(false);
  const [feedback,setFeedback] = useState('');
  useEffect(()=>subscribeCoupleMemories(coupleId,uid,(_active,all,confirmed)=>{
    if (confirmed) setItems(all.filter(item=>item.deletion?.status === 'pending' || item.deletion?.status === 'trashed'));
    else setItems([]);
  },()=>{setItems([]);setFeedback('삭제 관리 정보를 확인하지 못했어요.');}),[coupleId,uid]);
  const pending=items.filter(item=>item.deletion?.status==='pending');
  const trash=items.filter(item=>item.deletion?.status==='trashed');
  const shown=open ?? items.some(item=>item.id===focusId);
  const run=async(item:Memory,action:MemoryAction)=>{
    if (busy) return;
    setBusy(true);setFeedback('');
    try { await changeMemoryDeletion(coupleId,uid,item.id,action,item.deletion?.eventId ?? '');setFeedback('처리했어요.'); }
    catch {setFeedback('처리하지 못했어요. 최신 상태와 연결을 확인해 주세요.');}
    finally {setBusy(false);}
  };
  return <section className="hub-stack" aria-label="추억 삭제 관리">
    <button type="button" className="secondary" aria-expanded={shown} onClick={()=>setOpen(!shown)}>삭제 요청 {pending.length} · 휴지통 {trash.length}</button>
    {shown && <div className="hub-stack">
      <p className="hub-note">휴지통은 최소 30일 복구할 수 있어요. 영구 삭제는 아직 제공하지 않아요.</p>
      {pending.map(item=><article key={item.id} className="hub-list-row"><div><b>{item.title}</b><small>{item.deletion?.requestedBy===uid?'내 요청 · 상대방 승인 대기':'상대방의 삭제 요청'}</small></div><div className="route-action-cluster">
        {item.deletion?.requestedBy!==uid && <button type="button" className="route-action-btn" disabled={busy} onClick={()=>void run(item,'approve')}>승인</button>}
        <button type="button" className="route-action-btn" disabled={busy} onClick={()=>void run(item,'cancel')}>{item.deletion?.requestedBy===uid?'요청 취소':'거절'}</button>
      </div></article>)}
      {trash.map(item=><article key={item.id} className="hub-list-row"><div><b>{item.title}</b><small>휴지통 · {item.deletion?.changedAt?.slice(0,10) || '날짜 확인 중'}</small></div><button type="button" className="route-action-btn" disabled={busy} onClick={()=>void run(item,'restore')}>복구</button></article>)}
      {!items.length && <p className="hub-note">삭제 요청과 휴지통이 비어 있어요.</p>}
    </div>}
    {feedback && <p role="status" className="hub-note">{feedback}</p>}
  </section>;
}
