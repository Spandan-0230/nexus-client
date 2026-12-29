import { Check, CheckCheck, RotateCcw } from "lucide-react";
import { Avatar } from "./Avatar";
import {
  cloneReceiptConfig,
  matchReceiptPreset,
  RECEIPT_COLOR_HEX,
  RECEIPT_COLOR_LABELS,
  RECEIPT_COLORS,
  RECEIPT_PRESETS,
  RECEIPT_SYMBOL_LABELS,
  RECEIPT_SYMBOLS,
  updatePrivacyPrefs,
  type PrivacyPrefs,
  type ReadReceiptStyle,
  type ReceiptColor,
  type ReceiptCustomConfig,
  type ReceiptStateKey,
  type ReceiptSymbol,
} from "../services/privacyService";

export type ReceiptMarkContext = "inline" | "gutter" | "popover" | "sidebar";

interface ReceiptMarkProps {
  state: ReceiptStateKey;
  config: ReceiptCustomConfig;
  context?: ReceiptMarkContext;
  size?: number;
  className?: string;
}

export function ReceiptGlyph({
  symbol,
  colorHex,
  context = "inline",
  size,
  className = "",
}: {
  symbol: ReceiptSymbol;
  colorHex: string;
  context?: ReceiptMarkContext;
  size?: number;
  className?: string;
}) {
  const iconSize =
    size ??
    (context === "gutter"
      ? 13
      : context === "popover"
        ? 11.5
        : context === "sidebar"
          ? 12
          : 12.5);

  if (symbol === "dot") {
    return (
      <span
        className={`nx-rcpt-dot is-${context} ${className}`.trim()}
        style={{ backgroundColor: colorHex }}
        aria-hidden="true"
      />
    );
  }
  if (symbol === "line") {
    return (
      <span
        className={`nx-rcpt-line is-${context} ${className}`.trim()}
        style={{ backgroundColor: colorHex }}
        aria-hidden="true"
      />
    );
  }
  if (symbol === "double-tick") {
    return (
      <CheckCheck
        size={iconSize}
        strokeWidth={2.25}
        className={`nx-rcpt-icon is-${context} ${className}`.trim()}
        style={{ color: colorHex }}
        aria-hidden="true"
      />
    );
  }
  return (
    <Check
      size={iconSize - 0.5}
      strokeWidth={2.35}
      className={`nx-rcpt-icon is-${context} ${className}`.trim()}
      style={{ color: colorHex }}
      aria-hidden="true"
    />
  );
}

export function ReceiptMark({
  state,
  config,
  context = "inline",
  size,
  className,
}: ReceiptMarkProps) {
  const entry = config[state];
  const colorHex = RECEIPT_COLOR_HEX[entry.color];
  return (
    <ReceiptGlyph
      symbol={entry.symbol}
      colorHex={colorHex}
      context={context}
      size={size}
      className={className}
    />
  );
}

interface FriendReceiptPopoverProps {
  readLabel: string;
  deliveredLabel: string;
  sentLabel: string;
  isRead: boolean;
  isDelivered: boolean;
  receiptConfig: ReceiptCustomConfig;
}

export function FriendReceiptPopoverContent({
  readLabel,
  deliveredLabel,
  sentLabel,
  isRead,
  isDelivered,
  receiptConfig,
}: FriendReceiptPopoverProps) {
  const readHex = RECEIPT_COLOR_HEX[receiptConfig.read.color];
  const deliveredHex = RECEIPT_COLOR_HEX[receiptConfig.delivered.color];
  const sentHex = RECEIPT_COLOR_HEX[receiptConfig.sent.color];
  return (
    <>
      <span className="dash-receipt-row">
        <span className="dash-receipt-key" style={{ color: readHex }}>
          <ReceiptMark state="read" config={receiptConfig} context="popover" size={11.5} />
          <span>Read</span>
        </span>
        <span className={`dash-receipt-val ${isRead ? "" : "is-pending"}`}>
          {readLabel}
        </span>
      </span>
      <span className="dash-receipt-row">
        <span className="dash-receipt-key" style={{ color: deliveredHex }}>
          <ReceiptMark state="delivered" config={receiptConfig} context="popover" size={11.5} />
          <span>Delivered</span>
        </span>
        <span className={`dash-receipt-val ${isRead || isDelivered ? "" : "is-pending"}`}>
          {deliveredLabel}
        </span>
      </span>
      <span className="dash-receipt-row">
        <span className="dash-receipt-key" style={{ color: sentHex }}>
          <ReceiptMark state="sent" config={receiptConfig} context="popover" size={11} />
          <span>Sent</span>
        </span>
        <span className="dash-receipt-val">{sentLabel}</span>
      </span>
    </>
  );
}

export interface GroupReceiptMemberEntry {
  uid: string;
  ts: number;
}

interface GroupReceiptPopoverContentProps {
  readReceiptsEnabled: boolean;
  totalOthers: number;
  readMembers: GroupReceiptMemberEntry[];
  deliveredMembers: GroupReceiptMemberEntry[];
  pendingMembers: string[];
  sentAtMs: number;
  receiptConfig: ReceiptCustomConfig;
  memberName: (uid: string) => string;
  memberAvatar: (uid: string) => string | null | undefined;
  formatTime: (ms: number) => string;
}

