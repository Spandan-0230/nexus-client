import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Globe, Loader2, LogOut, Monitor, Pencil, QrCode, Smartphone, X } from "lucide-react";
import { toUserErrorMessage } from "../services/authBridge";
import {
  getOrCreateLocalDeviceId,
  isAndroidClient,
  listConnectedDevices,
  renameConnectedDevice,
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
  const [confirmDisconnectId, setConfirmDisconnectId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const currentId = getOrCreateLocalDeviceId();
  const showQrScanButton = isAndroidClient();

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await listConnectedDevices();
      if (mountedRef.current) setDevices(list);
    } catch (err) {
      if (mountedRef.current) setError(toUserErrorMessage(err, "Could not load devices."));
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        if (busyId !== null) return;
        if (editingId) setEditingId(null);
        else if (confirmDisconnectId) setConfirmDisconnectId(null);
        else onClose();
      }
    };
    window.addEventListener("keydown", onEsc, true);
    return () => window.removeEventListener("keydown", onEsc, true);
  }, [onClose, editingId, confirmDisconnectId, busyId]);

  const handleRename = async (deviceId: string) => {
    setBusyId(deviceId);
    setError(null);
    try {
      const savedName = await renameConnectedDevice(deviceId, editDraft);
      if (!mountedRef.current) return;
      setDevices((prev) =>
        prev.map((d) => (d.deviceId === deviceId ? { ...d, name: savedName } : d))
      );
      setEditingId(null);
      setEditDraft("");
    } catch (err) {
      if (mountedRef.current) setError(toUserErrorMessage(err, "Could not rename device."));
    } finally {
      if (mountedRef.current) setBusyId(null);
    }
  };

  const handleDisconnect = async (deviceId: string) => {
    setBusyId(deviceId);
    setError(null);
    try {
      await revokeConnectedDevice(deviceId);
      if (!mountedRef.current) return;
      setConfirmDisconnectId(null);
      setDevices((prev) => prev.filter((d) => d.deviceId !== deviceId));
    } catch (err) {
      if (mountedRef.current) setError(toUserErrorMessage(err, "Could not disconnect device."));
    } finally {
      if (mountedRef.current) setBusyId(null);
    }
  };

  const renderIcon = (platform: ConnectedDevice["platform"]) => {
    if (platform === "android") return <Smartphone size={16} strokeWidth={1.9} />;
    if (platform === "desktop") return <Monitor size={16} strokeWidth={1.9} />;
    return <Globe size={16} strokeWidth={1.9} />;
  };

  return createPortal(
    <div
      className="modal-backdrop"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && busyId === null) onClose();
      }}
    >
      <div className="dash-devices-card" role="dialog" aria-modal="true" aria-labelledby="devices-title">
        <div className="dash-ci-header">
          <div className="dash-ci-header-title">
            <Smartphone size={15} strokeWidth={1.9} />
            <h2 id="devices-title" className="dash-headline-md">Connected Devices</h2>
          </div>
          <button
            type="button"
            className="dash-ci-close-btn"
            aria-label="Close"
            disabled={busyId !== null}
            onClick={onClose}
          >
            <X size={15} strokeWidth={2} />
          </button>
        </div>

        <div className="dash-devices-body">
          {showQrScanButton && (
            <button
              type="button"
              className="dash-devices-scan-btn"
              disabled={busyId !== null}
              onClick={onOpenQrScanner}
            >
              <QrCode size={16} strokeWidth={2} />
              <span>Scan QR code to link a device</span>
            </button>
          )}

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
                const isEditing = editingId === dev.deviceId;
                return (
                  <div key={dev.deviceId} className="dash-device-row">
                    <span className="dash-device-icon">{renderIcon(dev.platform)}</span>
                    <div className="dash-device-meta">
                      {isEditing ? (
                        <div className="dash-nick-edit-row">
                          <input
                            type="text"
                            maxLength={48}
                            autoFocus
                            disabled={busyId !== null}
                            className="dash-nick-input"
                            value={editDraft}
                            placeholder="Device name"
                            onChange={(e) => setEditDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") void handleRename(dev.deviceId);
                              else if (e.key === "Escape") setEditingId(null);
                            }}
                          />
                          <button
                            type="button"
                            className="dash-ci-edit-btn"
                            aria-label="Save device name"
                            disabled={busyId === dev.deviceId}
                            onClick={() => void handleRename(dev.deviceId)}
                          >
                            {busyId === dev.deviceId ? (
                              <Loader2 size={12} className="is-spinning" />
                            ) : (
                              <Check size={13} strokeWidth={2.2} />
                            )}
                          </button>
                          <button
                            type="button"
                            className="dash-ci-close-btn"
                            aria-label="Cancel rename"
                            disabled={busyId !== null}
                            onClick={() => setEditingId(null)}
                          >
                            <X size={13} strokeWidth={2} />
                          </button>
                        </div>
                      ) : (
                        <span className="dash-device-name">
                          {dev.name}
                          {isCurrent && <span className="dash-device-badge">This device</span>}
                        </span>
                      )}
                      <span className="dash-device-sub">
                        {dev.platform === "android"
                          ? "Android"
                          : dev.platform === "desktop"
                            ? "Desktop"
                            : "Web"}{" "}
                        · {formatActiveAgo(dev.lastActiveAtMs)}
                      </span>
                    </div>

                    {!isEditing && (
                      <div className="dash-device-actions">
                        {confirmDisconnectId === dev.deviceId ? (
                          <>
                            <button
                              type="button"
                              className="dash-ci-close-btn"
                              style={{ width: "auto", padding: "0 8px", fontSize: 11 }}
                              disabled={busyId === dev.deviceId}
                              onClick={() => setConfirmDisconnectId(null)}
                            >
                              Cancel
                            </button>
                            <button
                              type="button"
                              className="dash-ci-close-btn dash-device-logout"
                              style={{ width: "auto", padding: "0 10px", fontSize: 11, fontWeight: 600 }}
                              aria-label={`Confirm disconnect ${dev.name}`}
                              disabled={busyId === dev.deviceId}
                              onClick={() => void handleDisconnect(dev.deviceId)}
                            >
                              {busyId === dev.deviceId ? (
                                <Loader2 size={12} className="is-spinning" />
                              ) : (
                                "Disconnect"
                              )}
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              className="dash-ci-close-btn"
                              title="Rename device"
                              aria-label={`Rename ${dev.name}`}
                              disabled={busyId === dev.deviceId}
                              onClick={() => {
                                setConfirmDisconnectId(null);
                                setEditDraft(dev.name);
                                setEditingId(dev.deviceId);
                              }}
                            >
                              <Pencil size={13} strokeWidth={1.9} />
                            </button>
                            {!isCurrent && (
                              <button
                                type="button"
                                className="dash-ci-close-btn dash-device-logout"
                                title="Disconnect device"
                                aria-label={`Disconnect ${dev.name}`}
                                disabled={busyId === dev.deviceId}
                                onClick={() => setConfirmDisconnectId(dev.deviceId)}
                              >
                                {busyId === dev.deviceId ? (
                                  <Loader2 size={13} className="is-spinning" />
                                ) : (
                                  <LogOut size={13.5} strokeWidth={1.9} />
                                )}
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}
