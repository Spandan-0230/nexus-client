import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Camera, FolderOpen, Image as ImageIcon, Plus, RotateCcw, Send, X } from "lucide-react";

interface AttachMenuButtonProps {
  disabled?: boolean;
  onAddFiles: (files: FileList | File[]) => void;
  onError?: (msg: string) => void;
}

interface NativeCameraBridge {
  captureCameraPhoto?: () => boolean;
}

interface NativeCameraPhotoDetail {
  name?: string;
  mimeType?: string;
  base64?: string;
  error?: string;
}

function base64ToFile(base64: string, name: string, mimeType: string): File {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    bytes[i] = bin.charCodeAt(i);
  }
  return new File([bytes], name, { type: mimeType });
}

function DesktopCameraModal({
  onCapture,
  onClose,
  onError,
}: {
  onCapture: (file: File) => void;
  onClose: () => void;
  onError?: (msg: string) => void;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const mountedRef = useRef(true);
  const onCloseRef = useRef(onClose);
  const onErrorRef = useRef(onError);
  onCloseRef.current = onClose;
  onErrorRef.current = onError;
  const [ready, setReady] = useState(false);
  const [shotUrl, setShotUrl] = useState<string | null>(null);
  const [shotBlob, setShotBlob] = useState<Blob | null>(null);

  const stopStream = () => {
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) track.stop();
      streamRef.current = null;
    }
  };

  useEffect(() => {
    let cancelled = false;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onCloseRef.current();
      }
    };
    window.addEventListener("keydown", onKey, true);

    if (!navigator.mediaDevices?.getUserMedia) {
      onErrorRef.current?.("Camera is not available on this device.");
      onCloseRef.current();
      return () => {
        window.removeEventListener("keydown", onKey, true);
      };
    }

    void navigator.mediaDevices
      .getUserMedia({ video: { facingMode: "user" }, audio: false })
      .then((stream) => {
        if (cancelled) {
          for (const track of stream.getTracks()) track.stop();
          return;
        }
        streamRef.current = stream;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          void videoRef.current.play().catch(() => undefined);
        }
        setReady(true);
      })
      .catch((err) => {
        if (cancelled) return;
        const msg =
          err instanceof DOMException && err.name === "NotAllowedError"
            ? "Camera permission was denied."
            : "Could not access camera.";
        onErrorRef.current?.(msg);
        onCloseRef.current();
      });

    return () => {
      cancelled = true;
      mountedRef.current = false;
      window.removeEventListener("keydown", onKey, true);
      stopStream();
    };
  }, []);

  useEffect(() => {
    return () => {
      if (shotUrl) URL.revokeObjectURL(shotUrl);
    };
  }, [shotUrl]);

  const handleSnap = () => {
    const video = videoRef.current;
    if (!video || !video.videoWidth || !video.videoHeight) return;
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    canvas.toBlob(
      (blob) => {
        if (!blob) return;
        if (!mountedRef.current) return;
        const url = URL.createObjectURL(blob);
        videoRef.current?.pause();
        setShotBlob(blob);
        setShotUrl((prev) => {
          if (prev) URL.revokeObjectURL(prev);
          return url;
        });
      },
      "image/jpeg",
      0.88
    );
  };

  const handleUsePhoto = () => {
    if (!shotBlob) return;
    const file = new File([shotBlob], `camera-${Date.now()}.jpg`, { type: "image/jpeg" });
    onCapture(file);
    onClose();
  };

  return createPortal(
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Take a photo"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="nx-cam-card">
        <div className="nx-cam-head">
          <span>Camera</span>
          <button
            type="button"
            className="dash-icon-btn"
            aria-label="Close camera"
            onClick={onClose}
          >
            <X size={16} strokeWidth={2} />
          </button>
        </div>

        <div className="nx-cam-stage">
          {shotUrl ? (
            <img src={shotUrl} alt="Captured photo" className="nx-cam-preview" />
          ) : (
            <video ref={videoRef} autoPlay playsInline muted className="nx-cam-preview" />
          )}
        </div>

        <div className="nx-cam-footer">
          {shotUrl ? (
            <>
              <button
                type="button"
                className="nx-cam-btn"
                onClick={() => {
                  setShotBlob(null);
                  setShotUrl((prev) => {
                    if (prev) URL.revokeObjectURL(prev);
                    return null;
                  });
                  void videoRef.current?.play().catch(() => undefined);
                }}
              >
                <RotateCcw size={14} strokeWidth={2} />
                <span>Retake</span>
              </button>
              <button type="button" className="nx-cam-btn is-primary" onClick={handleUsePhoto}>
                <Send size={13.5} strokeWidth={2.1} />
                <span>Attach</span>
              </button>
            </>
          ) : (
            <button
              type="button"
              className="nx-cam-shutter"
              disabled={!ready}
              aria-label="Capture photo"
              onClick={handleSnap}
            >
              <span className="nx-cam-shutter-inner" />
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}

export function AttachMenuButton({ disabled, onAddFiles, onError }: AttachMenuButtonProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [desktopCamOpen, setDesktopCamOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const photosInputRef = useRef<HTMLInputElement | null>(null);
  const filesInputRef = useRef<HTMLInputElement | null>(null);
  const awaitingNativeCamRef = useRef(false);

  useEffect(() => {
    if (!menuOpen) return;
    const onOutside = (e: globalThis.PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setMenuOpen(false);
      }
    };
    window.addEventListener("pointerdown", onOutside);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("pointerdown", onOutside);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [menuOpen]);

  const onAddFilesRef = useRef(onAddFiles);
  const onErrorRef = useRef(onError);
  useEffect(() => {
    onAddFilesRef.current = onAddFiles;
    onErrorRef.current = onError;
  }, [onAddFiles, onError]);

  useEffect(() => {
    const onNativePhoto = (ev: Event) => {
      if (!awaitingNativeCamRef.current) return;
      awaitingNativeCamRef.current = false;
      const detail = (ev as CustomEvent<NativeCameraPhotoDetail>).detail;
      if (!detail) return;
      if (detail.error) {
        onErrorRef.current?.(detail.error);
        return;
      }
      if (!detail.base64) return;
      try {
        const file = base64ToFile(
          detail.base64,
          detail.name || `camera-${Date.now()}.jpg`,
          detail.mimeType || "image/jpeg"
        );
        onAddFilesRef.current([file]);
      } catch {
        onErrorRef.current?.("Could not read captured photo.");
      }
    };
    window.addEventListener("nexus-camera-photo", onNativePhoto);
    const onNativeCancel = () => {
      awaitingNativeCamRef.current = false;
    };
    window.addEventListener("nexus-camera-cancelled", onNativeCancel);
    return () => {
      awaitingNativeCamRef.current = false;
      window.removeEventListener("nexus-camera-photo", onNativePhoto);
      window.removeEventListener("nexus-camera-cancelled", onNativeCancel);
    };
  }, []);

  const openPhotos = () => {
    setMenuOpen(false);
    photosInputRef.current?.click();
  };

  const openFiles = () => {
    setMenuOpen(false);
    filesInputRef.current?.click();
  };

  const openCamera = () => {
    setMenuOpen(false);
    const bridge = (window as unknown as { NexusAndroidAuth?: NativeCameraBridge }).NexusAndroidAuth;
    if (bridge?.captureCameraPhoto) {
      awaitingNativeCamRef.current = true;
      try {
        const started = bridge.captureCameraPhoto();
        if (!started) {
          awaitingNativeCamRef.current = false;
          onError?.("Could not open camera.");
        }
      } catch {
        awaitingNativeCamRef.current = false;
        onError?.("Could not open camera.");
      }
      return;
    }
    setDesktopCamOpen(true);
  };

  return (
    <div className="nx-attach-wrap" ref={wrapRef}>
      <input
        ref={photosInputRef}
        type="file"
        accept="image/*"
        multiple
        hidden
        onChange={(e) => {
          if (e.target.files) onAddFiles(e.target.files);
          e.target.value = "";
        }}
      />
      <input
        ref={filesInputRef}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          if (e.target.files) onAddFiles(e.target.files);
          e.target.value = "";
        }}
      />

      <button
        type="button"
        className={`nx-composer-icon-btn nx-attach-trigger ${menuOpen ? "is-open" : ""}`}
        disabled={disabled}
        aria-label="Attach photos, camera, or files"
        aria-expanded={menuOpen}
        aria-haspopup="menu"
        title="Attach"
        onClick={() => setMenuOpen((v) => !v)}
      >
        <Plus size={17} strokeWidth={1.9} />
      </button>

      {menuOpen && (
        <div className="nx-attach-menu" role="menu" aria-label="Attachment options">
          <button type="button" role="menuitem" className="nx-attach-item" onClick={openPhotos}>
            <ImageIcon size={15} strokeWidth={1.9} />
            <span>Photos</span>
          </button>
          <button type="button" role="menuitem" className="nx-attach-item" onClick={openCamera}>
            <Camera size={15} strokeWidth={1.9} />
            <span>Camera</span>
          </button>
          <button type="button" role="menuitem" className="nx-attach-item" onClick={openFiles}>
            <FolderOpen size={15} strokeWidth={1.9} />
            <span>Files</span>
          </button>
        </div>
      )}

      {desktopCamOpen && (
        <DesktopCameraModal
          onCapture={(file) => onAddFiles([file])}
          onClose={() => setDesktopCamOpen(false)}
          onError={onError}
        />
      )}
    </div>
  );
}