export function GroupReceiptPopoverContent({
  readReceiptsEnabled,
  totalOthers,
  readMembers,
  deliveredMembers,
  pendingMembers,
  sentAtMs,
  receiptConfig,
  memberName,
  memberAvatar,
  formatTime,
}: GroupReceiptPopoverContentProps) {
  const readHex = RECEIPT_COLOR_HEX[receiptConfig.read.color];
  const deliveredHex = RECEIPT_COLOR_HEX[receiptConfig.delivered.color];
  const sentHex = RECEIPT_COLOR_HEX[receiptConfig.sent.color];

  return (
    <>
      <div className="nx-grp-receipt-sec">
        <div className="nx-grp-receipt-head" style={{ color: readHex }}>
          <span className="nx-grp-receipt-head-left">
            <ReceiptMark state="read" config={receiptConfig} context="popover" size={12} />
            <span>Read by</span>
          </span>
          <span className="nx-grp-receipt-count">
            {readReceiptsEnabled ? readMembers.length : "Off"}
          </span>
        </div>
        {!readReceiptsEnabled ? (
          <span className="nx-grp-receipt-empty">Mutual read receipts disabled</span>
        ) : readMembers.length === 0 ? (
          <span className="nx-grp-receipt-empty">None yet</span>
        ) : (
          readMembers.map((m) => (
            <div key={m.uid} className="nx-grp-receipt-row">
              <Avatar
                src={memberAvatar(m.uid)}
                label={memberName(m.uid)}
                className="dash-avatar dash-avatar--xs dash-avatar--on-black"
              />
              <span className="nx-grp-receipt-name">{memberName(m.uid)}</span>
              <span className="nx-grp-receipt-time">{formatTime(m.ts)}</span>
            </div>
          ))
        )}
      </div>

      <div className="nx-grp-receipt-sec">
        <div className="nx-grp-receipt-head" style={{ color: deliveredHex }}>
          <span className="nx-grp-receipt-head-left">
            <ReceiptMark state="delivered" config={receiptConfig} context="popover" size={12} />
            <span>Delivered to</span>
          </span>
          <span className="nx-grp-receipt-count">{deliveredMembers.length}</span>
        </div>
        {deliveredMembers.length === 0 ? (
          <span className="nx-grp-receipt-empty">
            {readMembers.length === totalOthers && totalOthers > 0 ? "All read" : "None yet"}
          </span>
        ) : (
          deliveredMembers.map((m) => (
            <div key={m.uid} className="nx-grp-receipt-row">
              <Avatar
                src={memberAvatar(m.uid)}
                label={memberName(m.uid)}
                className="dash-avatar dash-avatar--xs dash-avatar--on-black"
              />
              <span className="nx-grp-receipt-name">{memberName(m.uid)}</span>
              <span className="nx-grp-receipt-time">{formatTime(m.ts)}</span>
            </div>
          ))
        )}
      </div>

      <div className="nx-grp-receipt-sec">
        <div className="nx-grp-receipt-head" style={{ color: sentHex }}>
          <span className="nx-grp-receipt-head-left">
            <ReceiptMark state="sent" config={receiptConfig} context="popover" size={11.5} />
            <span>Sent · Pending</span>
          </span>
          <span className="nx-grp-receipt-count">{pendingMembers.length}</span>
        </div>
        {pendingMembers.length === 0 ? (
          <span className="nx-grp-receipt-empty">Sent {formatTime(sentAtMs)}</span>
        ) : (
          pendingMembers.map((uid) => (
            <div key={uid} className="nx-grp-receipt-row">
              <Avatar
                src={memberAvatar(uid)}
                label={memberName(uid)}
                className="dash-avatar dash-avatar--xs dash-avatar--on-black"
              />
              <span className="nx-grp-receipt-name">{memberName(uid)}</span>
              <span className="nx-grp-receipt-time">Pending</span>
            </div>
          ))
        )}
      </div>
    </>
  );
}

const STATE_ROWS: Array<{ key: ReceiptStateKey; label: string }> = [
  { key: "sent", label: "Sent" },
  { key: "delivered", label: "Delivered" },
  { key: "read", label: "Read" },
];

