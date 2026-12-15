import { useThemes } from "../context/theme"

export const EmptyBorder = {
  topLeft: "",
  bottomLeft: "",
  vertical: "",
  topRight: "",
  bottomRight: "",
  horizontal: " ",
  bottomT: "",
  topT: "",
  cross: "",
  leftT: "",
  rightT: "",
}

export const SplitBorder = {
  border: ["left" as const, "right" as const],
  customBorderChars: {
    ...EmptyBorder,
    vertical: "┃",
  },
}

const accentBar = { ...EmptyBorder, vertical: "▎" }

export function useAccentBar(overrides?: Partial<typeof EmptyBorder>) {
  const { isMonochrome } = useThemes()
  const standard = overrides ? { ...SplitBorder.customBorderChars, ...overrides } : SplitBorder.customBorderChars
  return () => (isMonochrome() ? accentBar : standard)
}
