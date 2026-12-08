import { tablerCharacter, tablerName } from "../lib/projectAppearance";

export default function TablerIcon({
  icon,
  size = 18,
  className,
}: {
  icon: string | undefined | null;
  size?: number;
  className?: string;
}) {
  const name = tablerName(icon);
  const glyph = name ? tablerCharacter(name) : null;
  if (!glyph) return null;
  return (
    <span
      className={`tabler-icon shrink-0 ${className ?? ""}`}
      style={{ fontSize: size, lineHeight: 1 }}
      aria-hidden
    >
      {glyph}
    </span>
  );
}
