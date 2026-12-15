export const groupColors = ['sky', 'violet', 'teal', 'rose', 'peach', 'lime'] as const
export type GroupColor = typeof groupColors[number]

// Use the saved position, before track and activity filters hide any groups.
export function defaultGroupColor(index: number): GroupColor {
	return groupColors[index % groupColors.length]!
}
