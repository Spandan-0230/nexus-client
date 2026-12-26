import { useCallback, useEffect, useState } from "react";
import { Globe, Loader2, LogOut, Monitor, QrCode, Smartphone, X } from "lucide-react";
import {
  getOrCreateLocalDeviceId,
  listConnectedDevices,
  revokeConnectedDevice,
  type ConnectedDevice,
} from "../services/deviceSessionService";

interface ConnectedDevicesModalProps {
  onClose: () => void;
  onOpenQrScanner: () => void;
}

function formatActiveAgo(ms: number): string {
  if (!ms) return "Active recently";
  const diff = Math.max(0, Date.now() - ms);
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return "Active just now";
  if (mins < 60) return `Active ${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `Active ${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `Active ${days}d ago`;
}

export function ConnectedDevicesModal({ onClose, onOpenQrScanner }: ConnectedDevicesModalProps) {
  const [devices, setDevices] = useState<ConnectedDevice[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const currentId = getOrCreateLocalDeviceId();

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await listConnectedDevices();
      setDevices(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load devices.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onEsc);
    return () => window.removeEventListener("keydown", onEsc);
  }, [load, onClose]);

  const handleDisconnect = async (deviceId: string) => {
    setBusyId(deviceId);
    try {
      await revokeConnectedDevice(deviceId);
      setDevices((prev) => prev.filter((d) => d.deviceId !== deviceId));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not disconnect device.");
    } finally {
      setBusyId(null);
    }
  };

  const renderIcon = (platform: ConnectedDevice["platform"]) => {
    if (platform === "android") return <Smartphone size={16} strokeWidth={1.9} />;
    if (platform === "desktop") return <Monitor size={16} strokeWidth={1.9} />;
    return <Globe size={16} strokeWidth={1.9} />;
  };

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="dash-devices-card" role="dialog" aria-modal="true" aria-labelledby="devices-title">
        <div className="dash-ci-header">
          <div className="dash-ci-header-title">
            <Smartphone size={15} strokeWidth={1.9} />
            <h2 id="devices-title" className="dash-headline-md">Connected Devices</h2>
          </div>
          <button type="button" className="dash-ci-close-btn" aria-label="Close" onClick={onClose}>
            <X size={15} strokeWidth={2} />
          </button>
        </div>

        <div className="dash-devices-body">
          <button type="button" className="dash-devices-scan-btn" onClick={onOpenQrScanner}>
            <QrCode size={16} strokeWidth={2} />
            <span>Scan QR code to link a device</span>
          </button>

          {error && (
            <div className="feedback-banner feedback-banner--error" role="alert">
              {error}
            </div>
          )}

          {loading ? (
            <div className="dash-vault-loading">
              <Loader2 size={16} className="is-spinning" />
              <span>Loading devices…</span>
            </div>
          ) : devices.length === 0 ? (
            <p className="dash-ci-empty">No connected devices found yet.</p>
          ) : (
            <div className="dash-devices-list">
              {devices.map((dev) => {
                const isCurrent = dev.deviceId === currentId;
                return (
                  <div key={dev.deviceId} className="dash-device-row">
                    <span className="dash-device-icon">{renderIcon(dev.platform)}</span>
                    <div className="dash-device-meta">
                      <span className="dash-device-name">
                        {dev.name}
                        {isCurrent && <span className="dash-device-badge">This device</span>}
                      </span>
                      <span className="dash-device-sub">
                        {dev.platform === "android"
                          ? "Android"
                          : dev.platform === "desktop"
                            ? "Desktop"
                            : "Web"}{" "}
                        · {formatActiveAgo(dev.lastActiveAtMs)}
                      </span>
                    </div>
                    {!isCurrent && (
                      <button
                        type="button"
                        className="dash-ci-close-btn dash-device-logout"
                        title="Disconnect device"
                        aria-label={`Disconnect ${dev.name}`}
                        disabled={busyId === dev.deviceId}
                        onClick={() => void handleDisconnect(dev.deviceId)}
                      >
                        {busyId === dev.deviceId ? (
                          <Loader2 size={13} className="is-spinning" />
                        ) : (
                          <LogOut size={13.5} strokeWidth={1.9} />
                        )}
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
