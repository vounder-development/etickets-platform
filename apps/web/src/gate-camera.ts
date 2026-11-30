export async function openGateCamera(video: HTMLVideoElement, signal: AbortSignal, onCode: (value: string) => boolean,
  onFailure: () => void) {
  if (!navigator.mediaDevices?.getUserMedia) throw new DOMException("Camera unavailable", "NotSupportedError");
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: false, video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } },
  });
  let frame = 0;
  const stop = () => {
    window.cancelAnimationFrame(frame);
    for (const track of stream.getTracks()) track.stop();
    if (video.srcObject === stream) video.srcObject = null;
  };
  if (signal.aborted) {
    stop();
    return;
  }
  signal.addEventListener("abort", stop, { once: true });
  stream.getVideoTracks()[0]?.addEventListener("ended", onFailure, { once: true, signal });
  try {
    video.srcObject = stream;
    const [module] = await Promise.all([import("jsqr"), video.play()]);
    if (signal.aborted) return;
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) throw new Error("Camera canvas unavailable");
    let sampledAt = 0;
    let lastValue = "";
    let clearSince = 0;
    function read(time: number) {
      if (signal.aborted) return;
      frame = window.requestAnimationFrame(read);
      if (time - sampledAt < 125 || !video.videoWidth || video.readyState < 2) return;
      sampledAt = time;
      const scale = Math.min(1, 720 / Math.max(video.videoWidth, video.videoHeight));
      const size = Math.round(Math.min(video.videoWidth, video.videoHeight) * 0.72);
      const target = Math.max(1, Math.round(size * scale));
      if (canvas.width !== target || canvas.height !== target) canvas.width = canvas.height = target;
      const offsetX = (video.videoWidth - size) / 2;
      const offsetY = (video.videoHeight - size) / 2;
      try {
        context!.drawImage(video, offsetX, offsetY, size, size, 0, 0, target, target);
        const { data, width, height } = context!.getImageData(0, 0, target, target);
        const value = module.default(data, width, height, { inversionAttempts: "dontInvert" })?.data;
        if (!value) {
          clearSince ||= time;
          if (time - clearSince >= 500) lastValue = "";
        } else {
          clearSince = 0;
          if (value !== lastValue && onCode(value)) lastValue = value;
        }
      } catch {
        onFailure();
      }
    }
    frame = window.requestAnimationFrame(read);
  } catch (error) {
    stop();
    throw error;
  }
}