export function ReceiptStylePicker({ prefs }: { prefs: PrivacyPrefs }) {
  const activePreset = matchReceiptPreset(prefs.receiptConfig);

  const setStateSymbol = (state: ReceiptStateKey, symbol: ReceiptSymbol) => {
    const next = cloneReceiptConfig(prefs.receiptConfig);
    next[state].symbol = symbol;
    updatePrivacyPrefs({ receiptConfig: next });
  };

  const setStateColor = (state: ReceiptStateKey, color: ReceiptColor) => {
    const next = cloneReceiptConfig(prefs.receiptConfig);
    next[state].color = color;
    updatePrivacyPrefs({ receiptConfig: next });
  };

  return (
    <div className="nx-receipt-style-section" role="group" aria-label="Read receipt customization">
      <div className="nx-receipt-style-head">
        <span className="nx-receipt-style-label">Receipt style</span>
        {activePreset === "custom" ? (
          <button
            type="button"
            className="nx-receipt-reset-btn"
            onClick={() =>
              updatePrivacyPrefs({
                readReceiptStyle: "ticks",
                receiptConfig: cloneReceiptConfig(RECEIPT_PRESETS.ticks),
              })
            }
            title="Reset to default Ticks preset"
          >
            <RotateCcw size={10} strokeWidth={2.2} />
            <span>Custom · Reset</span>
          </button>
        ) : (
          <span className="nx-receipt-preset-hint">Presets</span>
        )}
      </div>

      <div className="nx-receipt-style-grid" role="radiogroup" aria-label="Receipt presets">
        {(
          [
            { id: "ticks", label: "Ticks" },
            { id: "dots", label: "Dots" },
            { id: "line", label: "Line" },
          ] as Array<{ id: ReadReceiptStyle; label: string }>
        ).map((opt) => {
          const active = activePreset === opt.id;
          return (
            <button
              key={opt.id}
              type="button"
              role="radio"
              aria-checked={active}
              className={`nx-receipt-style-card ${active ? "is-active" : ""}`}
              onClick={() =>
                updatePrivacyPrefs({
                  readReceiptStyle: opt.id,
                  receiptConfig: cloneReceiptConfig(RECEIPT_PRESETS[opt.id]),
                })
              }
            >
              <span className="nx-receipt-style-preview" aria-hidden="true">
                {opt.id === "ticks" ? (
                  <>
                    <CheckCheck size={12} strokeWidth={2.3} className="is-read-col" />
                    <CheckCheck size={12} strokeWidth={2.2} className="is-sent-col" />
                  </>
                ) : opt.id === "dots" ? (
                  <span className="nx-receipt-stack">
                    <span className="nx-receipt-stack-row">
                      <span className="nx-receipt-mini-dot is-read" />
                      <span className="nx-receipt-bar-skel" />
                    </span>
                    <span className="nx-receipt-stack-row">
                      <span className="nx-receipt-mini-dot is-sent" />
                      <span className="nx-receipt-bar-skel is-short" />
                    </span>
                  </span>
                ) : (
                  <span className="nx-receipt-stack">
                    <span className="nx-receipt-stack-row">
                      <span className="nx-receipt-mini-line is-read" />
                      <span className="nx-receipt-bar-skel" />
                    </span>
                    <span className="nx-receipt-stack-row">
                      <span className="nx-receipt-mini-line is-sent" />
                      <span className="nx-receipt-bar-skel is-short" />
                    </span>
                  </span>
                )}
              </span>
              <span className="nx-receipt-style-name">{opt.label}</span>
            </button>
          );
        })}
      </div>

      <div className="nx-rcpt-matrix" role="group" aria-label="Customize symbol and color per status">
        {STATE_ROWS.map((row) => {
          const entry = prefs.receiptConfig[row.key];
          const activeHex = RECEIPT_COLOR_HEX[entry.color];
          return (
            <div key={row.key} className="nx-rcpt-state-row">
              <div className="nx-rcpt-state-top">
                <span className="nx-rcpt-state-name">
                  <span className="nx-rcpt-state-preview" aria-hidden="true">
                    <ReceiptMark
                      state={row.key}
                      config={prefs.receiptConfig}
                      context="popover"
                      size={12}
                    />
                  </span>
                  <span>{row.label}</span>
                </span>
                <span className="nx-rcpt-state-meta" style={{ color: activeHex }}>
                  {RECEIPT_SYMBOL_LABELS[entry.symbol]} · {RECEIPT_COLOR_LABELS[entry.color]}
                </span>
              </div>

              <div className="nx-rcpt-symbol-row" role="radiogroup" aria-label={`${row.label} symbol`}>
                {RECEIPT_SYMBOLS.map((sym) => {
                  const selected = entry.symbol === sym;
                  return (
                    <button
                      key={sym}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      aria-label={`${row.label}: ${RECEIPT_SYMBOL_LABELS[sym]}`}
                      title={RECEIPT_SYMBOL_LABELS[sym]}
                      className={`nx-rcpt-sym-btn ${selected ? "is-active" : ""}`}
                      onClick={() => setStateSymbol(row.key, sym)}
                    >
                      <ReceiptGlyph
                        symbol={sym}
                        colorHex={selected ? activeHex : "#a1a1aa"}
                        context="popover"
                        size={12}
                      />
                    </button>
                  );
                })}
              </div>

              <div className="nx-rcpt-color-row" role="radiogroup" aria-label={`${row.label} color`}>
                {RECEIPT_COLORS.map((col) => {
                  const selected = entry.color === col;
                  const hex = RECEIPT_COLOR_HEX[col];
                  return (
                    <button
                      key={col}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      aria-label={`${row.label} color: ${RECEIPT_COLOR_LABELS[col]}`}
                      title={RECEIPT_COLOR_LABELS[col]}
                      className={`nx-rcpt-color-dot ${selected ? "is-active" : ""}`}
                      style={{ backgroundColor: hex }}
                      onClick={() => setStateColor(row.key, col)}
                    />
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
