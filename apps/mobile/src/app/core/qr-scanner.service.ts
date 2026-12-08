import { Injectable } from '@angular/core';
import { Capacitor } from '@capacitor/core';
import jsQR from 'jsqr';

export interface QrScannerPort {
  readonly nativeCameraAvailable: boolean;
  readonly liveCameraSupported: boolean;
  scanRawText(): Promise<string | null>;
}

interface BarcodeDetectorLike {
  detect(source: HTMLVideoElement): Promise<Array<{ rawValue?: string }>>;
}

/**
 * Supports WebRTC camera QR scanning (Android WebView + Browser) using native
 * BarcodeDetector with offline jsQR canvas fallback, plus Capacitor plugin hook.
 */
@Injectable({ providedIn: 'root' })
export class QrScannerService implements QrScannerPort {
  private activeStream: MediaStream | null = null;
  private scanTimer: ReturnType<typeof setInterval> | null = null;
  private canvas: HTMLCanvasElement | null = null;

  get nativeCameraAvailable(): boolean {
    return Capacitor.isNativePlatform() && Capacitor.isPluginAvailable('BarcodeScanner');
  }

  get liveCameraSupported(): boolean {
    return (
      typeof navigator !== 'undefined' &&
      typeof navigator.mediaDevices?.getUserMedia === 'function'
    );
  }

  async scanRawText(): Promise<string | null> {
    if (!this.nativeCameraAvailable) {
      return null;
    }
    const win = window as unknown as {
      Capacitor?: {
        Plugins?: {
          BarcodeScanner?: {
            scan(): Promise<{ barcodes?: Array<{ rawValue?: string }> }>;
          };
        };
      };
    };
    const plugin = win.Capacitor?.Plugins?.BarcodeScanner;
    if (!plugin) return null;
    const res = await plugin.scan();
    return res.barcodes?.[0]?.rawValue ?? null;
  }

  async startLiveCamera(
    videoEl: HTMLVideoElement,
    onDetected: (rawValue: string) => void,
    onError: (message: string) => void,
  ): Promise<boolean> {
    this.stopCamera();
    if (!this.liveCameraSupported) {
      onError('Camera API unavailable in this environment. Paste the Student QR JSON payload below.');
      return false;
    }

    let stream: MediaStream;
    try {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
          audio: false,
        });
      } catch {
        stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      onError(
        msg.toLowerCase().includes('permission') || msg.toLowerCase().includes('denied')
          ? 'Camera permission denied. Enable Camera access in your device or browser settings and try again.'
          : `Unable to open camera (${msg}). Paste the Student QR JSON payload below.`,
      );
      return false;
    }

    this.activeStream = stream;
    videoEl.srcObject = stream;
    videoEl.setAttribute('playsinline', 'true');
    videoEl.muted = true;
    await videoEl.play().catch(() => undefined);

    const detectorCtor = (
      window as unknown as {
        BarcodeDetector?: new (opts: { formats: string[] }) => BarcodeDetectorLike;
      }
    ).BarcodeDetector;
    const detector = detectorCtor ? new detectorCtor({ formats: ['qr_code'] }) : null;
    let busy = false;

    this.scanTimer = setInterval(() => {
      if (busy || !this.activeStream || videoEl.readyState < 2 || videoEl.videoWidth === 0) {
        return;
      }
      busy = true;
      void (async () => {
        try {
          if (detector) {
            try {
              const found = await detector.detect(videoEl);
              const val = found.find((b) => Boolean(b.rawValue))?.rawValue;
              if (val) {
                this.stopCamera();
                onDetected(val);
                return;
              }
            } catch {
              // Fall back to jsQR below if native detector fails
            }
          }

          if (!this.canvas) {
            this.canvas = document.createElement('canvas');
          }
          const w = videoEl.videoWidth;
          const h = videoEl.videoHeight;
          this.canvas.width = w;
          this.canvas.height = h;
          const ctx = this.canvas.getContext('2d', { willReadFrequently: true });
          if (ctx) {
            ctx.drawImage(videoEl, 0, 0, w, h);
            const imgData = ctx.getImageData(0, 0, w, h);
            const code = jsQR(imgData.data, w, h, { inversionAttempts: 'dontInvert' });
            if (code?.data) {
              this.stopCamera();
              onDetected(code.data);
            }
          }
        } finally {
          busy = false;
        }
      })();
    }, 180);

    return true;
  }

  stopCamera(): void {
    if (this.scanTimer) {
      clearInterval(this.scanTimer);
      this.scanTimer = null;
    }
    if (this.activeStream) {
      for (const track of this.activeStream.getTracks()) {
        track.stop();
      }
      this.activeStream = null;
    }
  }
}
