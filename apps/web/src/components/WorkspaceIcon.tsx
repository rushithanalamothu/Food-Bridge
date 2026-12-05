import {
  Box,
  Building2,
  Car,
  Carrot,
  Croissant,
  HandHeart,
  House,
  LayoutDashboard,
  Milk,
  Package,
  ShieldCheck,
  Store,
  Activity,
  UtensilsCrossed,
  type LucideIcon,
} from 'lucide-react';

const WORKSPACE_ICONS: Record<string, LucideIcon> = {
  home: LayoutDashboard,
  donor: Store,
  recipient: House,
  driver: Car,
  operator: Activity,
  admin: ShieldCheck,
  organization: Building2,
};

export function WorkspaceIcon({ name, size = 18 }: { name: string; size?: number }) {
  const Icon = WORKSPACE_ICONS[name] ?? Box;
  return <Icon size={size} strokeWidth={2} aria-hidden="true" />;
}

/** The FoodBridge mark: a hand offering a heart, on the brand tile. */
export function BrandMark({ size = 32 }: { size?: number }) {
  return (
    <span className="brand-mark" style={{ width: size, height: size }} aria-hidden="true">
      <HandHeart size={Math.round(size * 0.58)} strokeWidth={2.2} />
    </span>
  );
}

const CATEGORY_ICONS: Record<string, LucideIcon> = {
  prepared_meals: UtensilsCrossed,
  produce: Carrot,
  bakery: Croissant,
  dairy: Milk,
  pantry: Package,
  other: Box,
};

/**
 * A category tile, used where no donor photo is available (older donations, or views that do not
 * load photos). It never suggests what a specific donation looks like.
 */
export function FoodTile({ category, large = false }: { category?: string; large?: boolean }) {
  const key = category && category in CATEGORY_ICONS ? category : 'other';
  const Icon = CATEGORY_ICONS[key];
  return (
    <span
      className={large ? 'food-tile food-tile--large' : 'food-tile'}
      data-category={key}
      aria-hidden="true"
    >
      <Icon strokeWidth={1.8} />
    </span>
  );
}

/** Initials for an avatar, from a display name. */
export function initials(name: string | undefined) {
  const parts = (name ?? '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  return (parts[0][0] + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase();
}

const AVATAR_COLORS = ['#047a51', '#175cd3', '#6941c6', '#c4320a', '#b54708', '#0e7490'];

export function Avatar({ name, size = 36 }: { name: string | undefined; size?: number }) {
  const text = name ?? '';
  let hash = 0;
  for (const character of text) hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  return (
    <span
      className="avatar"
      style={{
        width: size,
        height: size,
        fontSize: Math.round(size * 0.36),
        background: AVATAR_COLORS[hash % AVATAR_COLORS.length],
      }}
      aria-hidden="true"
    >
      {initials(name)}
    </span>
  );
}
