const SIZE = 320;

/** The chosen square, in pixels of the turned picture. */
export interface CropArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Loads a picture; fails when the browser cannot show it. An <img> applies the phone's own rotation everywhere. */
export async function loadPicture(url: string): Promise<HTMLImageElement> {
  const img = new Image();
  img.src = url;
  await img.decode();
  if (!img.naturalWidth || !img.naturalHeight) throw new Error('unreadable');
  return img;
}

/** The chosen square as a small JPEG. Redrawing it also drops the location stored in phone photos. */
export async function toAvatar(url: string, area: CropArea, turn: number): Promise<Blob> {
  const img = await loadPicture(url);
  const { naturalWidth: w, naturalHeight: h } = img;
  const sideways = turn % 180 !== 0;
  const canvas = document.createElement('canvas');
  canvas.width = SIZE;
  canvas.height = SIZE;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('unreadable');
  ctx.fillStyle = '#ffffff'; // behind transparent pictures
  ctx.fillRect(0, 0, SIZE, SIZE);
  ctx.imageSmoothingQuality = 'high';
  // drawn straight to the small canvas: phones refuse a canvas as large as a camera photo
  ctx.scale(SIZE / area.width, SIZE / area.height);
  ctx.translate((sideways ? h : w) / 2 - area.x, (sideways ? w : h) / 2 - area.y);
  ctx.rotate((turn * Math.PI) / 180);
  ctx.drawImage(img, -w / 2, -h / 2);
  const out = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.86));
  if (!out) throw new Error('unreadable');
  return out;
}
