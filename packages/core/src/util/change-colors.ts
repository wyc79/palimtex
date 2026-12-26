/**
 * The colours of changes, comments and to-dos that a person can change in Settings (KF D132): what
 * they are called there, and the chosen ones for a page, over those every view has by itself
 * (change-colors.css in packages/webview-doc). Browser-safe.
 */
export const CHANGE_COLORS = {
  personAdded: { label: 'Words a person adds', css: '--ptx-person-added', usual: '#16a34a' },
  personDeleted: { label: 'Words a person deletes', css: '--ptx-person-deleted', usual: '#dc2626' },
  agentAdded: { label: 'Words an agent adds', css: '--ptx-agent-added', usual: '#00a3d9' },
  agentDeleted: { label: 'Words an agent deletes', css: '--ptx-agent-deleted', usual: '#ea7317' },
  comment: { label: 'Comments', css: '--ptx-comment', usual: '#eab308' },
  todo: { label: 'To-dos', css: '--ptx-todo', usual: '#9333ea' },
} as const;

export type ChangeColor = keyof typeof CHANGE_COLORS;
/** The colours a person chose, as `#rrggbb`; the others are the usual ones. */
export type ChosenColors = Partial<Record<ChangeColor, string>>;

const NAMES = Object.keys(CHANGE_COLORS) as ChangeColor[];

/** What is a colour in what was saved, whatever else is there; a usual one is no choice. */
export function readColors(saved: unknown): ChosenColors {
  const given = saved && typeof saved === 'object' ? (saved as Record<string, unknown>) : {};
  return Object.fromEntries(
    NAMES.flatMap((name) => {
      const color = given[name];
      const isColor = typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color);
      return isColor && color.toLowerCase() !== CHANGE_COLORS[name].usual
        ? [[name, color.toLowerCase()]]
        : [];
    }),
  );
}

/** The chosen colours as a page's `html` element carries them from the start. */
export const colorsStyle = (colors: ChosenColors): string =>
  NAMES.flatMap((name) =>
    colors[name] ? [`${CHANGE_COLORS[name].css}: ${colors[name]}`] : [],
  ).join('; ');

/** Puts them on an open page's `html` element, and takes off what is the usual one again. */
export function putColors(
  style: {
    setProperty(name: string, value: string): void;
    removeProperty(name: string): string;
  },
  colors: ChosenColors,
): void {
  for (const name of NAMES) {
    const chosen = colors[name];
    if (chosen) style.setProperty(CHANGE_COLORS[name].css, chosen);
    else style.removeProperty(CHANGE_COLORS[name].css);
  }
}
