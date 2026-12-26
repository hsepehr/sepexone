import React, { useState } from 'react';
import Cropper from 'react-easy-crop';
import { Loader2, RotateCw, ZoomIn, ZoomOut } from 'lucide-react';
import { toAvatar, type CropArea } from '../../lib/avatarImage';

const MAX_ZOOM = 4;

/** Move, zoom and turn a picture inside the round frame of the profile photo. */
export default function PhotoCropper({ url, fa, onDone, onCancel, onError }: { url: string; fa: boolean; onDone: (photo: Blob) => void; onCancel: () => void; onError: () => void }) {
  const L = (f: string, e: string) => (fa ? f : e);
  const [crop, setCrop] = useState({ x: 0, y: 0 });
  const [zoom, setZoom] = useState(1);
  const [turn, setTurn] = useState(0);
  const [area, setArea] = useState<CropArea | null>(null);
  const [busy, setBusy] = useState(false);

  const use = async () => {
    if (!area) return;
    setBusy(true);
    try {
      onDone(await toAvatar(url, area, turn));
    } catch {
      onError();
    }
  };

  const tool = 'p-2 rounded-lg text-slate-300 hover:text-white hover:bg-slate-800 cursor-pointer';
  return (
    <div className="space-y-4">
      <p className="text-xs text-slate-400">{L('عکس را بکشید تا در دایره درست بنشیند. با دو انگشت یا نوار پایین بزرگ و کوچک کنید.', 'Drag the photo into place. Pinch or use the slider to zoom.')}</p>
      {/* the cropper works in screen coordinates, so it stays left-to-right */}
      <div dir="ltr" className="relative h-72 rounded-2xl overflow-hidden bg-slate-950">
        <Cropper
          image={url}
          crop={crop}
          zoom={zoom}
          rotation={turn}
          aspect={1}
          maxZoom={MAX_ZOOM}
          cropShape="round"
          showGrid={false}
          onCropChange={setCrop}
          onZoomChange={setZoom}
          onCropComplete={(_, pixels) => setArea(pixels)}
        />
      </div>
      <div dir="ltr" className="flex items-center gap-1">
        <button type="button" aria-label={L('کوچک‌تر', 'Zoom out')} onClick={() => setZoom((z) => Math.max(1, z - 0.25))} className={tool}>
          <ZoomOut className="w-4 h-4" />
        </button>
        <input
          type="range"
          min={1}
          max={MAX_ZOOM}
          step={0.01}
          value={zoom}
          onChange={(e) => setZoom(Number(e.target.value))}
          aria-label={L('بزرگ‌نمایی', 'Zoom')}
          className="flex-1 min-w-0 accent-emerald-500 cursor-pointer"
        />
        <button type="button" aria-label={L('بزرگ‌تر', 'Zoom in')} onClick={() => setZoom((z) => Math.min(MAX_ZOOM, z + 0.25))} className={tool}>
          <ZoomIn className="w-4 h-4" />
        </button>
        <button type="button" aria-label={L('چرخاندن', 'Rotate')} onClick={() => setTurn((t) => (t + 90) % 360)} className={tool}>
          <RotateCw className="w-4 h-4" />
        </button>
      </div>
      <div className="grid grid-cols-2 gap-2">
        <button type="button" disabled={busy} onClick={onCancel} className="py-3 rounded-xl bg-slate-800 hover:bg-slate-700 text-sm text-white cursor-pointer">
          {L('لغو', 'Cancel')}
        </button>
        <button
          type="button"
          disabled={busy || !area}
          onClick={() => void use()}
          className="flex items-center justify-center gap-2 py-3 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-sm font-semibold text-white cursor-pointer"
        >
          {busy && <Loader2 className="w-4 h-4 animate-spin" />}
          {L('تأیید عکس', 'Use photo')}
        </button>
      </div>
    </div>
  );
}
