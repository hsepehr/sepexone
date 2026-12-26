import React, { useEffect, useRef, useState } from 'react';
import { Check, Loader2, RotateCcw, Upload, Video } from 'lucide-react';
import { type tr } from '../../i18n';

const MAX_SECONDS = 15;
const MIN_SECONDS = 3;
const TYPES = ['video/mp4', 'video/webm;codecs=vp8,opus', 'video/webm'];

function duration(f: File): Promise<number> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(f);
    const v = document.createElement('video');
    const done = (n: number) => {
      URL.revokeObjectURL(url);
      resolve(Number.isFinite(n) ? n : 0);
    };
    v.preload = 'metadata';
    v.onloadedmetadata = () => done(v.duration);
    v.onerror = () => done(0);
    setTimeout(() => done(0), 4000); // some phones never answer; the size limit still applies
    v.src = url;
  });
}

interface Props {
  L: typeof tr;
  code: string;
  done: boolean;
  busy: boolean;
  onVideo: (data: Blob) => Promise<void>;
}

/** Records the selfie video in the page (small file, made now), or takes one from the phone's camera app. */
export function SelfieRecorder({ L, code, done, busy, onVideo }: Props) {
  const [mode, setMode] = useState<'idle' | 'starting' | 'recording' | 'review'>('idle');
  const [left, setLeft] = useState(MAX_SECONDS);
  const [clip, setClip] = useState<{ blob: Blob; url: string } | null>(null);
  const [err, setErr] = useState('');
  const live = useRef<HTMLVideoElement>(null);
  const stream = useRef<MediaStream | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const alive = useRef(true);
  const canRecord = typeof MediaRecorder !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia);

  const stopCamera = () => {
    stream.current?.getTracks().forEach((t) => t.stop());
    stream.current = null;
  };
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      stopCamera();
    };
  }, []);
  useEffect(() => () => void (clip && URL.revokeObjectURL(clip.url)), [clip]);
  useEffect(() => {
    if (mode !== 'recording') return;
    const t = setInterval(() => setLeft((n) => n - 1), 1000);
    return () => clearInterval(t);
  }, [mode]);
  useEffect(() => {
    if (mode === 'recording' && left <= 0) recorder.current?.state === 'recording' && recorder.current.stop();
  }, [left, mode]);

  const start = async () => {
    setErr('');
    setClip(null);
    setMode('starting');
    try {
      const s = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user', width: { ideal: 960 }, height: { ideal: 720 } }, audio: true });
      if (!alive.current) return s.getTracks().forEach((t) => t.stop());
      stream.current = s;
      const type = TYPES.find((t) => MediaRecorder.isTypeSupported(t));
      const rec = new MediaRecorder(s, { ...(type ? { mimeType: type } : {}), videoBitsPerSecond: 1_800_000 });
      const parts: Blob[] = [];
      rec.ondataavailable = (e) => e.data.size && parts.push(e.data);
      rec.onstop = () => {
        stopCamera();
        if (!alive.current) return;
        const blob = new Blob(parts, { type: rec.mimeType });
        setClip({ blob, url: URL.createObjectURL(blob) });
        setMode('review');
      };
      recorder.current = rec;
      setLeft(MAX_SECONDS);
      setMode('recording');
      if (live.current) live.current.srcObject = s;
      rec.start();
    } catch {
      stopCamera();
      setMode('idle');
      setErr(L('دوربین باز نشد. اجازه دوربین و میکروفون را بدهید، یا ویدیو را از گوشی انتخاب کنید.', 'The camera did not open. Allow the camera and microphone, or choose a video from your phone.'));
    }
  };

  const pick = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    setErr('');
    if (f.size > 25 * 1024 * 1024) return setErr(L('ویدیو بزرگ‌تر از ۲۵ مگابایت است. کوتاه‌تر بگیرید.', 'The video is over 25 MB. Record a shorter one.'));
    if ((await duration(f)) > MAX_SECONDS + 5) return setErr(L('ویدیو باید حداکثر {0} ثانیه باشد.', 'The video must be at most {0} seconds.', MAX_SECONDS));
    setClip({ blob: f, url: URL.createObjectURL(f) });
    setMode('review');
  };

  const main = 'inline-flex min-h-11 flex-1 items-center justify-center gap-2 rounded-xl px-4 text-sm font-semibold cursor-pointer disabled:opacity-50';
  const showVideo = mode === 'recording' || mode === 'starting' || (mode === 'review' && clip);
  return (
    <div className="space-y-3">
      <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4 text-center">
        <p className="text-xs leading-6 text-slate-300">
          {L('مدرک را کنار صورت بگیرید و نام کامل و این عدد را بلند بگویید:', 'Hold the document next to your face and clearly say your full name and these digits:')}
        </p>
        <p dir="ltr" className="mt-1 font-mono-num text-3xl font-bold tracking-[0.3em] text-white">{code}</p>
      </div>

      {showVideo && (
        <div className="relative overflow-hidden rounded-xl border border-slate-800 bg-black">
          {mode === 'review' && clip ? (
            <video key="clip" src={clip.url} controls playsInline className="aspect-[4/3] w-full object-contain" />
          ) : (
            <video key="live" ref={live} autoPlay muted playsInline className="aspect-[4/3] w-full -scale-x-100 object-cover" />
          )}
          {mode === 'recording' && (
            <span dir="ltr" className="absolute left-3 top-3 inline-flex items-center gap-2 rounded-full bg-black/70 px-3 py-1 font-mono-num text-xs text-white">
              <span className="h-2 w-2 animate-pulse rounded-full bg-rose-500" /> {Math.max(left, 0)}s
            </span>
          )}
        </div>
      )}

      {done && mode === 'idle' && (
        <p className="flex items-center gap-2 text-sm text-emerald-300">
          <Check className="h-4 w-4" /> {L('ویدیو ذخیره شد.', 'The video is saved.')}
        </p>
      )}
      {err && <p role="alert" className="text-xs leading-6 text-rose-300">{err}</p>}

      <div className="flex flex-wrap gap-2">
        {mode === 'recording' ? (
          <button type="button" disabled={left > MAX_SECONDS - MIN_SECONDS} onClick={() => recorder.current?.stop()} className={`${main} bg-rose-600 text-white hover:bg-rose-500`}>
            {L('پایان ضبط', 'Stop recording')}
          </button>
        ) : mode === 'review' && clip ? (
          <>
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void onVideo(clip.blob).then(
                  () => {
                    setClip(null);
                    setMode('idle');
                  },
                  () => {}, // the sheet shows why
                )
              }
              className={`${main} bg-emerald-600 text-white hover:bg-emerald-500`}
            >
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}
              {busy ? L('در حال ارسال…', 'Uploading…') : L('خوب است، ذخیره کن', 'Looks good, save it')}
            </button>
            <button type="button" disabled={busy} onClick={() => { setClip(null); setMode('idle'); }} className={`${main} bg-slate-800 text-slate-200 hover:bg-slate-700`}>
              <RotateCcw className="h-4 w-4" /> {L('دوباره', 'Retake')}
            </button>
          </>
        ) : (
          <>
            {canRecord && (
              <button type="button" disabled={mode === 'starting'} onClick={() => void start()} className={`${main} ${done ? 'bg-slate-800 text-slate-200 hover:bg-slate-700' : 'bg-emerald-600 text-white hover:bg-emerald-500'}`}>
                <Video className="h-4 w-4" /> {done ? L('ضبط دوباره', 'Record again') : L('شروع ضبط', 'Start recording')}
              </button>
            )}
            <label className={`${main} bg-slate-800 text-slate-200 hover:bg-slate-700`}>
              <Upload className="h-4 w-4" /> {L('دوربین گوشی', 'Phone camera')}
              <input type="file" accept="video/*" capture="user" className="sr-only" onChange={(e) => void pick(e)} />
            </label>
          </>
        )}
      </div>
    </div>
  );
}
