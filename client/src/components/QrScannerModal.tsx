import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import jsQR from 'jsqr';
import { extractRoomCodeFromScan } from '../utils/qrInvite.js';

interface QrScannerModalProps {
  onDetected: (roomCode: string) => void;
  onClose: () => void;
}

export function QrScannerModal({ onDetected, onClose }: QrScannerModalProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef<number | null>(null);
  const handledRef = useRef(false);

  const [cameraState, setCameraState] = useState<'starting' | 'active' | 'unavailable'>('starting');
  const [scanError, setScanError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    const stopStream = () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      if (streamRef.current) {
        for (const track of streamRef.current.getTracks()) {
          track.stop();
        }
        streamRef.current = null;
      }
    };

    const startCamera = async () => {
      if (!navigator.mediaDevices?.getUserMedia) {
        setCameraState('unavailable');
        setScanError(
          window.isSecureContext
            ? 'Camera access is not supported in this browser. You can upload a QR image instead.'
            : 'Camera scanning requires HTTPS. You can upload a QR screenshot or scan with your phone camera.'
        );
        return;
      }

      try {
        let stream: MediaStream;
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            video: { facingMode: { ideal: 'environment' } },
            audio: false,
          });
        } catch {
          stream = await navigator.mediaDevices.getUserMedia({
            video: true,
            audio: false,
          });
        }

        if (cancelled) {
          for (const track of stream.getTracks()) track.stop();
          return;
        }

        streamRef.current = stream;
        const video = videoRef.current;
        if (!video) return;

        video.srcObject = stream;
        await video.play();
        setCameraState('active');
        setScanError(null);

        let lastScanTime = 0;
        const tick = (now: number) => {
          if (cancelled || handledRef.current) return;

          if (
            now - lastScanTime >= 110 &&
            video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
            video.videoWidth > 0 &&
            video.videoHeight > 0
          ) {
            lastScanTime = now;
            const canvas = canvasRef.current;
            if (canvas) {
              const maxSide = 720;
              const scale = Math.min(1, maxSide / Math.max(video.videoWidth, video.videoHeight));
              const w = Math.max(1, Math.round(video.videoWidth * scale));
              const h = Math.max(1, Math.round(video.videoHeight * scale));
              if (canvas.width !== w) canvas.width = w;
              if (canvas.height !== h) canvas.height = h;

              const ctx = canvas.getContext('2d', { willReadFrequently: true });
              if (ctx) {
                ctx.drawImage(video, 0, 0, w, h);
                const imgData = ctx.getImageData(0, 0, w, h);
                const decoded = jsQR(imgData.data, w, h, { inversionAttempts: 'dontInvert' });
                if (decoded?.data) {
                  const roomCode = extractRoomCodeFromScan(decoded.data);
                  if (roomCode) {
                    handledRef.current = true;
                    stopStream();
                    onDetected(roomCode);
                    return;
                  }
                  setScanError('QR detected, but it is not a valid Head Ball room invite.');
                }
              }
            }
          }

          rafRef.current = window.requestAnimationFrame(tick);
        };

        rafRef.current = window.requestAnimationFrame(tick);
      } catch (err) {
        if (cancelled) return;
        setCameraState('unavailable');
        const msg = err instanceof Error ? err.message : '';
        if (msg.toLowerCase().includes('denied') || msg.toLowerCase().includes('permission')) {
          setScanError('Camera permission was denied. Allow camera access or upload a QR image below.');
        } else {
          setScanError('Unable to access camera. You can upload a QR screenshot/image below.');
        }
      }
    };

    void startCamera();

    return () => {
      cancelled = true;
      stopStream();
    };
  }, [onDetected]);

  const handleImageUpload = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    const img = new Image();
    const objectUrl = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(objectUrl);
      const canvas = canvasRef.current ?? document.createElement('canvas');
      const maxSide = 1024;
      const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
      const w = Math.max(1, Math.round(img.width * scale));
      const h = Math.max(1, Math.round(img.height * scale));
      canvas.width = w;
      canvas.height = h;

      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) {
        setScanError('Could not read the selected image.');
        return;
      }

      ctx.drawImage(img, 0, 0, w, h);
      const imgData = ctx.getImageData(0, 0, w, h);
      const decoded = jsQR(imgData.data, w, h, { inversionAttempts: 'attemptBoth' });
      if (!decoded?.data) {
        setScanError('No QR code found in that image.');
        return;
      }

      const roomCode = extractRoomCodeFromScan(decoded.data);
      if (!roomCode) {
        setScanError('That QR code is not a valid Head Ball room invite.');
        return;
      }

      handledRef.current = true;
      onDetected(roomCode);
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      setScanError('Failed to load the selected image.');
    };
    img.src = objectUrl;
  };

  return (
    <div className="qr-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="qr-scanner-title">
      <div className="card qr-modal-card">
        <div className="qr-modal-header">
          <div>
            <span className="pill">QR JOIN</span>
            <h2 id="qr-scanner-title">Scan Room QR Code</h2>
          </div>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>
            Close
          </button>
        </div>

        <div className="qr-viewfinder">
          <video
            ref={videoRef}
            className={`qr-video ${cameraState === 'active' ? 'is-ready' : ''}`}
            playsInline
            muted
          />
          {cameraState === 'starting' && (
            <div className="qr-viewfinder-status">Starting camera...</div>
          )}
          {cameraState === 'active' && <div className="qr-scan-frame" aria-hidden="true" />}
          {cameraState === 'unavailable' && (
            <div className="qr-viewfinder-status muted">Camera unavailable</div>
          )}
        </div>

        <canvas ref={canvasRef} className="sr-only" />

        {scanError && (
          <div className="banner banner-error qr-scan-error" role="alert">
            {scanError}
          </div>
        )}

        <div className="qr-modal-footer">
          <p className="muted small-note">
            Point your camera at a friend&apos;s Lobby QR code to join automatically.
          </p>
          <label className="btn btn-ghost btn-sm qr-upload-btn">
            Upload QR Image
            <input type="file" accept="image/*" onChange={handleImageUpload} className="sr-only" />
          </label>
        </div>
      </div>
    </div>
  );
}
