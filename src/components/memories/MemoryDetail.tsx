import { ArrowLeft, ChevronLeft, ChevronRight, Clock3, Heart, MapPin, MoreHorizontal, Navigation, X } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type { Memory } from '../../types';
import { auth } from '../../lib/firebase';
import { loadMemories } from '../../utils/storage';
import { loadLocationVisits } from '../../utils/location';
import { MemoryImage } from './MemoryMedia';
import { isMemoryVideo } from './memoryMediaType';

function normalizePlace(value?: string) {
  return (value ?? '').trim().toLocaleLowerCase('ko-KR').replace(/[\s.,()\-_/·]+/g, '');
}

function samePlace(a?: string, b?: string) {
  const left = normalizePlace(a);
  const right = normalizePlace(b);
  if (!left || !right) return false;
  return left === right || (Math.min(left.length, right.length) >= 2 && (left.includes(right) || right.includes(left)));
}

function shortDate(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value.slice(0, 10).replaceAll('-', '.');
  return `${date.getFullYear()}.${String(date.getMonth() + 1).padStart(2, '0')}.${String(date.getDate()).padStart(2, '0')}`;
}

export function MemoryDetail({ memory, imageIndex, onImageIndexChange, onBack, onFavorite, onEdit, onDelete, deleteLabel = '삭제', deleteDescription = '삭제한 추억은 다시 되돌릴 수 없어요.', canEdit = true, onOpenPlaceTimeline, onOpenFootprints, onOpenLocation }: {
  memory: Memory;
  imageIndex?: number;
  onImageIndexChange?: (index: number) => void;
  onBack: () => void;
  onFavorite: () => void;
  onEdit: () => void;
  onDelete: () => void;
  deleteLabel?: string;
  deleteDescription?: string;
  canEdit?: boolean;
  onOpenPlaceTimeline?: (place: string) => void;
  onOpenFootprints?: () => void;
  onOpenLocation?: (place: string) => void;
}) {
  const [localImage, setLocalImage] = useState(0);
  const image = Math.min(imageIndex ?? localImage, Math.max(0, memory.images.length - 1));
  const setImage = onImageIndexChange ?? setLocalImage;
  const [menu, setMenu] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [relatedPreview, setRelatedPreview] = useState<Memory>();
  const date = new Date(`${memory.date}T00:00:00`);
  const current = memory.images[image];
  const uid = auth.currentUser?.uid ?? '';

  const relatedMemories = useMemo(() => {
    if (!memory.location) return [];
    return loadMemories([])
      .filter((item) => item.id !== memory.id && samePlace(item.location, memory.location))
      .sort((a, b) => b.date.localeCompare(a.date))
      .slice(0, 6);
  }, [memory.id, memory.location]);

  const relatedVisits = useMemo(() => {
    if (!uid || !memory.location) return [];
    return loadLocationVisits(uid)
      .filter((visit) => samePlace(visit.placeName, memory.location))
      .sort((a, b) => b.arrivedAt.localeCompare(a.arrivedAt));
  }, [memory.location, uid]);

  useEffect(() => {
    const pauseVideos = () => {
      document.querySelectorAll<HTMLVideoElement>('.memory-detail video').forEach((video) => video.pause());
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'hidden') pauseVideos();
    };
    window.addEventListener('route-app-pause', pauseVideos);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      window.removeEventListener('route-app-pause', pauseVideos);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, []);

  useEffect(() => {
    const handleBack = (event: Event) => {
      if (event.defaultPrevented || document.querySelector('.naner-room-open')) return;
      if (relatedPreview) { event.preventDefault(); setRelatedPreview(undefined); return; }
      if (confirm) { event.preventDefault(); setConfirm(false); return; }
      if (menu) { event.preventDefault(); setMenu(false); return; }
      event.preventDefault(); onBack();
    };
    window.addEventListener('route-native-back', handleBack);
    return () => window.removeEventListener('route-native-back', handleBack);
  }, [confirm, menu, onBack, relatedPreview]);

  const openLocation = (placeName = memory.location) => {
    const place = placeName?.trim();
    if (!place) return;
    setRelatedPreview(undefined);
    onOpenLocation?.(place);
  };

  const recentVisit = relatedVisits[0];

  return <div className="memory-detail"><header><button onClick={onBack} aria-label="목록으로"><ArrowLeft /></button><div className="detail-menu"><button onClick={() => setMenu(!menu)} aria-label="추억 메뉴"><MoreHorizontal /></button>{menu && <div>{canEdit && <button onClick={() => { setMenu(false); onEdit(); }}>수정</button>}<button className="danger" onClick={() => { setMenu(false); setConfirm(true); }}>{deleteLabel}</button></div>}</div></header><div className="detail-heading"><span>{date.getFullYear()}년 {date.getMonth() + 1}월 {date.getDate()}일</span><h1>{memory.title}</h1></div><div className="detail-gallery">{isMemoryVideo(current) ? <video src={current} controls autoPlay playsInline preload="metadata" /> : <MemoryImage src={current} alt={memory.title} loading="eager" />}{memory.images.length > 1 && <><button className="gallery-prev" onClick={() => setImage((image - 1 + memory.images.length) % memory.images.length)}><ChevronLeft /></button><button className="gallery-next" onClick={() => setImage((image + 1) % memory.images.length)}><ChevronRight /></button><span>{image + 1} / {memory.images.length}</span></>}</div>{memory.images.length > 1 && <div className="detail-thumbnails">{memory.images.map((item, index) => <button className={index === image ? 'active' : ''} onClick={() => setImage(index)} key={`${item.slice(0, 40)}-${index}`}>{isMemoryVideo(item) ? <video src={item} muted playsInline preload="none" /> : <MemoryImage src={item} alt="" />}</button>)}</div>}<div className="detail-content"><button className={memory.favorite ? 'detail-favorite active' : 'detail-favorite'} disabled={!canEdit} onClick={onFavorite}><Heart fill={memory.favorite ? 'currentColor' : 'none'} />{memory.favorite ? '즐겨찾기됨' : '즐겨찾기'}</button><p>{memory.description}</p>{memory.location && <section className="detail-place-flow"><button type="button" className="detail-location detail-location-link" onClick={() => openLocation()}><MapPin size={16} /><span><b>{memory.location}</b><small>나너 지도에서 이 장소 보기</small></span><Navigation size={15} /></button>{(relatedMemories.length > 0 || relatedVisits.length > 0) && <div className="detail-place-related"><header><div><small>SAME PLACE</small><h2>이 장소에서의 우리</h2></div><div className="detail-place-related-actions"><strong>{relatedMemories.length + relatedVisits.length}개의 기록</strong>{onOpenPlaceTimeline && <button type="button" onClick={() => onOpenPlaceTimeline(memory.location!)}>전체 기록 <ChevronRight size={13} /></button>}</div></header>{relatedVisits.length > 0 && <div className="detail-visit-summary"><Clock3 size={15} /><span><b>방문 기록 {relatedVisits.length}회</b><small>{recentVisit ? `최근 ${shortDate(recentVisit.arrivedAt)} · ${recentVisit.placeName || memory.location}` : memory.location}</small></span><button type="button" onClick={() => openLocation()}>지도</button></div>}{relatedMemories.length > 0 && <div className="detail-related-memories">{relatedMemories.map((item) => <button type="button" key={item.id} onClick={() => setRelatedPreview(item)}><span>{item.images[0] && (isMemoryVideo(item.images[0]) ? <video src={item.images[0]} muted playsInline preload="none" /> : <MemoryImage src={item.images[0]} alt="" />)}</span><b>{item.title}</b><small>{item.date.replaceAll('-', '.')}</small></button>)}</div>}</div>}</section>}{memory.location && onOpenFootprints && <button type="button" className="detail-location detail-location-link" onClick={onOpenFootprints}><MapPin size={16} /><span><b>관련 발자취 보기</b><small>이 날짜의 내 이전 방문 기록 · 아직 공동 확정 전</small></span><ChevronRight size={15} /></button>}<div className="detail-tags">{memory.tags?.map((tag) => <span key={tag}>#{tag}</span>)}</div></div>{relatedPreview && <div className="related-memory-backdrop" role="dialog" aria-modal="true" onMouseDown={() => setRelatedPreview(undefined)}><section className="related-memory-preview" onMouseDown={(event) => event.stopPropagation()}><button type="button" className="related-memory-close" onClick={() => setRelatedPreview(undefined)} aria-label="닫기"><X size={18} /></button>{relatedPreview.images[0] && (isMemoryVideo(relatedPreview.images[0]) ? <video src={relatedPreview.images[0]} controls playsInline preload="metadata" /> : <MemoryImage src={relatedPreview.images[0]} alt={relatedPreview.title} loading="eager" />)}<small>{relatedPreview.date.replaceAll('-', '.')}</small><h2>{relatedPreview.title}</h2>{relatedPreview.description && <p>{relatedPreview.description}</p>}{relatedPreview.location && <button type="button" className="related-memory-map" onClick={() => openLocation(relatedPreview.location)}><MapPin size={14} />{relatedPreview.location} 지도에서 보기</button>}</section></div>}{confirm && <div className="confirm-backdrop"><div className="confirm-dialog"><h3>{deleteLabel}할까요?</h3><p>{deleteDescription}</p><div><button onClick={() => setConfirm(false)}>취소</button><button className="danger" onClick={() => { setConfirm(false); onDelete(); }}>{deleteLabel}</button></div></div></div>}</div>;
}
