import { ImagePlus, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type React from 'react';
import { getDownloadURL, ref, uploadBytes } from 'firebase/storage';
import type { Memory, MemoryDraft } from '../../types';
import { auth } from '../../lib/firebase';
import { storage } from '../../lib/firebaseStorage';
import { localDateKey } from '../../utils/dates';
import { createChatMediaReference } from '../../lib/chatMediaReference';
import { MemoryImage } from './MemoryMedia';

const isVideo = (src: string) => src.startsWith('data:video/') || /\.(mp4|webm|mov)(\?|$)/i.test(decodeURIComponent(src.split('#')[0]));
const safeFileName = (value: string) => value.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-100) || 'media';
const MEMORY_UPLOAD_CONCURRENCY = 2;
const MEMORY_PREVIEW_MAX_SIDE = 1600;
const MEMORY_PREVIEW_QUALITY = 0.82;
const MAX_MEMORY_MEDIA = 30;
const MAX_MEMORY_IMAGE_BYTES = 25 * 1024 * 1024;
const MAX_MEMORY_VIDEO_BYTES = 250 * 1024 * 1024;

async function canvasToBlob(canvas: HTMLCanvasElement, type: string, quality: number) {
  return await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('memory-preview-encode-failed')), type, quality);
  });
}

async function createMemoryPreviewBlob(file: File) {
  if (!file.type.startsWith('image/') || file.type === 'image/gif') return null;

  if (typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(file);
    try {
      const scale = Math.min(1, MEMORY_PREVIEW_MAX_SIDE / Math.max(bitmap.width, bitmap.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const context = canvas.getContext('2d');
      if (!context) throw new Error('memory-preview-canvas-failed');
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      return await canvasToBlob(canvas, 'image/jpeg', MEMORY_PREVIEW_QUALITY);
    } finally {
      bitmap.close();
    }
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const next = new Image();
      next.onload = () => resolve(next);
      next.onerror = () => reject(new Error('memory-preview-load-failed'));
      next.src = objectUrl;
    });
    const width = image.naturalWidth || image.width;
    const height = image.naturalHeight || image.height;
    const scale = Math.min(1, MEMORY_PREVIEW_MAX_SIDE / Math.max(width, height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('memory-preview-canvas-failed');
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return await canvasToBlob(canvas, 'image/jpeg', MEMORY_PREVIEW_QUALITY);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

type PendingPreview = {
  id: string;
  url: string;
  video: boolean;
};

export function MemoryForm({ memory, draft, onSave, onClose }: { memory?: Memory; draft?: MemoryDraft; onSave: (memory: Memory) => void; onClose: () => void }) {
  const [title, setTitle] = useState(memory?.title ?? draft?.title ?? '');
  const [date, setDate] = useState(memory?.date ?? draft?.date ?? localDateKey());
  const [description, setDescription] = useState(memory?.description ?? draft?.description ?? '');
  const [location, setLocation] = useState(memory?.location ?? draft?.location ?? '');
  const [tags, setTags] = useState(memory?.tags?.join(', ') ?? draft?.tags?.join(', ') ?? '');
  const [images, setImages] = useState(memory?.images ?? []);
  const [pendingPreviews, setPendingPreviews] = useState<PendingPreview[]>([]);
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState({ completed: 0, total: 0 });
  const [uploadError, setUploadError] = useState('');
  const objectUrls = useRef(new Set<string>());

  useEffect(() => () => {
    objectUrls.current.forEach((url) => URL.revokeObjectURL(url));
    objectUrls.current.clear();
  }, []);

  const clearLocalPreviews = (previews: PendingPreview[]) => {
    setPendingPreviews((items) => items.filter((item) => !previews.some((preview) => preview.id === item.id)));
    previews.forEach((preview) => {
      URL.revokeObjectURL(preview.url);
      objectUrls.current.delete(preview.url);
    });
  };

  const addMedia = async (files: FileList | null) => {
    const incoming = Array.from(files ?? []);
    const remainingSlots = Math.max(0, MAX_MEMORY_MEDIA - images.length - pendingPreviews.length);
    if (!incoming.length || remainingSlots === 0) {
      if (incoming.length) setUploadError(`추억 하나에는 미디어를 최대 ${MAX_MEMORY_MEDIA}개까지 넣을 수 있어요.`);
      return;
    }

    const selected = incoming.slice(0, remainingSlots);
    const oversized = selected.filter((file) =>
      file.type.startsWith('video/')
        ? file.size > MAX_MEMORY_VIDEO_BYTES
        : file.size > MAX_MEMORY_IMAGE_BYTES
    );
    if (oversized.length) {
      setUploadError('사진은 장당 25MB, 영상은 장당 250MB 이하로 선택해 주세요.');
      return;
    }
    if (incoming.length > remainingSlots) {
      setUploadError(`최대 ${MAX_MEMORY_MEDIA}개까지만 추가할 수 있어 앞에서부터 ${remainingSlots}개를 선택했어요.`);
    }

    const uid = auth.currentUser?.uid;
    if (!uid) {
      setUploadError('로그인 정보를 확인한 뒤 다시 시도해 주세요.');
      return;
    }

    const batchId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    setUploading(true);
    setUploadProgress({ completed: 0, total: selected.length });
    setUploadError('');

    const previewBlobs: Array<Blob | null> = [];
    const localPreviews: PendingPreview[] = [];
    for (let index = 0; index < selected.length; index += 1) {
      const file = selected[index];
      let previewBlob: Blob | null = null;
      try {
        previewBlob = await createMemoryPreviewBlob(file);
      } catch (error) {
        console.warn('[ROUTE memory preview]', error);
      }
      previewBlobs[index] = previewBlob;
      const previewSource = previewBlob ?? file;
      const url = URL.createObjectURL(previewSource);
      objectUrls.current.add(url);
      localPreviews.push({
        id: `${batchId}-${index}`,
        url,
        video: file.type.startsWith('video/'),
      });
      // Let the browser release the decoded source before preparing the next
      // large phone photo instead of decoding an entire batch at once.
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
    }

    setPendingPreviews((items) => [...items, ...localPreviews]);

    const uploaded = new Array<string | undefined>(selected.length);
    let cursor = 0;
    let failures = 0;
    let completed = 0;

    const worker = async () => {
      while (true) {
        const index = cursor;
        cursor += 1;
        if (index >= selected.length) return;
        const file = selected[index];
        try {
          const target = ref(storage, `users/${uid}/backupMedia/memories/uploads/${batchId}-${index}-${safeFileName(file.name)}`);
          await uploadBytes(target, file, {
            contentType: file.type || undefined,
            cacheControl: 'public,max-age=31536000,immutable',
          });
          const originalUrl = await getDownloadURL(target);
          const previewBlob = previewBlobs[index];
          if (previewBlob && file.type.startsWith('image/') && file.type !== 'image/gif') {
            const previewTarget = ref(storage, `users/${uid}/backupMedia/memories/previews/${batchId}-${index}.jpg`);
            await uploadBytes(previewTarget, previewBlob, {
              contentType: 'image/jpeg',
              cacheControl: 'public,max-age=31536000,immutable',
            });
            const previewUrl = await getDownloadURL(previewTarget);
            uploaded[index] = createChatMediaReference(previewUrl, originalUrl);
          } else {
            uploaded[index] = originalUrl;
          }
        } catch (error) {
          failures += 1;
          console.error('[ROUTE memory media upload]', error);
        } finally {
          completed += 1;
          setUploadProgress({ completed, total: selected.length });
        }
      }
    };

    try {
      const workerCount = Math.min(MEMORY_UPLOAD_CONCURRENCY, selected.length);
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
      const successful = uploaded.filter((url): url is string => Boolean(url));
      if (successful.length) setImages((items) => [...items, ...successful]);
      if (failures) {
        setUploadError(failures === selected.length
          ? '사진 또는 영상을 업로드하지 못했어요. 네트워크 상태를 확인하고 다시 시도해 주세요.'
          : `${failures}개 미디어를 업로드하지 못했어요. 나머지는 안전하게 추가했어요.`);
      }
    } finally {
      clearLocalPreviews(localPreviews);
      setUploading(false);
    }
  };

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (!title.trim() || !images.length || uploading) return;
    onSave({
      id: memory?.id ?? Date.now(),
      title: title.trim(),
      date,
      description: description.trim(),
      images,
      location: location.trim() || undefined,
      tags: tags.split(',').map((tag) => tag.trim().replace(/^#/, '')).filter(Boolean),
      createdBy: memory?.createdBy ?? 'me',
      ownerUid: memory ? memory.ownerUid : auth.currentUser?.uid,
      favorite: memory?.favorite ?? false,
    });
  };

  const totalVisibleMedia = images.length + pendingPreviews.length;

  return <div className="sheet-backdrop" role="dialog" aria-modal="true"><form className="memory-form" onSubmit={submit}><header><div><small>{memory ? 'EDIT MEMORY' : draft ? 'FROM LOCATION' : 'NEW MEMORY'}</small><h2>{memory ? '추억 수정' : draft ? '방문 장소에서 추억 만들기' : '추억 추가'}</h2></div><button type="button" onClick={onClose} aria-label="닫기"><X /></button></header>{draft && !memory && <p className="memory-flow-hint">장소와 날짜를 미리 채워뒀어요. 사진이나 영상을 추가하면 추억으로 저장할 수 있어요.</p>}<label>제목<input value={title} onChange={(event) => setTitle(event.target.value)} placeholder="어떤 순간이었나요?" required /></label><label>날짜<input type="date" value={date} onChange={(event) => setDate(event.target.value)} required /></label><label className="photo-field">사진 또는 영상<input type="file" accept="image/*,video/*" multiple disabled={uploading} onChange={(event) => void addMedia(event.target.files)} /><span><ImagePlus size={18} />{uploading ? `원본 업로드 ${uploadProgress.completed}/${uploadProgress.total}` : `미디어 선택 (${totalVisibleMedia})`}</span></label>{uploading && <p className="memory-flow-hint" role="status">선택한 사진은 바로 사용할 수 있어요. 원본을 안전하게 저장하는 동안 제목과 설명을 먼저 작성해 주세요.</p>}{uploadError && <p className="memory-upload-error" role="alert">{uploadError}</p>}{(images.length > 0 || pendingPreviews.length > 0) && <div className="form-thumbnails">{images.map((item, index) => isVideo(item) ? <video src={item} muted playsInline preload="metadata" key={`${item.slice(0, 30)}-${index}`} /> : <MemoryImage src={item} alt={`선택 미디어 ${index + 1}`} key={`${item.slice(0, 30)}-${index}`} />)}{pendingPreviews.map((item, index) => item.video ? <video src={item.url} muted playsInline preload="metadata" key={item.id} /> : <MemoryImage src={item.url} alt={`업로드 중 미디어 ${images.length + index + 1}`} loading="eager" key={item.id} />)}</div>}<label>설명<textarea value={description} onChange={(event) => setDescription(event.target.value)} placeholder="그날의 이야기를 남겨주세요" rows={3} /></label><label>장소<input value={location} onChange={(event) => setLocation(event.target.value)} placeholder="예: 서울숲" /></label><label>태그<input value={tags} onChange={(event) => setTags(event.target.value)} placeholder="여행, 산책 (쉼표로 구분)" /></label><button className="primary" type="submit" disabled={!title.trim() || !images.length || uploading}>{uploading ? '원본 저장 중...' : memory ? '변경사항 저장' : '추억 저장'}</button></form></div>;
}
