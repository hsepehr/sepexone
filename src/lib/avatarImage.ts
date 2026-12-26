const SIZE = 320;

/** Middle square of a picture, as a small JPEG. Redrawing it also drops the location stored in phone photos. */
export async function toAvatar(file: Blob): Promise<Blob> {
  const url = URL.createObjectURL(file);
  try {
    // an <img> applies the phone's rotation in every browser
    const img = new Image();
    img.src = url;
    await img.decode();
    const side = Math.min(img.naturalWidth, img.naturalHeight);
    const canvas = document.createElement('canvas');
    canvas.width = SIZE;
    canvas.height = SIZE;
    const ctx = canvas.getContext('2d');
    if (!ctx || !side) throw new Error('unreadable');
    ctx.fillStyle = '#ffffff'; // behind transparent pictures
    ctx.fillRect(0, 0, SIZE, SIZE);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, SIZE, SIZE);
    const out = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.86));
    if (!out) throw new Error('unreadable');
    return out;
  } finally {
    URL.revokeObjectURL(url);
  }
}
