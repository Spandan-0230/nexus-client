interface AvatarProps {
  label: string;
  src?: string | null;
  className?: string;
  online?: boolean;
  onlineLarge?: boolean;
  ariaLabel?: string;
  onClick?: () => void;
}

export function Avatar({
  label,
  src,
  className = "dash-avatar dash-avatar--sm dash-avatar--on-black",
  online = false,
  onlineLarge = false,
  ariaLabel,
  onClick,
}: AvatarProps) {
  const initial = (Array.from(label.trim().replace(/^@+/, ""))[0] || "N").toUpperCase();
  const safeSrc =
    src && /^data:image\/(webp|jpeg|png);base64,[A-Za-z0-9+/=]+$/.test(src) ? src : null;

  const inner = (
    <>
      {safeSrc ? (
        <img src={safeSrc} alt="" className="dash-avatar-img" draggable={false} />
      ) : (
        <span>{initial}</span>
      )}
      {online && (
        <span
          className={`dash-online-dot ${onlineLarge ? "dash-online-dot--lg" : ""}`}
          aria-hidden="true"
        />
      )}
    </>
  );

  if (onClick) {
    return (
      <button
        type="button"
        className={`${className} dash-avatar--interactive`}
        aria-label={ariaLabel || `${label} avatar`}
        onClick={onClick}
      >
        {inner}
      </button>
    );
  }

  return (
    <div className={className} role={ariaLabel ? "img" : undefined} aria-label={ariaLabel} aria-hidden={ariaLabel ? undefined : true}>
      {inner}
    </div>
  );
}
