import React, { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { Camera, Loader2, Trash2, X } from 'lucide-react';
import { useAuthBridge } from '../../context/AuthBridgeContext';
import { loadPicture } from '../../lib/avatarImage';
import { Avatar, pick } from './AccountBits';

// only needed once a photo is chosen
const PhotoCropper = lazy(() => import('./PhotoCropper'));

const NAME_MIN = 2;
const NAME_MAX = 40;

/** Nickname and photo, saved together. The legal name of the identity check is not touched here. */
export function ProfileEditor({ onClose }: { onClose: () => void }) {
  const { language, accountName, avatarUrl, hasCustomPhoto, saveNickname, savePhoto } = useAuthBridge();
  const L = (fa: string, en: string) => pick(language, fa, en);
  const [name, setName] = useState(accountName);
  const [photo, setPhoto] = useState<{ blob: Blob; url: string } | null>(null);
  /** A picture being cropped; it becomes `photo` when they accept it. */
  const [picked, setPicked] = useState('');
  const [remove, setRemove] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => () => void (photo && URL.revokeObjectURL(photo.url)), [photo]);
  useEffect(() => () => void (picked && URL.revokeObjectURL(picked)), [picked]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || busy) return;
      if (picked) setPicked('');
      else onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose, picked]);

  const unreadable = () => {
    setPicked('');
    setError(L('این فایل باز نشد. یک عکس JPG یا PNG انتخاب کنید.', 'This file could not be opened. Choose a JPG or PNG photo.'));
  };
  const choose = async (file: File | undefined) => {
    if (!file) return;
    setError('');
    const url = URL.createObjectURL(file);
    try {
      await loadPicture(url);
      setPicked(url);
    } catch {
      URL.revokeObjectURL(url);
      unreadable();
    }
  };

  const trimmed = name.trim();
  const length = Array.from(trimmed).length;
  const nameChanged = trimmed !== accountName;
  const changed = nameChanged || Boolean(photo) || remove;

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (nameChanged && (length < NAME_MIN || length > NAME_MAX)) {
      setError(L('نام باید ۲ تا ۴۰ حرف باشد.', 'The name must have 2 to 40 characters.'));
      return;
    }
    setBusy(true);
    setError('');
    try {
      if (photo) {
        await savePhoto(photo.blob);
        setPhoto(null); // a retry after a refused name must not send it again
      } else if (remove) {
        await savePhoto(null);
        setRemove(false);
      }
      if (nameChanged) await saveNickname(trimmed);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : L('ذخیره نشد. دوباره امتحان کنید.', 'Not saved. Please try again.'));
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50" role="dialog" aria-modal="true" aria-labelledby="profile-editor-title">
      <button type="button" aria-label={L('بستن', 'Close')} disabled={busy} onClick={onClose} className="absolute inset-0 bg-black/60 backdrop-blur-[2px] cursor-default" />
      <form
        onSubmit={save}
        className="absolute inset-x-0 bottom-0 sm:bottom-auto sm:top-1/2 sm:inset-x-0 sm:mx-auto sm:-translate-y-1/2 w-full sm:w-[400px] max-h-[88vh] overflow-y-auto bg-[#111827] border border-slate-800 rounded-t-2xl sm:rounded-2xl shadow-2xl p-5 pb-[calc(1.25rem+env(safe-area-inset-bottom))] space-y-5"
      >
        <div className="flex items-center justify-between">
          <h2 id="profile-editor-title" className="text-base font-semibold text-white">
            {picked ? L('تنظیم عکس', 'Adjust photo') : L('ویرایش پروفایل', 'Edit profile')}
          </h2>
          <button type="button" onClick={onClose} disabled={busy} aria-label={L('بستن', 'Close')} className="p-2 -me-2 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer">
            <X className="w-5 h-5" />
          </button>
        </div>

        {picked ? (
          <Suspense fallback={<div className="h-72 grid place-items-center"><Loader2 className="w-5 h-5 animate-spin text-slate-400" /></div>}>
            <PhotoCropper
              url={picked}
              fa={language === 'fa'}
              onCancel={() => setPicked('')}
              onError={unreadable}
              onDone={(blob) => {
                setPhoto({ blob, url: URL.createObjectURL(blob) });
                setRemove(false);
                setPicked('');
              }}
            />
          </Suspense>
        ) : (
          <>
            <div className="flex items-center gap-4">
              <Avatar name={trimmed || accountName} src={photo?.url || (remove ? '' : avatarUrl)} size={80} />
              <div className="flex flex-col items-start gap-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => fileRef.current?.click()}
                  className="inline-flex items-center gap-2 px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs text-white cursor-pointer"
                >
                  <Camera className="w-4 h-4" />
                  {L('انتخاب عکس', 'Choose photo')}
                </button>
                {(hasCustomPhoto || photo) && !remove && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      setPhoto(null);
                      setRemove(hasCustomPhoto);
                    }}
                    className="inline-flex items-center gap-2 px-3 py-1.5 rounded-xl text-xs text-slate-400 hover:text-rose-200 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    {L('حذف عکس', 'Remove photo')}
                  </button>
                )}
              </div>
              <input
                ref={fileRef}
                type="file"
                accept="image/jpeg,image/png,image/webp"
                className="hidden"
                onChange={(e) => {
                  void choose(e.target.files?.[0]);
                  e.target.value = '';
                }}
              />
            </div>

            <label className="block space-y-1.5">
              <span className="flex justify-between text-xs text-slate-400">
                {L('نیک‌نیم', 'Nickname')}
                <span dir="ltr" className="font-mono-num">
                  {length}/{NAME_MAX}
                </span>
              </span>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                dir="auto"
                autoComplete="nickname"
                className="w-full px-3 py-2.5 rounded-xl bg-slate-950 border border-slate-700 focus:border-emerald-600 outline-none text-base sm:text-sm text-white"
              />
              <span className="block text-[11px] text-slate-500 leading-relaxed">
                {L('این نام در برنامه نمایش داده می‌شود. نام قانونی شما در احراز هویت جدا می‌ماند و تغییر نمی‌کند.', 'Shown in the app. Your legal name for identity verification is separate and does not change.')}
              </span>
            </label>

            {error && <div role="alert" className="p-3 rounded-xl bg-rose-950/60 border border-rose-800/70 text-xs text-rose-200">{error}</div>}

            <button
              type="submit"
              disabled={busy || !changed}
              className="w-full flex items-center justify-center gap-2 py-3 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-sm font-semibold text-white cursor-pointer disabled:cursor-default"
            >
              {busy && <Loader2 className="w-4 h-4 animate-spin" />}
              {L('ذخیره', 'Save')}
            </button>
          </>
        )}
      </form>
    </div>
  );
}
