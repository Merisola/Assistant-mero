/** Opens the browser's real screen picker. Returns a live video MediaStream. */
export async function requestScreenShare(): Promise<MediaStream> {
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== 'function') {
    throw new Error('Screen sharing is not supported in this browser.');
  }
  return navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
}

/** Grabs the current video frame as a JPEG data URL (for vision-capable models). */
export function captureFrame(
  video: HTMLVideoElement | null,
  maxWidth = 720,
  quality = 0.7,
): string | null {
  if (!video) return null;
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh) return null;
  const scale = Math.min(1, maxWidth / vw);
  const w = Math.max(1, Math.round(vw * scale));
  const h = Math.max(1, Math.round(vh * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  try {
    ctx.drawImage(video, 0, 0, w, h);
    return canvas.toDataURL('image/jpeg', quality);
  } catch {
    return null;
  }
}

export function stopStream(stream: MediaStream | null): void {
  stream?.getTracks().forEach((t) => t.stop());
}
