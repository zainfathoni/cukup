// Keep unassigned colors stable when the picker gains new choices.
const defaultColors = ['sky', 'violet', 'teal', 'rose', 'peach', 'lime'] as const
export const groupColors = [...defaultColors, 'gold', 'orange'] as const
export type GroupColor = typeof groupColors[number]

// Use the saved position, before track and activity filters hide any groups.
export function defaultGroupColor(index: number): GroupColor {
	return defaultColors[index % defaultColors.length]!
}
